/**
 * Chart tension τ per beat (auv1 PHASE_R §2.1), computed deterministically from a chart.
 *
 * This is the display-side twin of the Python label computation
 * (`compute_chart_tension` in `experiments/auv1/lens.py`). Both are checked against the shared
 * golden file `test/fixtures/tension-golden.json` (tolerance 1e-9). It is deliberately separate
 * from the `feel*` modules and imports nothing from them.
 *
 *   raw(b) = NPS2(b) · (1 + 0.5·chord(b)) · (1 + 0.5·jack(b)) · (1 + 0.3·ln_cov(b))
 *   τ(b)   = clip(raw(b) / p90_song(raw), 0, 1.5)
 *   bin(b) = min(15, floor(τ(b) / 1.5 · 16))
 *
 * Beats come from the beat clock of `experiments/beatgrid/lib/beatclock.py` at 48 ticks per
 * beat: a time is owned by the last red line with `anchor <= t + 0.5` (the first one before all
 * of them), quantized to the nearest tick (ties half up), kept inside its segment, and belongs
 * to beat `floor(tick / 48)` of that segment. The beat starts at
 * `canonical_ms = floor(anchor + j · beatLength + 1/2)`.
 *
 * Arithmetic is float64 (the Python side uses exact fractions for the clock and float64 for the
 * statistics); the two agree on charts whose red lines are not pathological decimal ties.
 */
import type { Beatmap } from '../core/beatmap';

export const TENSION_TPB = 48;
export const JACK_MS = 180;
export const MIN_WINDOW_S = 0.25;
export const TAU_MAX = 1.5;
export const TENSION_BINS = 16;
/** Loop guard: a chart needing more beats than this is refused (extreme BPM). */
export const MAX_TENSION_BEATS = 200_000;

export class TensionError extends Error {
  constructor(readonly reason: string, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = 'TensionError';
  }
}

export interface TensionRedLine {
  /** Anchor in ms. */
  time: number;
  /** ms per quarter-note beat (> 0). */
  beatLength: number;
  meter: number;
}

export interface TensionNote {
  /** Head time in ms. */
  time: number;
  column: number;
  /** Release time in ms for long notes (must be > time); absent for taps. */
  endTime?: number;
}

export interface TensionInput {
  keys: number;
  /** Red lines in file order (sorted here, stable for equal anchors). */
  redLines: TensionRedLine[];
  notes: TensionNote[];
}

export interface ChartTension {
  /** Beat start times t_b (integer ms, canonical_ms of tick 0). */
  times: Float64Array;
  raw: Float64Array;
  tau: Float64Array;
  bin: Uint8Array;
  /** 90th percentile (linear) of raw over all beats; 0 when there are no beats. */
  p90: number;
}

interface Segment {
  anchor: number;
  beatLength: number;
  meter: number;
  /** Next segment's anchor (exclusive), or null for the last segment. */
  end: number | null;
}

function buildSegments(redLines: TensionRedLine[]): Segment[] {
  if (!redLines.length) throw new TensionError('no_uninherited_timing', 'no red line');
  for (const r of redLines) {
    if (!Number.isFinite(r.time)) throw new TensionError('non_numeric_offset', String(r.time));
    if (!Number.isFinite(r.beatLength)) throw new TensionError('non_numeric_beat_length', String(r.beatLength));
    if (r.beatLength <= 0) throw new TensionError('nonpositive_beat_length', String(r.beatLength));
  }
  const sorted = redLines.map((r, i) => ({ r, i })).sort((a, b) => a.r.time - b.r.time || a.i - b.i);
  return sorted.map(({ r }, k) => ({
    anchor: r.time,
    beatLength: r.beatLength,
    meter: r.meter,
    end: k + 1 < sorted.length ? sorted[k + 1].r.time : null,
  }));
}

const roundHalfUp = (x: number): number => Math.floor(x + 0.5);

function ownerOf(segs: Segment[], t: number): number {
  let lo = 0;
  let hi = segs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].anchor <= t + 0.5) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(lo - 1, 0);
}

function gridExact(s: Segment, tick: number): number {
  return s.anchor + (tick * s.beatLength) / TENSION_TPB;
}

/** (segment, beat index within the segment) of a time, following beatclock.quantize. */
function beatOf(segs: Segment[], t: number): [number, number] {
  const si = ownerOf(segs, t);
  const s = segs[si];
  const x = ((t - s.anchor) * TENSION_TPB) / s.beatLength;
  let k = roundHalfUp(x);
  if (s.end !== null && gridExact(s, k) >= s.end) k = Math.floor(x);
  if (si > 0 && k < 0) k = 0;
  return [si, Math.floor(k / TENSION_TPB)];
}

/** Last beat index of a non-final segment: its last tick strictly before the next anchor. */
function lastBeatOfSegment(s: Segment): number {
  if (s.end === null) throw new TensionError('internal', 'last segment has no fixed end');
  const lastTick = Math.ceil(((s.end - s.anchor) * TENSION_TPB) / s.beatLength) - 1;
  return Math.floor(lastTick / TENSION_TPB);
}

/** Linear-interpolated percentile (NumPy `method="linear"`) of an unsorted array. */
export function percentileLinear(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const v = Float64Array.from(values).sort();
  const pos = (q / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, n - 1);
  const frac = pos - lo;
  return v[lo] + (v[hi] - v[lo]) * frac;
}

/** Index of the first element of a sorted array that is >= x. */
function lowerBound(arr: Float64Array, x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const EMPTY: ChartTension = {
  times: new Float64Array(0),
  raw: new Float64Array(0),
  tau: new Float64Array(0),
  bin: new Uint8Array(0),
  p90: 0,
};

/** Compute τ for every beat from the first head's beat to the last head-or-release beat. */
export function computeTension(input: TensionInput): ChartTension {
  const { keys, notes } = input;
  if (!Number.isInteger(keys) || keys < 1) throw new TensionError('invalid_keys', String(keys));
  if (!notes.length) return EMPTY;
  for (const n of notes) {
    if (!Number.isFinite(n.time)) throw new TensionError('invalid_note_time', String(n.time));
    if (!Number.isInteger(n.column) || n.column < 0 || n.column >= keys) {
      throw new TensionError('invalid_lane', `column ${n.column} at ${n.time} ms`);
    }
    if (n.endTime !== undefined && !(Number.isFinite(n.endTime) && n.endTime > n.time)) {
      throw new TensionError('nonpositive_ln', `${n.time} -> ${n.endTime}`);
    }
  }
  const segs = buildSegments(input.redLines);

  // Heads sorted by time (all lanes) and per lane, plus the chart's target range.
  const heads = Float64Array.from(notes, (n) => n.time).sort();
  const firstHead = heads[0];
  let lastEvent = -Infinity;
  for (const n of notes) lastEvent = Math.max(lastEvent, n.endTime ?? n.time);

  // Jack flag per head: the previous head in the same lane is <= 180 ms earlier.
  // Chord flag per head: another head (any lane) at the same ms.
  const order = notes.map((_, i) => i).sort((a, b) => notes[a].time - notes[b].time || notes[a].column - notes[b].column || a - b);
  const jackTimes: number[] = [];
  const lastInLane = new Float64Array(keys).fill(NaN);
  for (const i of order) {
    const n = notes[i];
    const prev = lastInLane[n.column];
    if (!Number.isNaN(prev) && n.time - prev <= JACK_MS) jackTimes.push(n.time);
    lastInLane[n.column] = n.time;
  }
  const jackSorted = Float64Array.from(jackTimes).sort();
  const chordTimes: number[] = [];
  for (let i = 0; i < heads.length; i++) {
    if ((i > 0 && heads[i - 1] === heads[i]) || (i + 1 < heads.length && heads[i + 1] === heads[i])) chordTimes.push(heads[i]);
  }
  const chordSorted = Float64Array.from(chordTimes);
  const lns = notes.filter((n) => n.endTime !== undefined).map((n) => [n.time, n.endTime as number] as const);

  // Enumerate beats across segments, from the first head's beat to the last event's beat.
  const [s0, j0] = beatOf(segs, firstHead);
  const [s1, j1] = beatOf(segs, lastEvent);
  const times: number[] = [];
  const halfBars: number[] = [];
  for (let si = s0; si <= s1; si++) {
    const s = segs[si];
    const from = si === s0 ? j0 : 0;
    const to = si === s1 ? j1 : lastBeatOfSegment(s);
    for (let j = from; j <= to; j++) {
      if (times.length >= MAX_TENSION_BEATS) throw new TensionError('beat_budget_exceeded', `> ${MAX_TENSION_BEATS} beats`);
      times.push(roundHalfUp(gridExact(s, j * TENSION_TPB)));
      halfBars.push(s.beatLength * s.meter);
    }
  }

  const nBeats = times.length;
  const raw = new Float64Array(nBeats);
  for (let b = 0; b < nBeats; b++) {
    const lo = times[b] - halfBars[b];
    const hi = times[b] + halfBars[b];
    // Heads in [lo, hi); every head lies inside [firstHead, lastEvent], so clipping the window
    // only changes its length.
    const count = lowerBound(heads, hi) - lowerBound(heads, lo);
    const wLo = Math.max(lo, firstHead);
    const wHi = Math.min(hi, lastEvent);
    const wMs = Math.max(0, wHi - wLo);
    const nps = count / Math.max(wMs / 1000, MIN_WINDOW_S);
    const chord = count ? (lowerBound(chordSorted, hi) - lowerBound(chordSorted, lo)) / count : 0;
    const jack = count ? (lowerBound(jackSorted, hi) - lowerBound(jackSorted, lo)) / count : 0;
    let held = 0;
    for (const [h, r] of lns) held += Math.max(0, Math.min(r, wHi) - Math.max(h, wLo));
    const lnCov = wMs > 0 ? held / (keys * wMs) : 0;
    raw[b] = nps * (1 + 0.5 * chord) * (1 + 0.5 * jack) * (1 + 0.3 * lnCov);
  }

  const p90 = percentileLinear(raw, 90);
  const tau = new Float64Array(nBeats);
  const bin = new Uint8Array(nBeats);
  for (let b = 0; b < nBeats; b++) {
    tau[b] = p90 <= 1e-9 ? 0 : Math.min(TAU_MAX, Math.max(0, raw[b] / p90));
    bin[b] = Math.min(TENSION_BINS - 1, Math.floor((tau[b] / TAU_MAX) * TENSION_BINS));
  }
  return { times: Float64Array.from(times), raw, tau, bin, p90 };
}

/** τ of a parsed chart: red lines, notes and key count are read from the beatmap. */
export function computeChartTension(map: Beatmap, keys: number): ChartTension {
  return computeTension({
    keys,
    redLines: map.timingPoints.filter((t) => t.uninherited),
    notes: map.notes.map((n) => (n.endTime !== undefined ? { time: n.time, column: n.column, endTime: n.endTime } : { time: n.time, column: n.column })),
  });
}
