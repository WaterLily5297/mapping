/**
 * Meter and downbeats for a section with known beats (a red line and its span).
 *
 * Each beat gets an accent: how strongly the low band (kick, bass) and the whole spectrum hit on it,
 * and how much the sound changes there (a new chord or bar usually starts on a downbeat). For a meter
 * m (3 or 4) the beats are grouped by their position in the bar; the meter whose strongest position
 * stands out most from the others wins, and that position is the downbeat. 4/4 is preferred unless
 * 3/4 is clearly better (ranked charts: 910 of 927 songs use 4/4, 65 use 3/4 somewhere).
 *
 * Used as a proposal only: the editor shows the detected meter and first downbeat next to the
 * chart's and changes nothing unless the mapper asks (see src/tools/timingedit.ts).
 */
import type { Analysis } from './analysis';
import { ONSET_LATENCY } from './analysis';

export interface MeterEstimate {
  meter: 3 | 4;
  /** the first downbeat at or after the section start (ms) */
  downbeat: number;
  /** how clearly the chosen meter beats the other (0 = a toss-up, 1 = very clear) */
  confidence: number;
  /** how clearly the downbeat stands out among the bar's positions (0..1) */
  downbeatConfidence: number;
  /** score of each meter (bar-position contrast) */
  scores: { 3: number; 4: number };
  beats: number;
}

/** weights of the accent features: low band, full flux, sound change (tuned, meter-bench.ts) */
export let ACCENT_WEIGHTS = { low: 1, flux: 0.5, change: 1 };
/** 3/4 must score this much better than 4/4 to be chosen */
export let THREE_RATIO = 1.5;
export function _setMeterParams(w: Partial<typeof ACCENT_WEIGHTS>, ratio?: number) {
  ACCENT_WEIGHTS = { ...ACCENT_WEIGHTS, ...w };
  if (ratio !== undefined) THREE_RATIO = ratio;
}

export const z = (x: number[]) => {
  const n = x.length || 1, m = x.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / n) || 1;
  return x.map((v) => (v - m) / sd);
};

/** per-beat accent features for the beats anchor + k*beatMs within [t0, t1) */
export function beatAccents(a: Analysis, anchor: number, beatMs: number, t0: number, t1: number): { times: number[]; low: number[]; flux: number[]; change: number[] } {
  const lat = ONSET_LATENCY(a) * 1000, fd = a.frameDur * 1000, N = a.flux.length;
  const frame = (t: number) => Math.round((t - lat) / fd);
  const peak = (x: Float32Array, f: number) => { let m = 0; for (let j = f - 1; j <= f + 1; j++) if (j >= 0 && j < N && x[j] > m) m = x[j]; return m; };
  /** mean of the 3 bands' energy proxy (rms split by band flux share) and centroid over [ta, tb) */
  const profile = (ta: number, tb: number) => {
    const fa = Math.max(0, Math.round(ta / fd)), fb = Math.min(N, Math.round(tb / fd));
    let c = 0, r = 0, n = 0;
    for (let f = fa; f < fb; f++) { c += a.centroid[f]; r += a.rms[f]; n++; }
    return n ? [c / n, r / n] : [0, 0];
  };
  const times: number[] = [], low: number[] = [], flux: number[] = [], change: number[] = [];
  const k0 = Math.ceil((t0 - anchor) / beatMs - 1e-6);
  for (let k = k0; ; k++) {
    const t = anchor + k * beatMs;
    if (t >= t1) break;
    const f = frame(t);
    times.push(t);
    low.push(peak(a.bands[0], f));
    flux.push(peak(a.flux, f));
    const before = profile(t - beatMs, t), after = profile(t, t + beatMs);
    change.push(Math.abs(after[0] - before[0]) * 4 + Math.abs(after[1] - before[1]));
  }
  return { times, low, flux, change };
}

/** contrast of the strongest bar position against the others, and that position */
export function barContrast(acc: number[], m: number): { score: number; pos: number; second: number } {
  const sum = new Array(m).fill(0), cnt = new Array(m).fill(0);
  acc.forEach((v, i) => { sum[i % m] += v; cnt[i % m]++; });
  const mean = sum.map((s, i) => (cnt[i] ? s / cnt[i] : 0));
  let pos = 0;
  for (let p = 1; p < m; p++) if (mean[p] > mean[pos]) pos = p;
  const others = mean.filter((_, p) => p !== pos);
  const rest = others.reduce((s, v) => s + v, 0) / others.length;
  const second = Math.max(...others);
  return { score: mean[pos] - rest, pos, second: mean[pos] - second };
}

/** meter and first downbeat of the section [t0, t1) with beats at anchor + k*beatMs; null if too short */
export function estimateMeter(a: Analysis, anchor: number, beatMs: number, t0: number, t1: number): MeterEstimate | null {
  const f = beatAccents(a, anchor, beatMs, t0, t1);
  const n = f.times.length;
  if (n < 24) return null; // fewer than 6 bars of 4: not enough to tell
  const zl = z(f.low), zf = z(f.flux), zc = z(f.change);
  const w = ACCENT_WEIGHTS;
  const acc = zl.map((_, i) => w.low * zl[i] + w.flux * zf[i] + w.change * zc[i]);
  const c3 = barContrast(acc, 3), c4 = barContrast(acc, 4);
  const three = c3.score > Math.max(0, c4.score) * THREE_RATIO && c3.score > 0;
  const best = three ? c3 : c4, m = three ? 3 : 4;
  const other = three ? c4.score : c3.score;
  const scale = Math.abs(best.score) + Math.abs(other) || 1;
  return {
    meter: m,
    downbeat: Math.round(f.times[best.pos]),
    confidence: Math.max(0, Math.min(1, (best.score - other) / scale)),
    downbeatConfidence: Math.max(0, Math.min(1, best.second / (Math.abs(best.score) || 1))),
    scores: { 3: c3.score, 4: c4.score },
    beats: n,
  };
}

/** a red line with the meter and first downbeat the audio suggests for its section, when it can tell */
export interface LineWithMeter { time: number; beatLength: number; detectedMeter?: 3 | 4; downbeat?: number; meterConfidence?: number }
export function annotateMeters(a: Analysis, lines: { time: number; beatLength: number }[]): LineWithMeter[] {
  const ls = [...lines].sort((x, y) => x.time - y.time);
  return ls.map((l, i) => {
    const t0 = Math.max(0, l.time), t1 = Math.min(a.durationMs, ls[i + 1]?.time ?? a.durationMs);
    const m = estimateMeter(a, l.time, l.beatLength, t0, t1);
    return m ? { ...l, detectedMeter: m.meter, downbeat: m.downbeat, meterConfidence: m.confidence } : { ...l };
  });
}

/** a part of the song whose bars sound like another meter than the chart's red line says */
export interface MeterChange { t0: number; t1: number; meter: 3 | 4; chartMeter: number; downbeat: number; confidence: number }
/** meter scan windows: 32 beats, 16 apart; a change needs two windows in a row this confident */
export let SCAN_BEATS = 32, SCAN_CONF = 0.4;
export function _setMeterScan(beats: number, conf: number) { SCAN_BEATS = beats; SCAN_CONF = conf; }

/** windows (32 beats, 16 apart) of each red line's section whose meter differs from the line's, merged */
export function meterScan(a: Analysis, lines: { time: number; beatLength: number; meter: number }[]): MeterChange[] {
  const ls = [...lines].filter((l) => l.beatLength > 0).sort((x, y) => x.time - y.time);
  const out: MeterChange[] = [];
  ls.forEach((l, i) => {
    const end = Math.min(a.durationMs, ls[i + 1]?.time ?? a.durationMs);
    const win = SCAN_BEATS * l.beatLength, hop = win / 2;
    const flagged: { t0: number; t1: number; m: MeterEstimate }[] = [];
    for (let t0 = Math.max(0, l.time); t0 + win * 0.75 <= end; t0 += hop) {
      const m = estimateMeter(a, l.time, l.beatLength, t0, Math.min(end, t0 + win));
      if (m && m.meter !== l.meter && (l.meter === 3 || l.meter === 4) && m.confidence >= SCAN_CONF) flagged.push({ t0, t1: Math.min(end, t0 + win), m });
      else flagged.push({ t0, t1: t0, m: null as unknown as MeterEstimate });
    }
    // two flagged windows in a row (they overlap by half) make a change; neighbours merge
    for (let j = 0; j + 1 < flagged.length; j++) {
      const x = flagged[j], y = flagged[j + 1];
      if (!x.m || !y.m || x.m.meter !== y.m.meter) continue;
      const last = out[out.length - 1];
      if (last && last.meter === x.m.meter && x.t0 <= last.t1) { last.t1 = Math.max(last.t1, y.t1); last.confidence = Math.max(last.confidence, y.m.confidence); }
      else out.push({ t0: x.t0, t1: y.t1, meter: x.m.meter, chartMeter: l.meter, downbeat: x.m.downbeat, confidence: Math.min(x.m.confidence, y.m.confidence) });
    }
  });
  return out;
}
