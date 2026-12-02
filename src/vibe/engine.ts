/**
 * Vibe Mapping v2: independent per-event onset detection, harmonic/spatial grouping,
 * multi-note frequency tracking with 2x2 stereo power demixing, re-articulation detection,
 * and acoustic sustain termination classification (decay vs. release vs. reverb-tail).
 *
 * Strictly independent:
 * - Zero external pretrained weights, zero ranked-lane models, zero chart/pattern templates.
 * - Sub-millisecond internal timestamps; no beat grid, no sync lead, no star-target culling.
 * - Sample-rate invariant across 22.05 / 44.1 / 48 kHz via Parseval-normalized lobe integration.
 * - Per-channel stereo onset detection so same-pitch different-pan overlaps are detected cleanly.
 */
import { LoopGuard, type StopReason } from '../core/guard';
import {
  analyzer,
  refineStartMs,
  stopPoint,
  WIN_MS,
  HOP_MS,
  SHORT_WIN_MS,
  LOBE_HALF_HZ,
  type Analyzer,
} from './spectra';
import { FrameRing, SpectrumCache, type FrameSlot } from './frames';
import { fineEnvelope, fineWindowMs, preciseFrequency, PRECISE_WIN_MS, strongestStep, type StepRise } from './envelope';
import type {
  Candidate,
  CenterKind,
  EndReason,
  SoundEvent,
  SourceInfo,
  StereoEstimate,
  Timbre,
} from './types';

export interface EngineSource {
  info: SourceInfo;
  left: Float32Array;
  right: Float32Array | null;
}

export interface EngineOptions {
  endDropDb?: number;
  /** wall-clock safety cap in ms (default 60_000 ms) */
  maxMs?: number;
}

export interface EngineOutput {
  events: SoundEvent[];
  candidates: Candidate[];
  guardStoppedBy: StopReason | null;
}

export const CENTRE_PAN_THRESHOLD = 0.05;
export const LOW_CONFIDENCE_PAN = 0.55;

const GAIN_DB = 7;
const SWELL_GAIN_DB = 10;
const FLOOR_DB = 12;
const JOIN_PLACE = 0.24;
const SAME_PITCH_PAN_MERGE = 0.55;
const SHARE_PLACE = 0.45;
const PAN_GAP = 0.28;
const HARM_TOL = 0.032;
const TAKEN_SHARE = 0.2;
const FAINT = 0.05;
const FAINT_DB = 13;
const FRAME_SPLATTER_DB = 18;
const LOCAL_MASK_DB = -11.5;
const SPREAD_HZ = 36;
const SIDELOBE_HZ = 120;
const SIDELOBE_DB = 15;
const PEAK_MS = 65;
const END_FROM_MS = 22;
const GATE_DB = -36;
const RESTRIKE_CENTS = 55;
const MAX_HARMONIC_F0_HZ = 4500;
/** Lowest fundamental inferred from co-prime harmonics when the fundamental itself is absent. */
const MISSING_F0_MIN_HZ = 60;
const MISSING_F0_ADJ_SHARE = 0.25;
/** Relative tolerance on the precisely measured ratio of the two adjacent harmonics. */
const MISSING_F0_PRECISE_TOL = 0.006;
const MAX_PAN_GROUP_SPAN = 0.42;
const MAX_LIVE = 48;
const MAX_CANDIDATES = 120_000;
/** Beat-null bridging (see `bridgeBeatNulls`). */
const BEAT_MAX_GAP_MS = 350;
const BEAT_SEARCH_MS = 320;
const BEAT_MIN_TRANSITION_MS = 34;
const BEAT_MAX_ASYMMETRY = 2.6;
const BEAT_MAX_HOSTS = 6;
const BEAT_MAX_PEAK_STEP_DB = 6;
const BEAT_MIN_DIP_DB = 6;
/** How far before a split the interference null may lie (a beat-rise onset is detected 50–150 ms after the null). */
const BEAT_NULL_LOOKBACK_MS = 160;
/** Fine-envelope strike search: frame-level rise that triggers it, re-check spacing, and acceptance. */
const STEP_TRIGGER_LIN = 10 ** (1 / 10);
const STEP_RECHECK_MS = 10;
const STEP_MIN_JUMP = 0.2;
const STEP_MIN_SHARPNESS = 4.5;

interface Peak {
  bin: number;
  hz: number;
  e: number;
  l: number;
  r: number;
  x: number;
  detector: 'new-energy' | 'swell';
}

interface Comp {
  noise?: number;
  lobesHz: number[];
  bins: number[];
  peaks: { hz: number; e: number }[];
  f0: number | null;
  clarity: number;
  l: number;
  r: number;
  x: number;
  conf: number;
  e: number;
  noisy: boolean;
  lo: number;
  hi: number;
  detector: 'new-energy' | 'swell';
}

interface TrackedLobe {
  hz: number;
  lo: number;
  hi: number;
  peakE: number;
}

interface Live {
  ev: SoundEvent;
  detectFrameMs: number;
  lobes: TrackedLobe[];
  bins: Set<number>;
  wl: number;
  wr: number;
  first: number;
  peak: number;
  peakMs: number;
  pre: number;
  recent: number[];
  prevE: number;
  prevT: number;
  f0: number | null;
  harmonics: number;
  /** for re-articulation tracking */
  minAfterPeak: number;
  minAfterPeakMs: number;
  /** sparse dB envelope history for release vs decay vs reverb-tail classification */
  hist: [number, number][];
  /** recent per-frame linear power envelope [frame ms, power] for beat-null analysis */
  env: [number, number][];
  /** fine-envelope strike search already done up to this signal time (ms) */
  stepCheckedTo: number;
}

/** A pitched sound that just ended by decay; followed briefly in case the "end" was a beat null. */
interface Dormant {
  lv: Live;
  endT: number;
  stopFloor: number;
  riseT: number | null;
  maxE: number;
}

const xOf = (l: number, r: number) =>
  l + r > 0 ? (Math.asin(Math.max(-1, Math.min(1, (r - l) / (r + l)))) * 2) / Math.PI : 0;
const cents = (a: number, b: number) => 1200 * Math.abs(Math.log2(a / b));
/** Below this f0 a ±LOBE_HALF_HZ tracked lobe spans more than ±25 % of the frequency. */
const LOW_LOBE_HZ = 4 * LOBE_HALF_HZ;
const isHarmonicMultiple = (a: number, b: number): boolean => {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  if (lo <= 0) return false;
  const r = hi / lo;
  const n = Math.round(r);
  if (n >= 1 && n <= 4 && cents(hi, lo * n) < 75) return true;
  // An unresolved low fundamental (< ~104 Hz) carries an f0 error up to about half a lobe,
  // which its n-th harmonic multiplies by n.
  if (lo < LOW_LOBE_HZ) {
    for (let k = 2; k <= 4; k++) if (Math.abs(hi - k * lo) < (k * LOBE_HALF_HZ) / 2) return true;
  }
  return false;
};
const db = (x: number) => 10 * Math.log10(Math.max(x, 1e-30));
/**
 * Pitch resolution of the WIN_MS analysis window: two partials closer than half the Hann window's
 * bin spacing (1000 / WIN_MS Hz) cannot be told apart in one frame, so below ~250 Hz a fixed-cent
 * tolerance is finer than the measurement itself (e.g. 75 cents at 47.6 Hz is only 2 Hz).
 */
const PITCH_RES_HZ = 500 / WIN_MS;
const samePitch = (a: number, b: number, tolCents: number) =>
  cents(a, b) < tolCents ||
  Math.abs(a - b) < PITCH_RES_HZ ||
  // Two "pitches" inside one tracked low-frequency lobe are the same tracked component.
  (Math.min(a, b) < LOW_LOBE_HZ && Math.abs(a - b) < LOBE_HALF_HZ);

export function isMonoSignal(left: Float32Array, right: Float32Array | null): boolean {
  if (!right || right.length !== left.length) return true;
  let diff = 0;
  let sum = 0;
  const step = Math.max(1, Math.floor(left.length / 200_000));
  for (let i = 0; i < left.length; i += step) {
    const d = left[i] - right[i];
    diff += d * d;
    sum += left[i] * left[i] + right[i] * right[i];
  }
  return sum === 0 || diff / sum < 1e-6;
}

export function classifyCenterKind(pan: number, confidence: number, mono: boolean): CenterKind {
  if (mono) return 'mono';
  if (confidence < LOW_CONFIDENCE_PAN) return 'low-confidence';
  if (Math.abs(pan) < CENTRE_PAN_THRESHOLD) return 'true-center';
  return 'off-center';
}

/** Split new-energy spectral peaks into sounds: first by stereo position, then by harmonic sieve. */
function groupComponents(peaks: Peak[], a: Analyzer, preciseHz?: (hz: number) => number): Comp[] {
  const out: Comp[] = [];
  const byX = [...peaks].sort((p, q) => p.x - q.x);
  const groups: Peak[][] = [];
  for (const p of byX) {
    const g = groups[groups.length - 1];
    if (g && p.x - g[g.length - 1].x <= PAN_GAP && p.x - g[0].x <= MAX_PAN_GROUP_SPAN) g.push(p);
    else groups.push([p]);
  }
  const hb = a.lobeHalfBins;
  const noisyHb = Math.max(2, Math.round((LOBE_HALF_HZ * 2) / a.hzPerBin));

  for (const g of groups) {
    let left = [...g].sort((p, q) => q.e - p.e);
    const total = left.reduce((s, p) => s + p.e, 0);
    const make = (ps: Peak[], f0: number | null, clarity: number, noisy: boolean): Comp => {
      const l = ps.reduce((s, p) => s + p.l, 0);
      const r = ps.reduce((s, p) => s + p.r, 0);
      const e = Math.max(l + r, 1e-30);
      const pe = Math.max(ps.reduce((s, p) => s + p.e, 0), 1e-30);
      const x = ps.reduce((s, p) => s + p.e * p.x, 0) / pe;
      const near = ps.filter((p) => Math.abs(p.x - x) <= 0.15).reduce((s, p) => s + p.e, 0);
      const span = noisy ? noisyHb : hb;
      const binSet = new Set<number>();
      for (const p of ps) {
        for (let b = Math.max(a.minBin, p.bin - span); b <= Math.min(a.maxBin, p.bin + span); b++) binSet.add(b);
      }
      const hz = ps.map((p) => p.hz);
      const det = ps.every((p) => p.detector === 'swell') ? 'swell' : 'new-energy';
      return {
        bins: [...binSet],
        lobesHz: ps.map((p) => p.hz),
        peaks: ps.map((p) => ({ hz: p.hz, e: p.e })),
        f0,
        clarity,
        l: l / e,
        r: r / e,
        x,
        conf: near / pe,
        e,
        noisy,
        lo: Math.min(...hz),
        hi: Math.max(...hz),
        detector: det,
      };
    };

    const maxSieve = left.length + 1;
    for (let iter = 0; iter < maxSieve && left.length > 0; iter++) {
      const remTotal = left.reduce((s, p) => s + p.e, 0);
      const remSq = left.reduce((s, p) => s + p.e * p.e, 0);
      const nEff = remSq > 0 ? (remTotal * remTotal) / remSq : 1;
      const top = left[0];
      // Broadband unpitched / percussive spectrum (flat energy spread across many peaks):
      // keep intact as one unpitched component rather than shredding into spurious harmonic slices.
      if (left.length >= 6 && top.e < 0.16 * remTotal && nEff >= 7.5) break;

      if (top.hz > MAX_HARMONIC_F0_HZ) {
        // Above musical fundamental range (>4.5 kHz): only split as a pitched high tone when a crisp
        // partial actually dominates the remaining energy (avoid slicing broadband snares/hats at 4.5 kHz).
        if (top.e < 0.25 * remTotal) break;
        const highs = left.filter((p) => p.hz > MAX_HARMONIC_F0_HZ);
        if (highs.length) {
          out.push(make(highs, highs[0].hz, highs[0].e / Math.max(total, 1e-30), false));
          const highSet = new Set(highs);
          left = left.filter((p) => !highSet.has(p));
          continue;
        }
      }
      let best: { f0: number; members: Peak[]; e: number; lowOrders: number } | null = null;
      for (let h = 1; h <= 6; h++) {
        const f0 = top.hz / h;
        if (f0 < 35 || f0 > MAX_HARMONIC_F0_HZ) continue;
        const members = left.filter((p) => {
          const n = Math.round(p.hz / f0);
          // Cap order at n <= 12 and bound absolute harmonic deviation to <= 0.18 * f0 so
          // high-order bins cannot vacuously match every frequency in a broadband noise burst.
          return n >= 1 && n <= 12 && Math.abs(p.hz / f0 - n) <= Math.min(0.18, n * HARM_TOL);
        });
        // Subharmonic hypothesis (h > 1) requires the fundamental (order 1) itself to be present,
        // OR (missing / still-weak fundamental, e.g. brass and reed onsets where the 2nd-3rd
        // harmonics dominate) the strongest partial and an adjacent order, which no higher f0 explains.
        let missing = false;
        if (h > 1 && !members.some((p) => Math.round(p.hz / f0) === 1)) {
          missing = true;
          if (f0 < MISSING_F0_MIN_HZ || h > 4) continue;
          // The strongest partial's neighbouring order (h - 1 or h + 1) must be present and
          // substantial: adjacent orders are co-prime and pin f0 = their spacing.
          const adjacent = members.some(
            (p) => Math.abs(Math.round(p.hz / f0) - h) === 1 && p.e >= MISSING_F0_ADJ_SHARE * top.e,
          );
          if (!adjacent) continue;
        }
        const lowOrders = new Set(
          members.map((p) => Math.round(p.hz / f0)).filter((n) => n >= 1 && n <= 6),
        ).size;
        const e = members.reduce((s, p) => s + p.e, 0);
        if (best && e <= best.e * 1.25) continue;
        if (missing && preciseHz) {
          // Frame-level peak frequencies are only good to ~1-3 %; a fifth (2:2.9) would pass.
          // Re-measure the two adjacent partials precisely before trusting the inferred fundamental.
          const adj = members
            .filter((p) => Math.abs(Math.round(p.hz / f0) - h) === 1 && p.e >= MISSING_F0_ADJ_SHARE * top.e)
            .sort((p, q) => q.e - p.e)[0];
          const nAdj = Math.round(adj.hz / f0);
          if (Math.abs((preciseHz(adj.hz) * h) / (preciseHz(top.hz) * nAdj) - 1) > MISSING_F0_PRECISE_TOL) continue;
        }
        best = { f0, members, e, lowOrders };
      }
      if (!best) break;
      const { members, f0, lowOrders } = best;
      const strongPure = top.e >= 0.3 * remTotal;
      const validHarmonic = lowOrders >= 2 && best.e >= 0.22 * remTotal;
      if (strongPure || validHarmonic) {
        out.push(make(members, f0, best.e / Math.max(total, 1e-30), false));
        const memberSet = new Set(members);
        const nextLeft = left.filter((p) => !memberSet.has(p));
        if (nextLeft.length >= left.length) break;
        left = nextLeft;
      } else {
        break;
      }
    }

    const rest = left.reduce((s, p) => s + p.e, 0);
    const pitched = out
      .filter((c) => !c.noisy && g.some((p) => c.peaks.some((q) => q.hz === p.hz)))
      .sort((p, q) => q.e - p.e)[0];
    if (left.length && pitched && rest < 0.25 * total) {
      pitched.peaks.push(...left.map((p) => ({ hz: p.hz, e: p.e })));
      pitched.noise = rest;
    } else if (left.length && rest >= 0.25 * total) {
      out.push(make(left, null, 0, true));
    }
  }

  // Suppress faint splatter: either >=13 dB under a stronger component at nearby pan,
  // or >=24 dB under the loudest simultaneous component in the same frame (transient click leakage)
  const frameMaxE = out.reduce((m, c) => Math.max(m, c.e), 0);
  const splatterFloor = frameMaxE * 10 ** (-FRAME_SPLATTER_DB / 10);
  const kept = out.filter(
    (c) =>
      c.e >= splatterFloor &&
      !out.some((d) => d !== c && d.e * FAINT >= c.e && Math.abs(d.x - c.x) < SHARE_PLACE),
  );
  for (const c of out) {
    if (!kept.includes(c)) {
      const host = kept
        .filter((d) => Math.abs(d.x - c.x) < SHARE_PLACE)
        .sort((p, q) => q.e - p.e)[0];
      if (host) {
        host.peaks.push(...c.peaks);
        host.noise = (host.noise ?? 0) + c.e;
      }
    }
  }
  return kept;
}

/** Classify natural decay vs. abrupt release vs. reverb tail from the tracked dB envelope history. */
function classifyAcousticEnd(hist: [number, number][], peakDb: number, dropDb: number): EndReason {
  if (hist.length < 4) return 'decay';
  const last = hist[hist.length - 1];
  const first = hist[0];
  const totalDurS = (last[0] - first[0]) / 1000;
  if (totalDurS <= 0.04) return 'decay';

  const tailStartT = last[0] - 55;
  let tailIdx = hist.length - 2;
  while (tailIdx > 0 && hist[tailIdx][0] > tailStartT) tailIdx--;
  const tailDt = Math.max(0.015, (last[0] - hist[tailIdx][0]) / 1000);
  const tailSlope = (last[1] - hist[tailIdx][1]) / tailDt;

  if (tailIdx >= 2) {
    const midDt = Math.max(0.02, (hist[tailIdx][0] - first[0]) / 1000);
    const midSlope = (hist[tailIdx][1] - first[1]) / midDt;
    if (tailSlope <= -55 && midSlope > -18) return 'release';
    if (midSlope <= -30 && tailSlope > midSlope * 0.45 && hist[tailIdx][1] < peakDb - dropDb * 0.45) {
      return 'reverb-tail';
    }
  }
  return 'decay';
}

export interface BeatNullMeasure {
  /** ms from the envelope maximum before the null down to the null (90% -> 10% of the dip, linear power) */
  fallMs: number;
  /** ms from the null up to the next envelope maximum (10% -> 90% of the rise, linear power) */
  riseMs: number;
  dipDb: number;
  peakStepDb: number;
  nullMs: number;
}

/**
 * Shape of the power envelope around a dip: the interference null of two partials a few Hz apart
 * (beating sub-bass, detuned unison, modal room tail) is a slow, symmetric V whose rise time is set
 * by the beat period, while a new strike rises within one analysis window (attack + WIN_MS).
 */
export function measureBeatNull(env: [number, number][], fromMs: number, toMs: number): BeatNullMeasure | null {
  let kMin = -1;
  for (let k = 0; k < env.length; k++) {
    if (env[k][0] < fromMs || env[k][0] > toMs) continue;
    if (kMin < 0 || env[k][1] < env[kMin][1]) kMin = k;
  }
  if (kMin <= 0 || kMin >= env.length - 1) return null;
  const eMin = env[kMin][1];
  // Walk to the neighbouring envelope maxima (tolerating 0.3 dB ripple)
  const walk = (dir: 1 | -1): number => {
    let best = kMin;
    for (let k = kMin + dir; k >= 0 && k < env.length; k += dir) {
      if (env[k][1] > env[best][1]) best = k;
      else if (env[k][1] < env[best][1] * 10 ** (-0.3 / 10)) break;
    }
    return best;
  };
  const kPre = walk(-1);
  const kPost = walk(1);
  const ePre = env[kPre][1];
  const ePost = env[kPost][1];
  if (kPre === kMin || kPost === kMin) return null;
  const cross = (k0: number, k1: number, level: number): number => {
    const dir = k1 > k0 ? 1 : -1;
    for (let k = k0; k !== k1; k += dir) {
      const a0 = env[k][1];
      const a1 = env[k + dir][1];
      if ((a0 - level) * (a1 - level) <= 0 && a0 !== a1) {
        return env[k][0] + ((level - a0) / (a1 - a0)) * (env[k + dir][0] - env[k][0]);
      }
    }
    return env[k1][0];
  };
  const lvl = (hi: number, p: number) => eMin + p * (hi - eMin);
  const fallMs = cross(kMin, kPre, lvl(ePre, 0.1)) - cross(kMin, kPre, lvl(ePre, 0.9));
  const riseMs = cross(kMin, kPost, lvl(ePost, 0.9)) - cross(kMin, kPost, lvl(ePost, 0.1));
  return {
    fallMs: Math.abs(fallMs),
    riseMs: Math.abs(riseMs),
    dipDb: db(Math.min(ePre, ePost)) - db(eMin),
    peakStepDb: db(ePost) - db(ePre),
    nullMs: env[kMin][0],
  };
}

export function isBeatNull(m: BeatNullMeasure): boolean {
  const slow = Math.min(m.fallMs, m.riseMs);
  const ratio = Math.max(m.fallMs, m.riseMs) / Math.max(1e-6, slow);
  return (
    slow >= BEAT_MIN_TRANSITION_MS &&
    ratio <= BEAT_MAX_ASYMMETRY &&
    Math.abs(m.peakStepDb) <= BEAT_MAX_PEAK_STEP_DB &&
    m.dipDb >= BEAT_MIN_DIP_DB
  );
}

/**
 * Re-join same-pitch, same-place event pairs that were split at an amplitude-beating null rather
 * than at a new strike. Only the spectral power envelope of the first event's own tracked lobes is
 * used; no beat grid, no tempo, no pattern prior. Holds are only ever extended to the measured end
 * of the continuation, never shortened.
 */
function bridgeBeatNulls(
  done: SoundEvent[],
  trackOf: Map<string, { lobes: TrackedLobe[]; wl: number; wr: number }>,
  sig: { L: Float32Array; R: Float32Array; rate: number; mono: boolean; a: Analyzer; decodeDelayMs: number; offsetMs: number },
  candById: Map<string, Candidate>,
  strikeVerified: Set<string> = new Set(),
): void {
  const { L, R, rate, mono, a } = sig;
  const hop = Math.max(1, Math.round((HOP_MS * rate) / 1000));
  const cache = new SpectrumCache(a, L, R, mono, hop, 512);
  // Event time -> analysis frame-centre time (frame f starts at sample f*hop and covers WIN_MS)
  const shift = -sig.decodeDelayMs + sig.offsetMs;
  const envelope = (track: { lobes: TrackedLobe[]; wl: number; wr: number }, t0: number, t1: number): [number, number][] => {
    const out: [number, number][] = [];
    const s0 = Math.max(0, Math.floor((((t0 - shift - WIN_MS / 2) * rate) / 1000) / hop));
    const s1 = Math.ceil((((t1 - shift - WIN_MS / 2) * rate) / 1000) / hop);
    const projNorm = Math.max(0.25, track.wl * track.wl + track.wr * track.wr);
    for (let f = s0; f <= s1 && f * hop < L.length; f++) {
      const { PL, PR } = cache.get(f);
      let e = 0;
      for (const lb of track.lobes) {
        let sL = 0, sR = 0;
        for (let b = lb.lo; b <= lb.hi; b++) { sL += PL[b]; sR += PR[b]; }
        e += (track.wl * sL + track.wr * sR) / projNorm;
      }
      out.push([(f * hop * 1000) / rate + WIN_MS / 2 + shift, e]);
    }
    return out;
  };

  const absorbed = new Set<SoundEvent>();
  // Representative (the surviving first event) of every bridged chain
  const rep = new Map<SoundEvent, SoundEvent>();
  for (let j = 0; j < done.length; j++) {
    const b = done[j];
    if (!b.pitchHz || strikeVerified.has(b.id)) continue;
    let host: SoundEvent | null = null;
    let viaHarmonic = false;
    let m: BeatNullMeasure | null = null;
    const tried = new Set<SoundEvent>();
    for (let i = j - 1; i >= 0 && !host && tried.size < BEAT_MAX_HOSTS; i--) {
      const cand = done[i];
      if (b.startMs - cand.startMs > 30_000) break;
      const h = rep.get(cand) ?? cand;
      if (absorbed.has(h) || h === b || !h.pitchHz || tried.has(h)) continue;
      if (!mono && Math.abs(h.stereo.pan - b.stereo.pan) >= JOIN_PLACE) continue;
      const gap = b.startMs - h.endMs;
      const endedHere =
        h.endReason === 'decay' ||
        h.endReason === 'release' ||
        h.endReason === 'reverb-tail' ||
        (h.endReason === 'restruck' && h.endedBy === b.id);
      // Same pitch at the same place: either the host "ended" just before b, or it is still
      // sounding (a duplicate opened at a beat-null rise while the host kept ringing).
      const overlapping = h.startMs + WIN_MS < b.startMs && h.endMs > b.startMs;
      const split =
        samePitch(h.pitchHz, b.pitchHz, 75) &&
        ((endedHere && gap >= -WIN_MS && gap <= BEAT_MAX_GAP_MS) || overlapping);
      // An upper harmonic of a note that is still sounding at the same place, re-emerging from
      // its own beat null (its partner partial beats at n times the fundamental's beat rate).
      const harmonic =
        !split &&
        overlapping &&
        b.pitchHz > h.pitchHz * 1.5 &&
        isHarmonicMultiple(h.pitchHz, b.pitchHz);
      if (!split && !harmonic) continue;
      tried.add(h);
      // The envelope is followed on the lobes that were sounding before the dip: the host's own
      // lobes for a same-pitch split, the re-emerging partial's lobes for a harmonic.
      // First choice: the lobes that were sounding before the dip (the host's own lobes for a
      // same-pitch split, the re-emerging partial's lobes for a harmonic). A split whose host was
      // extended past b by an earlier bridged harmonic is also tried on b's lobes and on the
      // host's, since either may carry the cleaner interference null.
      const primary = harmonic || (overlapping && h.endMs > b.startMs + WIN_MS) ? b.id : h.id;
      const options = harmonic ? [primary] : [primary, primary === b.id ? h.id : b.id];
      let mm: BeatNullMeasure | null = null;
      for (const id of options) {
        const track = trackOf.get(id);
        if (!track || !track.lobes.length) continue;
        const from = harmonic || overlapping ? b.startMs : Math.min(h.endMs, b.startMs);
        const env = envelope(track, from - BEAT_SEARCH_MS, b.startMs + BEAT_SEARCH_MS);
        mm = measureBeatNull(env, Math.max(h.startMs + WIN_MS, from - BEAT_NULL_LOOKBACK_MS), b.startMs + WIN_MS);
        if (mm && isBeatNull(mm)) break;
      }
      if (!mm || !isBeatNull(mm)) continue;
      host = h;
      viaHarmonic = harmonic;
      m = mm;
    }
    if (!host || !m) continue;
    const track = trackOf.get(host.id)!;

    // Bridge: the host continues through the null to the continuation's measured end.
    if (b.endMs >= host.endMs) {
      host.endMs = b.endMs;
      host.endReason = b.endReason;
      if (b.endedBy) host.endedBy = b.endedBy;
      else delete host.endedBy;
    }
    host.candidates.push(...b.candidates);
    if (host.joinedBecause.length < 4) {
      host.joinedBecause.push(
        `${b.candidates[0]}: beat null at ${m.nullMs.toFixed(0)} ms (fall ${m.fallMs.toFixed(0)} ms / rise ${m.riseMs.toFixed(0)} ms, dip ${m.dipDb.toFixed(1)} dB) — same sound, not a new strike`,
      );
    }
    for (const cid of b.candidates) {
      const cr = candById.get(cid);
      if (cr) {
        cr.disposition = 'merged';
        cr.mergedInto = host.id;
        cr.reason = 'beat-null continuation';
      }
    }
    // Later events that this one restruck now refer to the host
    for (const ev of done) if (ev.endedBy === b.id && ev !== host) ev.endedBy = host.id;
    if (!viaHarmonic) trackOf.set(host.id, track);
    absorbed.add(b);
    rep.set(b, host);
  }
  if (absorbed.size) {
    const keep = done.filter((e) => !absorbed.has(e));
    done.length = 0;
    done.push(...keep);
  }
}

/**
 * A harmonic of a note that is still sounding at the same place can rise out of the note's own
 * interference envelope (a detuned unison's 2nd harmonics beat twice as fast as the fundamentals)
 * and be picked up as a separate "new" sound. It is the same note when its rise is NOT a strike:
 * on a pitch-adaptive fine envelope of that partial there is no step-like jump at its onset.
 * A genuine later strike of the same harmonic (an octave played over a held note) has one and is
 * kept. A harmonic that reaches the detector within the note's first analysis window is part of
 * the same attack. Holds are only extended (to the absorbed partial's end), never shortened.
 */
function absorbHarmonicSwells(
  done: SoundEvent[],
  sig: { L: Float32Array; R: Float32Array; rate: number; mono: boolean; decodeDelayMs: number; offsetMs: number },
  candById: Map<string, Candidate>,
  strikeVerified: Set<string>,
): void {
  const { L, R, rate, mono } = sig;
  const toSig = (ms: number) => ms + sig.decodeDelayMs - sig.offsetMs;
  const absorbed = new Set<SoundEvent>();
  for (let i = 0; i < done.length; i++) {
    const x = done[i];
    if (!x.pitchHz || strikeVerified.has(x.id)) continue;
    let host: SoundEvent | null = null;
    for (let j = i - 1; j >= 0 && x.startMs - done[j].startMs <= 30_000; j--) {
      const h = done[j];
      if (absorbed.has(h) || !h.pitchHz) continue;
      if (h.startMs >= x.startMs || h.endMs <= x.startMs) continue;
      if (!mono && Math.abs(h.stereo.pan - x.stereo.pan) >= JOIN_PLACE) continue;
      if (x.pitchHz < h.pitchHz * 1.5 || !(isHarmonicMultiple(h.pitchHz, x.pitchHz) || isSieveHarmonic(h.pitchHz, x.pitchHz))) continue;
      if (x.timbre.levelDb > h.timbre.levelDb) continue;
      host = h;
      break;
    }
    if (!host) continue;
    // Within the host's first analysis window the partial is part of the same attack (an upper
    // harmonic reaching the detector a few frames after the louder low partials).
    const sameAttack = x.startMs - host.startMs <= WIN_MS;
    const W = fineWindowMs(host.pitchHz);
    const th = ((x.stereo.pan + 1) * Math.PI) / 4;
    const wl = mono ? 0.5 : Math.cos(th) ** 2;
    const wr = mono ? 0.5 : Math.sin(th) ** 2;
    const t0 = toSig(x.startMs);
    const st = sameAttack
      ? null
      : strongestStep(fineEnvelope(L, R, rate, [x.pitchHz], wl, wr, W, t0 - WIN_MS - 3 * W, t0 + WIN_MS + 2 * W, 1), t0 - WIN_MS, t0 + WIN_MS);
    if (st && st.jump >= STEP_MIN_JUMP && st.sharpness >= STEP_MIN_SHARPNESS) continue;
    absorbed.add(x);
    if (x.endMs > host.endMs) {
      host.endMs = x.endMs;
      host.endReason = x.endReason;
      if (x.endedBy) host.endedBy = x.endedBy;
      else delete host.endedBy;
    }
    host.candidates.push(...x.candidates);
    if (host.joinedBecause.length < 4) {
      host.joinedBecause.push(
        sameAttack
          ? `${x.candidates[0]}: harmonic ${x.pitchHz.toFixed(0)} Hz of this note, ${(x.startMs - host.startMs).toFixed(0)} ms into its attack`
          : `${x.candidates[0]}: harmonic ${x.pitchHz.toFixed(0)} Hz swelling out of this note's own envelope (no strike: ${st ? `+${(100 * st.jump).toFixed(0)}% at ${st.sharpness.toFixed(1)}x` : 'no rise'})`,
      );
    }
    for (const cid of x.candidates) {
      const cr = candById.get(cid);
      if (cr) { cr.disposition = 'merged'; cr.mergedInto = host.id; cr.reason = 'harmonic swell of a sounding note'; }
    }
    for (const ev of done) if (ev.endedBy === x.id) ev.endedBy = host.id;
  }
  if (absorbed.size) {
    const keep = done.filter((e) => !absorbed.has(e));
    done.length = 0;
    done.push(...keep);
  }
}

const ATTACK_PARTIAL_ONSET_MS = 2.5;
const ATTACK_PARTIAL_MAX_MS = 80;
const ATTACK_PARTIAL_PAN = 0.05;
const ATTACK_PARTIAL_UNDER_DB = 6;

/**
 * Inharmonic strike partials (hammer / mallet / struck-bar modes above f0) die within tens of ms
 * while the harmonic body rings on. When such a short pitched component starts at the same instant
 * (within the onset refiner's precision) and the same stereo position as a louder, longer, harmonic
 * body, and its frequency is NOT a harmonic of that body, it is the same physical strike.
 * Distinct simultaneous instruments are not absorbed: they differ in place, onset, length,
 * level or harmonic relation (e.g. a kick under a bass sits below f0, a hi-hat is unpitched).
 */
function absorbAttackPartials(done: SoundEvent[], mono: boolean, candById: Map<string, Candidate>): void {
  const absorbed = new Set<SoundEvent>();
  for (let i = 0; i < done.length; i++) {
    const x = done[i];
    if (!x.pitchHz || x.endMs - x.startMs > ATTACK_PARTIAL_MAX_MS) continue;
    if (x.endReason !== 'decay' && x.endReason !== 'release' && x.endReason !== 'reverb-tail') continue;
    let host: SoundEvent | null = null;
    for (let j = i - 1; j >= 0 && x.startMs - done[j].startMs <= ATTACK_PARTIAL_ONSET_MS; j--) if (fits(done[j])) { host = done[j]; break; }
    for (let j = i + 1; !host && j < done.length && done[j].startMs - x.startMs <= ATTACK_PARTIAL_ONSET_MS; j++) if (fits(done[j])) host = done[j];
    if (!host) continue;
    absorbed.add(x);
    host.candidates.push(...x.candidates);
    if (host.joinedBecause.length < 4) {
      host.joinedBecause.push(
        `${x.candidates[0]}: inharmonic strike partial ${x.pitchHz.toFixed(0)} Hz (${(x.endMs - x.startMs).toFixed(0)} ms, ${(host.timbre.levelDb - x.timbre.levelDb).toFixed(0)} dB under) of the same attack`,
      );
    }
    for (const cid of x.candidates) {
      const cr = candById.get(cid);
      if (cr) { cr.disposition = 'merged'; cr.mergedInto = host.id; cr.reason = 'inharmonic strike partial'; }
    }
    function fits(h: SoundEvent): boolean {
      if (h === x || absorbed.has(h) || !h.pitchHz || h.pitchClarity < 0.5) return false;
      if (Math.abs(h.startMs - x.startMs) > ATTACK_PARTIAL_ONSET_MS) return false;
      if (!mono && Math.abs(h.stereo.pan - x.stereo.pan) > ATTACK_PARTIAL_PAN) return false;
      if (h.endMs - h.startMs < 2 * (x.endMs - x.startMs)) return false;
      if (h.timbre.levelDb - x.timbre.levelDb < ATTACK_PARTIAL_UNDER_DB) return false;
      return x.pitchHz! > 1.5 * h.pitchHz && !isHarmonicMultiple(h.pitchHz, x.pitchHz!) && !isNearHarmonic(h.pitchHz, x.pitchHz!);
    }
  }
  if (absorbed.size) {
    const keep = done.filter((e) => !absorbed.has(e));
    done.length = 0;
    done.push(...keep);
  }
}

/** Same harmonic test as the grouping sieve: order n <= 12 within min(0.18, n * HARM_TOL) of n * f0. */
function isSieveHarmonic(f0: number, hi: number): boolean {
  const n = Math.round(hi / f0);
  return n >= 2 && n <= 12 && Math.abs(hi / f0 - n) <= Math.min(0.18, n * HARM_TOL);
}

/** True when `hi` lies within 75 cents of any integer harmonic of `f0` (up to the 16th). */
function isNearHarmonic(f0: number, hi: number): boolean {
  const n = Math.round(hi / f0);
  return n >= 1 && n <= 16 && cents(hi, n * f0) < 75;
}

interface DetectParams {
  a: Analyzer;
  mono: boolean;
  /** current frame, the frame one window back (lag), and two windows back (lag2; = pre when unavailable) */
  cur: FrameSlot;
  pre: FrameSlot;
  pre2: FrameSlot;
  hasLag2: boolean;
  floorT: Float32Array;
  floorL: Float32Array;
  floorR: Float32Array;
  eps: number;
  gainLin: number;
  swellGainLin: number;
  floorLin: number;
  dynFloor: number;
  binSpread: number;
  nearSpread: number;
  /** true when a live sound already owns bin b (a swell may not start there) */
  heldByLive: (b: number) => boolean;
}

const LOBE_GAIN_LIN = 10 ** (2.2 / 10);

/**
 * Stage 2a: spectral peaks carrying NEW energy in this frame (total or either channel), or a slow
 * swell against the frame two windows back. Pure function of the cached frames.
 */
function detectNewEnergyPeaks(p: DetectParams): Peak[] {
  const { a, mono, cur, pre, pre2, hasLag2, floorT, floorL, floorR, eps, gainLin, swellGainLin, floorLin, dynFloor, binSpread, nearSpread } = p;
  const PL = cur.PL, PR = cur.PR, QL = pre.PL, QR = pre.PR, Q2L = pre2.PL, Q2R = pre2.PR;
  const lobePost = cur.lobeT, lobePostL = cur.lobeL, lobePostR = cur.lobeR;
  const lobePreL = pre.lobeL, lobePreR = pre.lobeR;
  const prefPost = cur.prefT, prefPre = pre.prefT, prefPre2 = pre2.prefS;
  const hb = a.lobeHalfBins;
  const minBin = a.minBin, maxBin = a.maxBin, bins = a.bins;

  // Largest energy that is LEAVING a bin within ±binSpread of b. Only bins whose energy is
  // leaving (vibrato/chorus/stopping) mask neighbouring bins; a stationary ringing harmonic does
  // NOT mask a new sound at a neighbouring frequency. Evaluated only for bins that already pass
  // the cheaper lobe tests.
  const movedMaxT = (b: number): number => {
    let m = 0;
    const e = Math.min(maxBin, b + binSpread);
    for (let k = Math.max(minBin, b - binSpread); k <= e; k++) {
      const preB = QL[k] + QR[k];
      if (PL[k] + PR[k] < 0.85 * preB) {
        const v = Math.fround(preB);
        if (v > m) m = v;
      }
    }
    return m;
  };
  const movedMaxC = (P: Float32Array, Q: Float32Array, b: number): number => {
    let m = 0;
    const e = Math.min(maxBin, b + binSpread);
    for (let k = Math.max(minBin, b - binSpread); k <= e; k++) if (P[k] < 0.85 * Q[k] && Q[k] > m) m = Q[k];
    return m;
  };

  const rawPeaks: Peak[] = [];
  for (let b = minBin; b <= maxBin; b++) {
    const postL = lobePost[b];
    const lpL = lobePreL[b];
    const lpR = lobePreR[b];
    const lobePreB = Math.fround(lpL + lpR);
    const totGain =
      postL >= LOBE_GAIN_LIN * (lobePreB + eps) &&
      postL - lobePreB >= floorLin * floorT[b] &&
      PL[b] + PR[b] >= gainLin * (Math.max(Math.fround(QL[b] + QR[b]), movedMaxT(b)) + eps);
    const leftGain =
      !mono &&
      lobePostL[b] >= LOBE_GAIN_LIN * (lpL + eps) &&
      lobePostL[b] - lpL >= floorLin * floorL[b] &&
      lobePostL[b] >= dynFloor * 0.5 &&
      PL[b] >= gainLin * (Math.max(QL[b], movedMaxC(PL, QL, b)) + eps);
    const rightGain =
      !mono &&
      lobePostR[b] >= LOBE_GAIN_LIN * (lpR + eps) &&
      lobePostR[b] - lpR >= floorLin * floorR[b] &&
      lobePostR[b] >= dynFloor * 0.5 &&
      PR[b] >= gainLin * (Math.max(QR[b], movedMaxC(PR, QR, b)) + eps);

    let det: 'new-energy' | 'swell' | null = null;
    if (totGain || leftGain || rightGain) {
      det = 'new-energy';
    } else if (hasLag2 && postL > lobePreB * 1.15 && postL >= dynFloor) {
      const lo = Math.max(0, b - hb);
      const hi = Math.min(bins - 1, b + hb);
      const lobePre2B = Math.fround(prefPre2[hi + 1] - prefPre2[lo]);
      if (
        postL >= swellGainLin * (lobePre2B + eps) &&
        postL - lobePre2B >= floorLin * floorT[b] &&
        !p.heldByLive(b)
      ) {
        det = 'swell';
      }
    }
    if (!det) continue;

    // Reject stopping-sound spectral widening when broader neighbourhood energy is falling
    const nLo = Math.max(0, b - nearSpread);
    const nHi = Math.min(bins - 1, b + nearSpread);
    const nearPost = prefPost[nHi + 1] - prefPost[nLo];
    const nearPre = det === 'swell' ? prefPre2[nHi + 1] - prefPre2[nLo] : prefPre[nHi + 1] - prefPre[nLo];
    if (nearPost < nearPre && !leftGain && !rightGain) continue;

    // Local spectral peak within ±hb bins (on total spectrum, or on gaining channel when per-channel triggered)
    const chSpec = !totGain && leftGain && !rightGain ? PL : !totGain && rightGain && !leftGain ? PR : null;
    const valAt = (k: number) => (chSpec ? chSpec[k] : PL[k] + PR[k]);
    const v = valAt(b);
    if (v < valAt(b - 1) || v < valAt(b + 1)) continue;
    let isLobeMax = true;
    for (let k = Math.max(minBin, b - hb); k <= Math.min(maxBin, b + hb); k++) {
      if (k !== b && valAt(k) > v) { isLobeMax = false; break; }
    }
    if (!isLobeMax) continue;

    // Parabolic frequency interpolation on log power
    const y0 = db(valAt(b - 1));
    const y1 = db(v);
    const y2 = db(valAt(b + 1));
    const den = y0 - 2 * y1 + y2;
    const hz = a.hzOf(b + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0));

    // Per-lobe stereo balance (use gained L/R whenever bin was already held by another sound)
    const refL = det === 'swell' ? Q2L : QL;
    const refR = det === 'swell' ? Q2R : QR;
    let pL = 0, pR = 0, qL = 0, qR = 0;
    for (let k = Math.max(minBin, b - hb); k <= Math.min(maxBin, b + hb); k++) {
      pL += PL[k];
      pR += PR[k];
      qL += refL[k];
      qR += refR[k];
    }
    const held = qL + qR >= 0.2 * (pL + pR);
    // Amplitude-difference gain (sqrt(p) - sqrt(q))^2 avoids the 2*|A|*|B|*cos(phi) cross-term
    // blowup when a new sound enters at the exact same frequency as an existing opposite-pan sound.
    const gL = Math.max(0, Math.sqrt(Math.max(0, pL)) - Math.sqrt(Math.max(0, qL))) ** 2;
    const gR = Math.max(0, Math.sqrt(Math.max(0, pR)) - Math.sqrt(Math.max(0, qR))) ** 2;
    const useGain = held && gL + gR > 0;
    const bl = useGain ? gL : pL;
    const br = useGain ? gR : pR;
    const norm = bl + br || 1;
    const eVal = held ? gL + gR : Math.max(0, pL + pR - (qL + qR));
    if (eVal <= 0) continue;
    const l = (eVal * bl) / norm;
    const r = (eVal * br) / norm;
    rawPeaks.push({ bin: b, hz, e: eVal, l, r, x: mono ? 0 : xOf(l, r), detector: det });
  }
  return rawPeaks;
}

export function runEngine(src: EngineSource, o: EngineOptions = {}): EngineOutput {
  const drop = o.endDropDb ?? 10;
  const rate = src.info.sampleRate;
  const L = src.left;
  const mono = isMonoSignal(L, src.right);
  const R = mono ? L : src.right!;

  const a = analyzer(rate, WIN_MS);
  const hop = Math.max(1, Math.round((HOP_MS * rate) / 1000));
  const lag = Math.max(1, Math.round(WIN_MS / HOP_MS));
  const lag2 = lag * 2;
  const ringLen = lag2 + 1;
  const nFrames = Math.ceil(L.length / hop);
  const tOf = (f: number) => (f * hop * 1000) / rate;

  // Exact Parseval-consistent peak frame energy (mean-square L+R across loudest WIN_MS frame)
  let maxE = 0;
  for (let s = 0; s < L.length; s += hop) {
    let e = 0;
    const end = Math.min(L.length, s + a.win);
    let cnt = 0;
    for (let i = s; i < end; i += 2) {
      e += L[i] * L[i] + R[i] * R[i];
      cnt++;
    }
    if (cnt > 0) maxE = Math.max(maxE, e / cnt);
  }
  const eps = maxE * 1e-10;
  const gate = maxE * 10 ** (GATE_DB / 10);

  const hb = a.lobeHalfBins;
  const binSpread = Math.max(1, Math.round(SPREAD_HZ / a.hzPerBin));
  const nearSpread = Math.max(3, Math.round(160 / a.hzPerBin));
  const gainLin = 10 ** (GAIN_DB / 10);
  const swellGainLin = 10 ** (SWELL_GAIN_DB / 10);
  const floorLin = 10 ** (FLOOR_DB / 10);
  const localMaskLin = 10 ** (LOCAL_MASK_DB / 10);
  const dropLin = 10 ** (-drop / 10);

  // Frame cache (one packed stereo FFT per frame; prefix sums, lobe energies and noise floors
  // computed once per frame and kept with the spectrum for the lag / 2 x lag reference frames).
  const frames = new FrameRing(a, L, R, mono, hop, ringLen);
  const floorLobe = frames.floorT;
  const floorLobeL = frames.floorL;
  const floorLobeR = frames.floorR;
  const ringL = frames.slots.map((x) => x.PL);
  const ringR = frames.slots.map((x) => x.PR);

  // Running local frame energy (~400 ms exponential average) for perceptual masking without flattening dynamics
  let localFrameE = 0;
  const localAlpha = 1 - Math.exp(-HOP_MS / 250);

  // Short-window onset refiner state
  const shortAn = analyzer(rate, SHORT_WIN_MS);
  const shortWin = Math.max(16, Math.round((SHORT_WIN_MS * rate) / 1000));
  const shortHann = Float64Array.from(
    { length: shortWin },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / shortWin),
  );
  let shortSumW = 0;
  for (let i = 0; i < shortWin; i++) shortSumW += shortHann[i];
  const shortBufL = new Float32Array(shortAn.bins);
  const shortBufR = new Float32Array(shortAn.bins);

  const live: Live[] = [];
  const done: SoundEvent[] = [];
  const candidates: Candidate[] = [];
  const candById = new Map<string, Candidate>();
  const addCand = (c: Candidate) => {
    if (candidates.length < MAX_CANDIDATES) {
      candidates.push(c);
      candById.set(c.id, c);
    }
  };
  const u = stopPoint(dropLin);
  // The guard is consulted once per block of GUARD_BLOCK frames (its wall-clock and heap probes
  // cost more than a frame's arithmetic); the iteration cap is expressed in blocks.
  const GUARD_BLOCK = 16;
  const guard = new LoopGuard({ maxIterations: Math.ceil(nFrames / GUARD_BLOCK) + 1, maxMs: o.maxMs ?? 60_000 });
  let serial = 0;

  const makeLobes = (hzs: number[], noisy: boolean, pan: number): TrackedLobe[] => {
    const span = noisy ? Math.max(2, Math.round((LOBE_HALF_HZ * 2) / a.hzPerBin)) : hb;
    // Bins already owned by active sounds at nearly the same stereo position
    const occupied = new Set<number>();
    for (const old of live) {
      if (mono || Math.abs(old.ev.stereo.pan - pan) < SHARE_PLACE) {
        for (const b of old.bins) occupied.add(b);
      }
    }
    const raw = hzs
      .map((hz) => {
        const b = a.binOf(hz);
        let lo = Math.max(a.minBin, b - span);
        let hi = Math.min(a.maxBin, b + span);
        // Trim edge bins already occupied by another same-pan sound (keeps center bin b clean)
        while (lo < b && occupied.has(lo)) lo++;
        while (hi > b && occupied.has(hi)) hi--;
        return { hz, lo, hi, peakE: 0 };
      })
      .sort((p, q) => p.lo - q.lo);
    const merged: TrackedLobe[] = [];
    for (const lb of raw) {
      const prev = merged[merged.length - 1];
      if (prev && lb.lo <= prev.hi) prev.hi = Math.max(prev.hi, lb.hi);
      else merged.push(lb);
    }
    return merged;
  };

  /**
   * Measure tracked energy of `lv` in frame (PL, PR).
   * Uses exact 2x2 non-negative stereo power demixing whenever another live sound
   * overlaps a frequency lobe at a distinct stereo position (|lv.wl - other.wl| >= 0.22).
   */
  const measureLiveEnergy = (lv: Live, PL: Float32Array, PR: Float32Array): number => {
    let total = 0;
    for (const lb of lv.lobes) {
      let sL = 0;
      let sR = 0;
      for (let b = lb.lo; b <= lb.hi; b++) {
        sL += PL[b];
        sR += PR[b];
      }
      if (!mono) {
        let partner: Live | null = null;
        let bestSep = 0.22;
        for (const other of live) {
          if (other === lv) continue;
          const sep = Math.abs(lv.wl - other.wl);
          if (sep < bestSep) continue;
          if (other.lobes.some((ol) => ol.lo <= lb.hi && ol.hi >= lb.lo)) {
            bestSep = sep;
            partner = other;
          }
        }
        if (partner) {
          const det = lv.wl - partner.wl;
          const demixed = (partner.wr * sL - partner.wl * sR) / det;
          total += Math.max(0, Math.min(sL + sR, demixed));
          continue;
        }
      }
      const projNorm = Math.max(0.25, lv.wl * lv.wl + lv.wr * lv.wr);
      total += (lv.wl * sL + lv.wr * sR) / projNorm;
    }
    return total;
  };

  /**
   * When a staggered harmonic partial or fundamental merges into an already-live event during the
   * attack window (e.g. a 47 Hz fundamental entering 5 ms after its 4th harmonic at 195 Hz), add
   * its uncovered frequency lobes to `target.lobes` so sustain tracking follows the full body
   * instead of ending prematurely when the brief upper partial decays.
   */
  const absorbMergedLobes = (target: Live, hzs: number[], noisy: boolean, PL: Float32Array, PR: Float32Array) => {
    const incoming = makeLobes(hzs, noisy, target.ev.stereo.pan);
    let added = false;
    const projNorm = Math.max(0.25, target.wl * target.wl + target.wr * target.wr);
    for (const lb of incoming) {
      if (target.lobes.some((old) => old.lo <= lb.hi && old.hi >= lb.lo)) continue;
      let sL = 0, sR = 0;
      for (let b = lb.lo; b <= lb.hi; b++) { sL += PL[b]; sR += PR[b]; }
      lb.peakE = (target.wl * sL + target.wr * sR) / projNorm;
      target.lobes.push(lb);
      for (let b = lb.lo; b <= lb.hi; b++) target.bins.add(b);
      if (target.ev.partialsHz.length < 24) target.ev.partialsHz.push(+lb.hz.toFixed(1));
      added = true;
    }
    if (added) {
      target.lobes.sort((p, q) => p.lo - q.lo);
      const eNow = measureLiveEnergy(target, PL, PR);
      target.peak = Math.max(target.peak, eNow);
      target.minAfterPeak = target.peak;
      target.recent = [];
    }
  };

  // Tracked lobes and stereo weights of every finished event (for the beat-null bridging pass)
  const trackOf = new Map<string, { lobes: TrackedLobe[]; wl: number; wr: number }>();
  const finish = (lv: Live, endMs: number, reason: EndReason, by?: string) => {
    trackOf.set(lv.ev.id, { lobes: lv.lobes.map((lb) => ({ ...lb })), wl: lv.wl, wr: lv.wr });
    const finalEnd = Math.max(lv.ev.startMs, endMs);
    lv.ev.endMs = +finalEnd.toFixed(2);
    lv.ev.endReason = reason;
    if (by) lv.ev.endedBy = by;
    done.push(lv.ev);
    const idx = live.indexOf(lv);
    if (idx >= 0) live.splice(idx, 1);
  };

  const startLiveEvent = (
    f: number,
    c: Comp,
    cid: string,
    QL: Float32Array,
    QR: Float32Array,
    PL: Float32Array,
    PR: Float32Array,
    customStart?: { startMs: number; peakMs: number },
    inheritedLobes?: TrackedLobe[],
  ): Live => {
    const t = tOf(f);
    const wl = mono ? 0.5 : c.l;
    const wr = mono ? 0.5 : c.r;
    // Prefer partials not within ±100 Hz of an already-ringing same-pan sound (avoids 8 ms beating)
    const activeHz: number[] = [];
    for (const old of live) {
      if (mono || Math.abs(old.ev.stereo.pan - c.x) < SHARE_PLACE) {
        for (const lb of old.lobes) activeHz.push(lb.hz);
      }
    }
    const cleanPeaks = c.peaks.filter((p) => !activeHz.some((hz) => Math.abs(p.hz - hz) < 100));
    const timingPeaks = cleanPeaks.length > 0 ? cleanPeaks : c.peaks;
    const timing =
      customStart ??
      refineStartMs(
        L,
        R,
        rate,
        t,
        timingPeaks,
        wl,
        wr,
        c.noisy,
        shortAn,
        shortHann,
        shortSumW,
        shortBufL,
        shortBufR,
      );
    const startMs = Math.max(0, timing.startMs - src.info.decodeDelayMs + src.info.offsetMs);
    const attackMs = Math.max(0, timing.peakMs - timing.startMs);
    const id = `${src.info.name}#${Math.round(startMs * 10)}-${c.f0 ? Math.round(c.f0) : 'n'}-${serial++}`;

    const lobes = inheritedLobes ? inheritedLobes.map((lb) => ({ ...lb, peakE: 0 })) : makeLobes(c.lobesHz, c.noisy, mono ? 0 : c.x);
    const binSet = new Set<number>();
    for (const lb of lobes) for (let b = lb.lo; b <= lb.hi; b++) binSet.add(b);

    const pan = mono ? 0 : +c.x.toFixed(3);
    const conf = mono ? 0 : +c.conf.toFixed(2);
    const stereo: StereoEstimate = {
      left: mono ? 0.5 : +c.l.toFixed(3),
      right: mono ? 0.5 : +c.r.toFixed(3),
      pan,
      confidence: conf,
      method: mono ? 'mono' : 'components',
      centerKind: classifyCenterKind(pan, conf, mono),
    };

    const timbre: Timbre = {
      brightnessHz: Math.round(c.peaks.reduce((s, p) => s + p.hz * p.e, 0) / Math.max(c.e, 1e-30)),
      noisiness: c.noisy ? 1 : +Math.max(0, 1 - c.clarity).toFixed(2),
      harmonicity: +c.clarity.toFixed(2),
      attackMs: +attackMs.toFixed(1),
      decayDbPerS: 0,
      levelDb: +(db(c.e) - db(maxE)).toFixed(1),
      relativeDynamicsDb: 0,
    };

    const ev: SoundEvent = {
      id,
      source: src.info.name,
      startMs: +startMs.toFixed(2),
      endMs: +startMs.toFixed(2),
      endReason: 'audio-end',
      pitchHz: c.f0 ? +c.f0.toFixed(2) : null,
      pitchClarity: +c.clarity.toFixed(2),
      partialsHz: c.peaks.map((p) => +p.hz.toFixed(1)).slice(0, 24),
      timbre,
      instrument: { label: 'unknown', role: 'unknown', confidence: 0 },
      stereo,
      candidates: [cid],
      joinedBecause: [],
      lane: 0,
      status: 'written',
    };

    const lv: Live = {
      ev,
      detectFrameMs: t,
      lobes,
      bins: binSet,
      wl,
      wr,
      first: 0,
      peak: 0,
      peakMs: startMs,
      pre: 0,
      recent: [],
      prevE: NaN,
      prevT: NaN,
      f0: c.f0,
      harmonics: c.peaks.length,
      minAfterPeak: Infinity,
      minAfterPeakMs: startMs,
      hist: [],
      env: [],
      stepCheckedTo: -Infinity,
    };

    lv.pre = inheritedLobes ? 0 : measureLiveEnergy(lv, QL, QR);
    lv.peak = measureLiveEnergy(lv, PL, PR);
    if (lv.peak <= 0) lv.peak = c.e;
    lv.minAfterPeak = lv.peak;
    for (const lb of lv.lobes) {
      let sL = 0, sR = 0;
      for (let b = lb.lo; b <= lb.hi; b++) { sL += PL[b]; sR += PR[b]; }
      lb.peakE = (lv.wl * sL + lv.wr * sR) / Math.max(0.25, lv.wl * lv.wl + lv.wr * lv.wr);
    }
    lv.first = lv.peak;
    lv.hist.push([t, db(lv.peak)]);
    return lv;
  };

  /** Close `lv` as re-struck and open the new strike at the same pitch and place. */
  const restrike = (
    lv: Live,
    f: number,
    e: number,
    timing: { startMs: number; peakMs: number },
    QLprev: Float32Array,
    QRprev: Float32Array,
    PL: Float32Array,
    PR: Float32Array,
    peaksForStart: { hz: number; e: number }[],
    detector: string,
  ): Live => {
    const restrikeStart = Math.max(lv.ev.startMs + 35, timing.startMs);
    const cid = `c${f}-${candidates.length}`;
    const comp: Comp = {
      bins: [...lv.bins],
      lobesHz: lv.lobes.map((lb) => lb.hz),
      peaks: peaksForStart,
      f0: lv.f0,
      clarity: lv.ev.pitchClarity,
      l: lv.wl,
      r: lv.wr,
      x: lv.ev.stereo.pan,
      conf: lv.ev.stereo.confidence,
      e,
      noisy: lv.f0 === null,
      lo: lv.lobes[0].hz,
      hi: lv.lobes[lv.lobes.length - 1].hz,
      detector: 'new-energy',
    };
    const nextLv = startLiveEvent(
      f,
      comp,
      cid,
      QLprev,
      QRprev,
      PL,
      PR,
      { startMs: restrikeStart, peakMs: Math.max(restrikeStart, timing.peakMs) },
      lv.lobes,
    );
    addCand({
      id: cid,
      detector,
      timeMs: +restrikeStart.toFixed(2),
      hzLo: +comp.lo.toFixed(1),
      hzHi: +comp.hi.toFixed(1),
      strengthDb: +(db(e) - db(gate)).toFixed(1),
      pan: lv.ev.stereo.pan,
      disposition: 'accepted',
      mergedInto: nextLv.ev.id,
    });
    finish(lv, Math.max(lv.ev.startMs, restrikeStart - 1), 'restruck', nextLv.ev.id);
    live.push(nextLv);
    return nextLv;
  };

  // L + R, built on first use by the precise frequency check
  let mid: Float32Array | undefined;
  // Events opened by a verified step-like strike (never re-joined as beat-null continuations)
  const strikeVerified = new Set<string>();
  /**
   * Step-like strike of `lv`'s own strongest partials between signal times lo and hi (ms), on a
   * pitch-adaptive fine envelope (envelope.ts). Null when the rise is smooth (interference swell).
   */
  const findStep = (lv: Live, lo: number, hi: number): (StepRise & { winMs: number }) | null => {
    if (lv.f0 === null || !lv.lobes.length) return null;
    const startSig = lv.ev.startMs + src.info.decodeDelayMs - src.info.offsetMs;
    const from = Math.max(lo, startSig + Math.max(PEAK_MS, 75));
    if (hi <= from) return null;
    const W = fineWindowMs(lv.f0);
    const strongest = [...lv.lobes].sort((p, q) => q.peakE - p.peakE).slice(0, 3);
    const fine = fineEnvelope(L, R, rate, strongest.map((lb) => lb.hz), lv.wl, lv.wr, W, from - 3 * W, hi + 2 * W, 1);
    const st = strongestStep(fine, from, hi);
    return st && st.jump >= STEP_MIN_JUMP && st.sharpness >= STEP_MIN_SHARPNESS ? { ...st, winMs: W } : null;
  };

  /** Re-strike `lv` at a verified fine-envelope step. */
  const applyStep = (
    lv: Live,
    f: number,
    e: number,
    st: StepRise & { winMs: number },
    QLprev: Float32Array,
    QRprev: Float32Array,
    PL: Float32Array,
    PR: Float32Array,
  ): Live => {
    const W = st.winMs;
    const peaksForStart = lv.lobes.map((lb) => ({ hz: lb.hz, e: Math.max(lb.peakE, 1e-12) }));
    const timing = refineStartMs(
      L, R, rate, st.atMs, peaksForStart, lv.wl, lv.wr, false,
      shortAn, shortHann, shortSumW, shortBufL, shortBufR,
      st.atMs - W / 2 - 5, st.atMs + W + 5,
    );
    const nextLv = restrike(lv, f, e, timing, QLprev, QRprev, PL, PR, peaksForStart, 'restrike-step');
    strikeVerified.add(nextLv.ev.id);
    nextLv.ev.joinedBecause.push(
      `re-strike inside a rising envelope: +${(100 * st.jump).toFixed(0)}% amplitude within ${W.toFixed(1)} ms, ${st.sharpness.toFixed(1)}x the movement before it`,
    );
    return nextLv;
  };

  const dormant: Dormant[] = [];
  const ENV_KEEP = Math.ceil((2 * BEAT_SEARCH_MS + BEAT_MAX_GAP_MS) / HOP_MS);
  const pushEnv = (lv: Live, t: number, e: number) => {
    lv.env.push([t, e]);
    if (lv.env.length > ENV_KEEP) lv.env.shift();
  };

  for (let f = 0; f < nFrames; f++) {
    if (f % GUARD_BLOCK === 0 && !guard.step()) break;

    const cur = frames.analyse(f);
    const PL = cur.PL;
    const PR = cur.PR;
    const prefPost = cur.prefT;

    const t = tOf(f);
    const frameTotE = prefPost[a.maxBin + 1] - prefPost[a.minBin];
    localFrameE = f === 0 ? frameTotE : localFrameE + localAlpha * (frameTotE - localFrameE);

    // ---- 0. Recently ended pitched sounds: was the "end" only an amplitude-beating null?
    for (let k = dormant.length - 1; k >= 0; k--) {
      const d = dormant[k];
      const e = measureLiveEnergy(d.lv, PL, PR);
      pushEnv(d.lv, t, e);
      if (d.riseT === null) {
        if (t - d.endT > BEAT_MAX_GAP_MS) { dormant.splice(k, 1); continue; }
        if (e >= d.stopFloor) { d.riseT = t; d.maxE = e; }
        continue;
      }
      if (e > d.maxE) { d.maxE = e; if (t - d.riseT <= BEAT_SEARCH_MS) continue; }
      if (e >= d.maxE * 10 ** (-0.3 / 10) && t - d.riseT <= BEAT_SEARCH_MS) continue;
      dormant.splice(k, 1);
      // A new sound at the same pitch and place was already found during the rise: leave the
      // decision to the bridging pass (which sees both events).
      const lvPitch = d.lv.f0!;
      const taken = live.some(
        (o) =>
          o.ev.startMs > d.lv.ev.endMs - 2 &&
          o.f0 !== null &&
          samePitch(o.f0, lvPitch, 75) &&
          (mono || Math.abs(o.ev.stereo.pan - d.lv.ev.stereo.pan) < JOIN_PLACE),
      );
      if (taken) continue;
      const m = measureBeatNull(d.lv.env, d.endT - WIN_MS, t);
      if (!m || !isBeatNull(m)) continue;
      const idx = done.indexOf(d.lv.ev);
      if (idx < 0) continue;
      done.splice(idx, 1);
      if (d.lv.ev.joinedBecause.length < 4) {
        d.lv.ev.joinedBecause.push(
          `beat null at ${m.nullMs.toFixed(0)} ms (fall ${m.fallMs.toFixed(0)} ms / rise ${m.riseMs.toFixed(0)} ms, dip ${m.dipDb.toFixed(1)} dB) — sustained through, not ended`,
        );
      }
      delete d.lv.ev.endedBy;
      d.lv.ev.endReason = 'audio-end';
      d.lv.recent = [];
      d.lv.prevE = NaN;
      d.lv.prevT = NaN;
      d.lv.minAfterPeak = e;
      d.lv.minAfterPeakMs = t;
      live.push(d.lv);
      // The rise out of the null may itself carry a new strike (re-struck while the unison was
      // swelling back): the sound continues through the null and is re-struck at the step.
      const st = findStep(d.lv, d.riseT - WIN_MS, t + WIN_MS);
      if (st) {
        d.lv.stepCheckedTo = t + WIN_MS;
        const QLprev = ringL[(f - Math.min(f, lag)) % ringLen];
        const QRprev = ringR[(f - Math.min(f, lag)) % ringLen];
        applyStep(d.lv, f, e, st, QLprev, QRprev, PL, PR).stepCheckedTo = t + WIN_MS;
      }
    }

    // ---- 1. Follow sounds already sounding (and detect same-pitch re-articulations)
    for (const lv of [...live]) {
      const e = measureLiveEnergy(lv, PL, PR);
      pushEnv(lv, t, e);
      if (t <= lv.ev.startMs + PEAK_MS) {
        if (e > lv.peak) {
          lv.peak = e;
          lv.peakMs = t;
          lv.minAfterPeak = e;
          lv.minAfterPeakMs = t;
        }
        for (const lb of lv.lobes) {
          let sL = 0, sR = 0;
          for (let b = lb.lo; b <= lb.hi; b++) { sL += PL[b]; sR += PR[b]; }
          lb.peakE = Math.max(lb.peakE, lv.wl * sL + lv.wr * sR);
        }
      }

      if (!lv.hist.length || t - lv.hist[lv.hist.length - 1][0] >= 10) {
        lv.hist.push([t, db(e)]);
        if (lv.hist.length > 120) lv.hist.shift();
      }

      // Smooth pitch tracking (±1 semitone per frame), never jumping onto another live sound's bins
      if (lv.f0 && e >= lv.peak * 0.25) {
        let num = 0;
        let den = 0;
        for (let h = 1; h <= Math.min(3, lv.harmonics); h++) {
          const lo = Math.max(a.minBin, a.binOf(lv.f0 * h * 2 ** (-1 / 12)));
          const hi = Math.min(a.maxBin, a.binOf(lv.f0 * h * 2 ** (1 / 12)));
          let bb = -1, bv = 0;
          for (let b = lo; b <= hi; b++) {
            const taken = live.some(
              (other) => other !== lv && (mono || Math.abs(other.ev.stereo.pan - lv.ev.stereo.pan) < SHARE_PLACE) && other.bins.has(b),
            );
            if (taken) continue;
            const v = PL[b] + PR[b];
            if (v > bv) { bv = v; bb = b; }
          }
          if (bb > 0) { num += (a.hzOf(bb) / h) * bv; den += bv; }
        }
        const nf = den > 0 ? num / den : lv.f0;
        if (den > 0 && cents(nf, lv.f0) > 35 && cents(nf, lv.f0) < 100) {
          const shift = nf / lv.f0;
          lv.lobes = lv.lobes.map((lb) => {
            const nhz = lb.hz * shift;
            const nb = a.binOf(nhz);
            return { hz: nhz, lo: Math.max(a.minBin, nb - hb), hi: Math.min(a.maxBin, nb + hb), peakE: lb.peakE };
          });
          lv.bins = new Set();
          for (const lb of lv.lobes) for (let b = lb.lo; b <= lb.hi; b++) lv.bins.add(b);
          lv.f0 = nf;
          (lv.ev.pitchTrack ??= []).push([+t.toFixed(1), +nf.toFixed(2)]);
        }
      }

      // Active re-articulation (same pitch at same stereo place struck again after decaying)
      if (t > lv.ev.startMs + Math.max(PEAK_MS, 75) && e > Math.max(gate * 0.5, localFrameE * localMaskLin)) {
        if (e < lv.minAfterPeak) {
          lv.minAfterPeak = e;
          lv.minAfterPeakMs = t;
        } else if (
          lv.minAfterPeak <= lv.peak * 10 ** (-1.5 / 10) &&
          e >= lv.minAfterPeak * 10 ** (1.7 / 10) &&
          t - lv.minAfterPeakMs <= 70 &&
          lv.lobes.length > 0
        ) {
          let riseL = 0, riseR = 0;
          const QLprev = ringL[(f - Math.min(f, lag)) % ringLen];
          const QRprev = ringR[(f - Math.min(f, lag)) % ringLen];
          for (const lb of lv.lobes) {
            for (let b = lb.lo; b <= lb.hi; b++) {
              riseL += Math.max(0, PL[b] - QLprev[b]);
              riseR += Math.max(0, PR[b] - QRprev[b]);
            }
          }
          const risePan = mono ? 0 : xOf(riseL, riseR);
          if (mono || (riseL + riseR > 0 && Math.abs(risePan - lv.ev.stereo.pan) < JOIN_PLACE)) {
            const peaksForStart = lv.lobes.map((lb) => ({ hz: lb.hz, e: Math.max(lb.peakE, 1e-12) }));
            const timing = refineStartMs(
              L,
              R,
              rate,
              t,
              peaksForStart,
              lv.wl,
              lv.wr,
              lv.f0 === null,
              shortAn,
              shortHann,
              shortSumW,
              shortBufL,
              shortBufR,
              t - WIN_MS * 0.5,
              t + WIN_MS,
            );
            restrike(lv, f, e, timing, QLprev, QRprev, PL, PR, peaksForStart, 'restrike');
            continue;
          }
        }
      }

      // Re-strike during a rise of the sound's own interference envelope (detuned unison, beating
      // sub-bass): the level is already climbing, so the dip-then-rise test above cannot see it.
      // Follow the sound's strongest partials with a pitch-adaptive fine window (envelope.ts) and
      // accept only a step-like rise on an envelope that was flat or decaying before it.
      if (
        lv.f0 !== null &&
        lv.lobes.length > 0 &&
        t > lv.ev.startMs + Math.max(PEAK_MS, 75) &&
        e > Math.max(gate * 0.5, localFrameE * localMaskLin) &&
        t + WIN_MS > lv.stepCheckedTo + STEP_RECHECK_MS &&
        lv.env.length > lag
      ) {
        const back = lv.env[lv.env.length - 1 - lag][1];
        if (e >= back * STEP_TRIGGER_LIN) {
          const QLprev = ringL[(f - Math.min(f, lag)) % ringLen];
          const QRprev = ringR[(f - Math.min(f, lag)) % ringLen];
          let riseL = 0, riseR = 0;
          for (const lb of lv.lobes) {
            for (let b = lb.lo; b <= lb.hi; b++) {
              riseL += Math.max(0, PL[b] - QLprev[b]);
              riseR += Math.max(0, PR[b] - QRprev[b]);
            }
          }
          const risePan = mono ? 0 : xOf(riseL, riseR);
          if (mono || (riseL + riseR > 0 && Math.abs(risePan - lv.ev.stereo.pan) < JOIN_PLACE)) {
            const lo = Math.max(lv.stepCheckedTo, t - 10);
            const hi = t + WIN_MS;
            lv.stepCheckedTo = hi;
            const st = findStep(lv, lo, hi);
            if (st) {
              applyStep(lv, f, e, st, QLprev, QRprev, PL, PR).stepCheckedTo = hi;
              continue;
            }
          }
        }
      }

      if (t < lv.ev.startMs + END_FROM_MS) continue;
      lv.recent.push(e);
      if (lv.recent.length > 3) lv.recent.shift();
      const med =
        lv.recent.length === 3
          ? Math.max(Math.min(lv.recent[0], lv.recent[1]), Math.min(Math.max(lv.recent[0], lv.recent[1]), lv.recent[2]))
          : lv.recent[lv.recent.length - 1];
      const stopFloor = Math.max(lv.peak * dropLin, 2 * lv.pre);
      if (med < stopFloor) {
        const fr =
          Number.isFinite(lv.prevE) && db(lv.prevE) > db(stopFloor)
            ? (db(lv.prevE) - db(stopFloor)) / Math.max(1e-6, db(lv.prevE) - db(med))
            : 1;
        const cross = Number.isFinite(lv.prevT) ? lv.prevT + fr * (t - lv.prevT) : t;
        // Frame starting at `cross` drops to `dropLin` when the sound ended at `cross + u * WIN_MS`
        // (calibrated against both crisp stops and 20 ms linear releases).
        const endMs = cross + u * WIN_MS + HOP_MS * 0.5;
        const reason = classifyAcousticEnd(lv.hist, db(lv.peak), drop);
        finish(lv, endMs, reason);
        if (lv.f0 !== null) dormant.push({ lv, endT: t, stopFloor, riseT: null, maxE: 0 });
        continue;
      }
      lv.prevE = med;
      lv.prevT = t;
    }

    if (f < lag) continue;

    // ---- 2. Detect new spectral energy in this frame (per-channel stereo + total)
    const pre = frames.slot(f - lag);
    const QL = pre.PL;
    const QR = pre.PR;
    const hasLag2 = f >= lag2;
    const pre2 = hasLag2 ? frames.slot(f - lag2) : pre;
    const Q2L = pre2.PL;
    const Q2R = pre2.PR;

    const dynFloor = Math.max(gate * 0.5, localFrameE * localMaskLin);
    const rawPeaks = detectNewEnergyPeaks({
      a, mono, cur, pre, pre2, hasLag2, floorT: floorLobe, floorL: floorLobeL, floorR: floorLobeR,
      eps, gainLin, swellGainLin, floorLin, dynFloor, binSpread, nearSpread,
      heldByLive: (b) => live.some((lv) => lv.bins.has(b)),
    });

    if (!rawPeaks.length) continue;

    // Suppress Hann sidelobe leakage peaks within ±SIDELOBE_HZ of a peak >= SIDELOBE_DB louder
    const sidelobeLin = 10 ** (SIDELOBE_DB / 10);
    const peaks = rawPeaks.filter(
      (p) => !rawPeaks.some((q) => q !== p && Math.abs(q.hz - p.hz) <= SIDELOBE_HZ && q.e >= p.e * sidelobeLin),
    );
    const peakSum = peaks.reduce((s, p) => s + p.e, 0);
    if (!peaks.length || peakSum < gate) continue;

    // ---- 3. Group peaks into components and join with recently started sounds
    const preciseAt = (f * hop * 1000) / rate;
    const preciseMemo = new Map<number, number>();
    const preciseHz = (hz: number): number => {
      let v = preciseMemo.get(hz);
      if (v === undefined) {
        if (!mid) {
          mid = new Float32Array(L.length);
          for (let i = 0; i < L.length; i++) mid[i] = L[i] + R[i];
        }
        v = preciseFrequency(mid, rate, hz, preciseAt, PRECISE_WIN_MS);
        preciseMemo.set(hz, v);
      }
      return v;
    };
    for (const c of groupComponents(peaks, a, preciseHz)) {
      const cid = `c${f}-${candidates.length}`;
      const detName = c.detector === 'swell' ? 'swell' : c.noisy ? 'new-energy:unpitched' : 'new-energy:harmonic';
      if (c.e < dynFloor) {
        addCand({
          id: cid,
          detector: detName,
          timeMs: +t.toFixed(1),
          hzLo: +c.lo.toFixed(1),
          hzHi: +c.hi.toFixed(1),
          strengthDb: +(db(c.e) - db(gate)).toFixed(1),
          pan: mono ? 0 : +c.x.toFixed(3),
          disposition: 'dropped',
          reason: c.e < gate * 0.5 ? 'below energy gate' : 'masked by louder local energy',
        });
        continue;
      }

      const candRec: Candidate = {
        id: cid,
        detector: detName,
        timeMs: +t.toFixed(1),
        hzLo: +c.lo.toFixed(1),
        hzHi: +c.hi.toFixed(1),
        strengthDb: +(db(c.e) - db(gate)).toFixed(1),
        pan: mono ? 0 : +c.x.toFixed(3),
        disposition: 'accepted',
      };
      addCand(candRec);

      // Sliding window check: still seeing the same sound as the 46.4 ms window slides over its attack
      // (extended to 95 ms when the live sound is still rising on a slow/soft attack)
      const inSlideWindow = (lv: Live) =>
        t - lv.detectFrameMs <= WIN_MS + 15 ||
        (t - lv.ev.startMs <= 95 && lv.peakMs >= t - 25);

      const same = live.find((lv) => {
        if (!inSlideWindow(lv)) return false;
        const dx = mono ? 0 : Math.abs(lv.ev.stereo.pan - c.x);
        const sharedBins = c.bins.filter((b) => lv.bins.has(b)).length;
        const sameF0 = lv.f0 !== null && c.f0 !== null && samePitch(lv.f0, c.f0, 75);
        const harmF0 = lv.f0 !== null && c.f0 !== null && isHarmonicMultiple(lv.f0, c.f0);
        // Same pitch within stereo-widening tolerance (0.55), OR harmonic overtone/fundamental
        // emerging at the same stereo place, OR same pan & >=35% bin overlap.
        return (
          (sameF0 && dx < SAME_PITCH_PAN_MERGE) ||
          (harmF0 && dx < JOIN_PLACE) ||
          (dx < JOIN_PLACE && sharedBins >= 0.35 * c.bins.length)
        );
      });

      if (same) {
        candRec.disposition = 'merged';
        candRec.mergedInto = same.ev.id;
        const pct = Math.round((100 * c.bins.filter((b) => same.bins.has(b)).length) / Math.max(1, c.bins.length));
        candRec.reason = `same source within sliding window (${pct}% shared bins)`;
        same.ev.candidates.push(cid);
        if (same.ev.joinedBecause.length < 4) {
          same.ev.joinedBecause.push(`${cid}: same place & pitch/bins (${pct}% shared) within sliding window`);
        }
        // Upgrade level & stereo whenever a later sliding-window frame captures more of the attack body
        const prevF0 = same.f0;
        let adoptedLowerF0 = false;
        if (c.e > same.first * 1.02) {
          same.first = c.e;
          same.peak = Math.max(same.peak, c.e);
          same.peakMs = Math.max(same.peakMs, t);
          same.ev.timbre.levelDb = +(db(c.e) - db(maxE)).toFixed(1);
          if (!mono && c.conf >= same.ev.stereo.confidence - 0.15) {
            same.wl = c.l;
            same.wr = c.r;
            same.ev.stereo = {
              left: +c.l.toFixed(3),
              right: +c.r.toFixed(3),
              pan: +c.x.toFixed(3),
              confidence: +c.conf.toFixed(2),
              method: 'components',
              centerKind: classifyCenterKind(+c.x.toFixed(3), +c.conf.toFixed(2), false),
            };
          }
          if (c.f0 && (!same.f0 || c.clarity > same.ev.pitchClarity || (isHarmonicMultiple(same.f0, c.f0) && c.f0 < same.f0))) {
            adoptedLowerF0 = prevF0 !== null && isHarmonicMultiple(prevF0, c.f0) && c.f0 < prevF0 * 0.75;
            same.f0 = c.f0;
            same.ev.pitchHz = +c.f0.toFixed(2);
            same.ev.pitchClarity = +c.clarity.toFixed(2);
          }
        } else if (c.f0 && same.f0 && isHarmonicMultiple(same.f0, c.f0) && c.f0 < same.f0 && c.e >= same.first * 0.25) {
          // Fundamental emerged shortly after an upper overtone: adopt the true fundamental
          adoptedLowerF0 = c.f0 < same.f0 * 0.75;
          same.f0 = c.f0;
          same.ev.pitchHz = +c.f0.toFixed(2);
        }
        if (adoptedLowerF0) absorbMergedLobes(same, c.lobesHz, c.noisy, PL, PR);
        for (const b of c.bins) same.bins.add(b);
        continue;
      }

      // Faint attack splatter within the same sliding window near a stronger fresh start
      const faintHost = live.find(
        (lv) =>
          t - lv.detectFrameMs <= WIN_MS + 5 &&
          (mono || Math.abs(lv.ev.stereo.pan - c.x) < SHARE_PLACE) &&
          c.e < FAINT * lv.first,
      );
      if (faintHost) {
        candRec.disposition = 'merged';
        candRec.mergedInto = faintHost.ev.id;
        candRec.reason = 'faint attack splatter (>=13 dB under nearby fresh start)';
        faintHost.ev.candidates.push(cid);
        if (faintHost.ev.joinedBecause.length < 4) {
          faintHost.ev.joinedBecause.push(`${cid}: >=13 dB under fresh start at nearby pan (attack splatter)`);
        }
        continue;
      }

      // Create new SoundEvent & Live tracker
      const refL = c.detector === 'swell' ? Q2L : QL;
      const refR = c.detector === 'swell' ? Q2R : QR;
      const lv = startLiveEvent(f, c, cid, refL, refR, PL, PR);

      // Secondary check on refined startMs: merge if refined start lands within 18 ms of an existing live sound
      // at the same pitch (within stereo-widening tolerance), harmonic multiple at same pan, or same pan & overlapping bins
      const refinedDup = live.find((old) => {
        if (Math.abs(old.ev.startMs - lv.ev.startMs) > 18) return false;
        const dx = mono ? 0 : Math.abs(old.ev.stereo.pan - lv.ev.stereo.pan);
        const sameF0 = old.f0 !== null && lv.f0 !== null && samePitch(old.f0, lv.f0, 75);
        const harmF0 = old.f0 !== null && lv.f0 !== null && isHarmonicMultiple(old.f0, lv.f0);
        return (
          (sameF0 && dx < SAME_PITCH_PAN_MERGE) ||
          (harmF0 && dx < JOIN_PLACE) ||
          (dx < JOIN_PLACE && c.bins.filter((b) => old.bins.has(b)).length >= 0.25 * c.bins.length)
        );
      });
      if (refinedDup) {
        candRec.disposition = 'merged';
        candRec.mergedInto = refinedDup.ev.id;
        candRec.reason = `refined onset within ${Math.abs(refinedDup.ev.startMs - lv.ev.startMs).toFixed(1)} ms of existing sound`;
        refinedDup.ev.candidates.push(cid);
        if (refinedDup.ev.joinedBecause.length < 4) {
          refinedDup.ev.joinedBecause.push(`${cid}: refined start within 18 ms at same pan/pitch`);
        }
        if (lv.first > refinedDup.first * 1.1) {
          refinedDup.first = lv.first;
          refinedDup.peak = Math.max(refinedDup.peak, lv.peak);
          refinedDup.ev.timbre.levelDb = lv.ev.timbre.levelDb;
          refinedDup.ev.stereo = lv.ev.stereo;
          refinedDup.wl = lv.wl;
          refinedDup.wr = lv.wr;
        }
        let adoptedLowerF0 = false;
        if (lv.f0 && refinedDup.f0 && isHarmonicMultiple(refinedDup.f0, lv.f0) && lv.f0 < refinedDup.f0 && lv.first >= refinedDup.first * 0.25) {
          adoptedLowerF0 = lv.f0 < refinedDup.f0 * 0.75;
          refinedDup.f0 = lv.f0;
          refinedDup.ev.pitchHz = +lv.f0.toFixed(2);
        }
        if (adoptedLowerF0) absorbMergedLobes(refinedDup, c.lobesHz, c.noisy, PL, PR);
        for (const b of lv.bins) refinedDup.bins.add(b);
        continue;
      }

      candRec.mergedInto = lv.ev.id;

      // Update currently sounding live events impacted by this new sound
      for (const old of [...live]) {
        const dx = mono ? 0 : Math.abs(old.ev.stereo.pan - lv.ev.stereo.pan);
        const inOld = c.bins.filter((b) => old.bins.has(b)).length >= 0.5 * c.bins.length;
        const restrikePitch = old.f0 && c.f0 ? samePitch(old.f0, c.f0, RESTRIKE_CENTS) : !old.f0 && !c.f0;
        // Require genuinely later re-strike (past the initial sliding window of `old`)
        if (dx < JOIN_PLACE && restrikePitch && inOld && lv.ev.startMs > old.ev.startMs + WIN_MS) {
          finish(old, Math.max(old.ev.startMs, lv.ev.startMs - 1), 'restruck', lv.ev.id);
          continue;
        }
        // Distinct stereo places are separated by 2x2 stereo power demixing — do NOT strip bins!
        if (!mono && dx >= SHARE_PLACE) continue;

        const sharedBins = c.bins.filter((b) => old.bins.has(b));
        if (!sharedBins.length) continue;
        const sharedSet = new Set(sharedBins);
        let allPeak = 0;
        let leftPeak = 0;
        const remainingLobes: TrackedLobe[] = [];
        for (const lb of old.lobes) {
          allPeak += lb.peakE;
          let overlapCnt = 0;
          const totalCnt = lb.hi - lb.lo + 1;
          for (let b = lb.lo; b <= lb.hi; b++) if (sharedSet.has(b)) overlapCnt++;
          if (overlapCnt < totalCnt * 0.5) {
            remainingLobes.push(lb);
            leftPeak += lb.peakE;
          }
        }
        if (!remainingLobes.length || (allPeak > 0 && leftPeak < TAKEN_SHARE * allPeak)) {
          finish(old, Math.max(old.ev.startMs, lv.ev.startMs - 1), 'taken-over', lv.ev.id);
        } else {
          old.lobes = remainingLobes;
          old.bins = new Set();
          for (const lb of remainingLobes) for (let b = lb.lo; b <= lb.hi; b++) old.bins.add(b);
          if (allPeak > 0) old.peak *= leftPeak / allPeak;
          old.recent = [];
        }
      }

      if (live.length >= MAX_LIVE) {
        live.sort((p, q) => p.peak - q.peak);
        finish(live[0], t, 'taken-over', lv.ev.id);
      }
      live.push(lv);
    }
  }

  const audioEndMs = (L.length / rate) * 1000 - src.info.decodeDelayMs + src.info.offsetMs;
  for (const lv of [...live]) finish(lv, audioEndMs, 'audio-end');

  done.sort((p, q) => p.startMs - q.startMs || (p.pitchHz ?? 0) - (q.pitchHz ?? 0));

  bridgeBeatNulls(done, trackOf, { L, R, rate, mono, a, decodeDelayMs: src.info.decodeDelayMs, offsetMs: src.info.offsetMs }, candById, strikeVerified);
  absorbHarmonicSwells(done, { L, R, rate, mono, decodeDelayMs: src.info.decodeDelayMs, offsetMs: src.info.offsetMs }, candById, strikeVerified);
  absorbAttackPartials(done, mono, candById);

  for (const ev of done) {
    const durS = (ev.endMs - ev.startMs) / 1000;
    ev.timbre.decayDbPerS =
      (ev.endReason === 'decay' || ev.endReason === 'release' || ev.endReason === 'reverb-tail') && durS > 0.005
        ? +(-drop / durS).toFixed(1)
        : 0;
  }


  // Final pass: absorb faint attack splatter (>=13 dB softer within 18 ms and nearby pan) — O(N) window scan
  const kept: SoundEvent[] = [];
  for (let i = 0; i < done.length; i++) {
    const e = done[i];
    let host: SoundEvent | undefined;
    for (let j = i - 1; j >= 0 && e.startMs - done[j].startMs <= 18; j--) {
      const h = done[j];
      if ((mono || Math.abs(h.stereo.pan - e.stereo.pan) < SHARE_PLACE) && h.timbre.levelDb - e.timbre.levelDb >= FAINT_DB) {
        host = h;
        break;
      }
    }
    if (!host) {
      for (let j = i + 1; j < done.length && done[j].startMs - e.startMs <= 18; j++) {
        const h = done[j];
        if ((mono || Math.abs(h.stereo.pan - e.stereo.pan) < SHARE_PLACE) && h.timbre.levelDb - e.timbre.levelDb >= FAINT_DB) {
          host = h;
          break;
        }
      }
    }
    if (!host) {
      kept.push(e);
    } else {
      host.candidates.push(...e.candidates);
      if (host.joinedBecause.length < 4) {
        host.joinedBecause.push(
          `${e.candidates[0]}: ${(host.timbre.levelDb - e.timbre.levelDb).toFixed(0)} dB under it, ${Math.abs(host.startMs - e.startMs).toFixed(0)} ms from start (attack splatter)`,
        );
      }
      for (const cid of e.candidates) {
        const cr = candById.get(cid);
        if (cr) {
          cr.disposition = 'merged';
          cr.mergedInto = host.id;
          cr.reason = 'faint attack splatter';
        }
      }
    }
  }

  // Local relative dynamics (dB vs 4 s median) while preserving global levelDb contrast
  for (let i = 0; i < kept.length; i++) {
    const near: number[] = [];
    for (let j = Math.max(0, i - 25); j < Math.min(kept.length, i + 26); j++) {
      if (Math.abs(kept[j].startMs - kept[i].startMs) <= 2000) near.push(kept[j].timbre.levelDb);
    }
    near.sort((a, b) => a - b);
    const med = near.length ? near[near.length >> 1] : kept[i].timbre.levelDb;
    kept[i].timbre.relativeDynamicsDb = +(kept[i].timbre.levelDb - med).toFixed(1);
  }

  return { events: kept, candidates, guardStoppedBy: guard.state().stoppedBy };
}
