/**
 * Frame cache for the Vibe Mapping v2 engine.
 *
 * Every analysis frame is transformed ONCE (one packed stereo FFT) and its derived arrays
 * (prefix sums, lobe energies) are computed once and kept in a ring next to the spectrum, so the
 * reference frames the detector compares against (one and two analysis windows back) are lookups,
 * not recomputation. The hot per-bin loops live in small standalone functions so the JS engine can
 * optimize them independently of the (large) engine body.
 *
 * Results are bit-identical to computing every array on demand.
 */
import type { Analyzer } from './spectra';

export interface FrameSlot {
  /** Parseval-normalized power, left / right (mono: both equal) */
  PL: Float32Array;
  PR: Float32Array;
  /** prefix sums: total (= prefL + prefR per index), left, right, and running sum of PL[b] + PR[b] */
  prefT: Float64Array;
  prefL: Float64Array;
  prefR: Float64Array;
  prefS: Float64Array;
  /** energy within ±lobeHalfBins of each bin (only filled for minBin … maxBin) */
  lobeT: Float32Array;
  lobeL: Float32Array;
  lobeR: Float32Array;
  /** frame index held in this slot (-1 = empty) */
  frame: number;
}

export class FrameRing {
  readonly slots: FrameSlot[];
  /** slow-rising, fast-falling noise floors of lobe energy (total, left, right) */
  readonly floorT: Float32Array;
  readonly floorL: Float32Array;
  readonly floorR: Float32Array;
  private floorsStarted = false;

  constructor(
    private readonly a: Analyzer,
    private readonly L: Float32Array,
    private readonly R: Float32Array,
    private readonly mono: boolean,
    private readonly hop: number,
    size: number,
  ) {
    const bins = a.bins;
    this.slots = Array.from({ length: size }, () => ({
      PL: new Float32Array(bins),
      PR: new Float32Array(bins),
      prefT: new Float64Array(bins + 1),
      prefL: new Float64Array(bins + 1),
      prefR: new Float64Array(bins + 1),
      prefS: new Float64Array(bins + 1),
      lobeT: new Float32Array(bins),
      lobeL: new Float32Array(bins),
      lobeR: new Float32Array(bins),
      frame: -1,
    }));
    this.floorT = new Float32Array(bins).fill(Infinity);
    this.floorL = new Float32Array(bins).fill(Infinity);
    this.floorR = new Float32Array(bins).fill(Infinity);
  }

  slot(f: number): FrameSlot {
    return this.slots[f % this.slots.length];
  }

  /** Analyse frame f into its ring slot, update the noise floors; returns the frame's in-band energy. */
  analyse(f: number): FrameSlot {
    const s = this.slot(f);
    const { a, L, R, mono, hop } = this;
    if (mono) {
      a.power(L, f * hop, s.PL);
      s.PR.set(s.PL);
    } else {
      a.powerStereo(L, R, f * hop, s.PL, s.PR);
    }
    s.frame = f;
    prefixLobesFloors(s, a.bins, a.minBin, a.maxBin, a.lobeHalfBins, this.floorT, this.floorL, this.floorR, this.floorsStarted);
    this.floorsStarted = true;
    return s;
  }
}

function prefixLobesFloors(
  s: FrameSlot,
  bins: number,
  minBin: number,
  maxBin: number,
  hb: number,
  floorT: Float32Array,
  floorL: Float32Array,
  floorR: Float32Array,
  started: boolean,
): void {
  const { PL, PR, prefT, prefL, prefR, prefS, lobeT, lobeL, lobeR } = s;
  prefT[0] = 0;
  prefL[0] = 0;
  prefR[0] = 0;
  prefS[0] = 0;
  for (let b = 0; b < bins; b++) {
    prefL[b + 1] = prefL[b] + PL[b];
    prefR[b + 1] = prefR[b] + PR[b];
    prefT[b + 1] = prefL[b + 1] + prefR[b + 1];
    prefS[b + 1] = prefS[b] + PL[b] + PR[b];
  }
  for (let b = minBin; b <= maxBin; b++) {
    const lo = b - hb > 0 ? b - hb : 0;
    const hi = b + hb < bins - 1 ? b + hb : bins - 1;
    const vL = prefL[hi + 1] - prefL[lo];
    const vR = prefR[hi + 1] - prefR[lo];
    const v = vL + vR;
    lobeL[b] = vL;
    lobeR[b] = vR;
    lobeT[b] = v;
    // Noise floors follow the double-precision lobe energies (falls fast, rises slowly).
    if (!started) {
      floorT[b] = v;
      floorL[b] = vL;
      floorR[b] = vR;
      continue;
    }
    const fT = floorT[b], fL = floorL[b], fR = floorR[b];
    floorT[b] = v < fT ? fT + 0.1 * (v - fT) : fT + 0.0005 * (v - fT);
    floorL[b] = vL < fL ? fL + 0.1 * (vL - fL) : fL + 0.0005 * (vL - fL);
    floorR[b] = vR < fR ? fR + 0.1 * (vR - fR) : fR + 0.0005 * (vR - fR);
  }
}

/**
 * Bounded least-recently-used cache of frame spectra for post-passes that revisit the same
 * frames many times (e.g. beat-null envelopes measured for several host candidates around one
 * event). Memory is capped at `capacity` frames.
 */
export class SpectrumCache {
  private readonly map = new Map<number, { PL: Float32Array; PR: Float32Array }>();
  hits = 0;
  misses = 0;

  constructor(
    private readonly a: Analyzer,
    private readonly L: Float32Array,
    private readonly R: Float32Array,
    private readonly mono: boolean,
    private readonly hop: number,
    private readonly capacity = 1024,
  ) {}

  get(f: number): { PL: Float32Array; PR: Float32Array } {
    const hit = this.map.get(f);
    if (hit) {
      this.hits++;
      this.map.delete(f);
      this.map.set(f, hit);
      return hit;
    }
    this.misses++;
    let entry: { PL: Float32Array; PR: Float32Array };
    if (this.map.size >= this.capacity) {
      const oldest = this.map.keys().next().value as number;
      entry = this.map.get(oldest)!;
      this.map.delete(oldest);
    } else {
      entry = { PL: new Float32Array(this.a.bins), PR: new Float32Array(this.a.bins) };
    }
    if (this.mono) {
      this.a.power(this.L, f * this.hop, entry.PL);
      entry.PR.set(entry.PL);
    } else {
      this.a.powerStereo(this.L, this.R, f * this.hop, entry.PL, entry.PR);
    }
    this.map.set(f, entry);
    return entry;
  }
}
