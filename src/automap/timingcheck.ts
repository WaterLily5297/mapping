/**
 * How well a timing (the chart's red lines, or a detected proposal) fits the audio, window by window.
 *
 * In each 8 s window (4 s apart) the strong onsets are compared with the grid of the red line in
 * force there:
 * - on-grid share: onsets within 20 ms of a 1/4 or 1/3 tick (1/2, 1/6, 1/8 ... are on those too);
 * - offset: the median signed distance of the onsets near a beat or half beat (+ = the music is
 *   later than the grid). A steady offset in every window means the red lines are a little early or
 *   late; one that grows or shrinks means the tempo drifts;
 * - straight or triplet: whether the off-beat onsets sit on the 1/4 or the 1/3 grid.
 * Nothing here changes the chart: the editor lists the windows that need a look.
 */
import type { Analysis } from './analysis';
import { detectOnsets } from './analysis';

export interface Line { time: number; beatLength: number }
export type CheckFlag = 'early' | 'late' | 'loose' | 'triplet';
export interface CheckWindow {
  t0: number;
  t1: number;
  /** strong onsets in the window */
  onsets: number;
  /** share of them on the 1/4 or 1/3 grid (within 20 ms) */
  onGrid: number;
  /** median signed distance to the nearest beat or half beat (ms; + = audio later than the grid) */
  offsetMs: number;
  /** share of off-beat onsets on the 1/3 grid rather than the 1/4 grid */
  triplet: number;
  flags: CheckFlag[];
}
export interface TimingCheck {
  windows: CheckWindow[];
  /** share of all strong onsets on the grid */
  onGrid: number;
  /** median offset over the song (ms) */
  offsetMs: number;
}

export const WINDOW_MS = 8000, HOP_MS = 4000, TOL_MS = 20;
/** a steady offset beyond this (ms) is flagged */
export const OFFSET_FLAG_MS = 12;
/** a window with fewer of its strong onsets on the grid than this is flagged */
export const LOOSE_FLAG = 0.55;

const median = (x: number[]) => { if (!x.length) return 0; const s = [...x].sort((p, q) => p - q), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function lineAt(lines: Line[], t: number): Line {
  let r = lines[0];
  for (const l of lines) { if (l.time <= t + 0.5) r = l; else break; }
  return r;
}
/** signed distance from t to the nearest multiple of step on the grid of `l` */
const dist = (t: number, l: Line, step: number) => { const k = Math.round((t - l.time) / step); return t - (l.time + k * step); };

export function checkTiming(a: Analysis, redLines: Line[], opts: { sensitivity?: number } = {}): TimingCheck {
  const lines = [...redLines].filter((l) => l.beatLength > 0).sort((x, y) => x.time - y.time);
  if (!lines.length) return { windows: [], onGrid: 0, offsetMs: 0 };
  const all = detectOnsets(a, opts.sensitivity ?? 0.5);
  // strong onsets: the upper half by strength (quiet ghost onsets are often not on any grid)
  const cut = median(all.map((o) => o.strength));
  const strong = all.filter((o) => o.strength >= cut);
  const per = strong.map((o) => {
    const l = lineAt(lines, o.time), b = l.beatLength;
    const d4 = dist(o.time, l, b / 4), d3 = dist(o.time, l, b / 3), d2 = dist(o.time, l, b / 2);
    return { t: o.time, on: Math.min(Math.abs(d4), Math.abs(d3)) <= TOL_MS, d2, near2: Math.abs(d2) <= b / 8, offbeat: Math.abs(d2) > TOL_MS, tri: Math.abs(d3) < Math.abs(d4) };
  });
  const windows: CheckWindow[] = [];
  const dur = a.durationMs;
  for (let t0 = 0; t0 < dur - HOP_MS / 2; t0 += HOP_MS) {
    const t1 = Math.min(dur, t0 + WINDOW_MS);
    const w = per.filter((p) => p.t >= t0 && p.t < t1);
    if (w.length < 6) continue;
    const onGrid = w.filter((p) => p.on).length / w.length;
    const offsetMs = median(w.filter((p) => p.near2).map((p) => p.d2));
    const off = w.filter((p) => p.offbeat && p.on);
    const triplet = off.length >= 4 ? off.filter((p) => p.tri).length / off.length : 0;
    const flags: CheckFlag[] = [];
    if (offsetMs > OFFSET_FLAG_MS) flags.push('late');
    if (offsetMs < -OFFSET_FLAG_MS) flags.push('early');
    if (onGrid < LOOSE_FLAG && w.length >= 8) flags.push('loose');
    if (triplet > 0.6 && off.length >= 6) flags.push('triplet');
    windows.push({ t0, t1, onsets: w.length, onGrid, offsetMs, triplet, flags });
  }
  return {
    windows,
    onGrid: per.length ? per.filter((p) => p.on).length / per.length : 0,
    offsetMs: median(per.filter((p) => p.near2).map((p) => p.d2)),
  };
}

export interface FlaggedSpan {
  t0: number;
  t1: number;
  flags: CheckFlag[];
  /** lowest on-grid share of its windows */
  onGrid: number;
  /** range of the windows' offsets (ms) */
  offsetMin: number;
  offsetMax: number;
  /** what it most likely means, in words */
  verdict: string;
}
/** overlapping flagged windows merged into spans, each with a short verdict */
export function flaggedSpans(c: TimingCheck): FlaggedSpan[] {
  const out: FlaggedSpan[] = [];
  for (const w of c.windows) {
    if (!w.flags.length) continue;
    const last = out[out.length - 1];
    if (last && w.t0 <= last.t1) {
      last.t1 = w.t1;
      for (const f of w.flags) if (!last.flags.includes(f)) last.flags.push(f);
      last.onGrid = Math.min(last.onGrid, w.onGrid);
      last.offsetMin = Math.min(last.offsetMin, w.offsetMs); last.offsetMax = Math.max(last.offsetMax, w.offsetMs);
    } else out.push({ t0: w.t0, t1: w.t1, flags: [...w.flags], onGrid: w.onGrid, offsetMin: w.offsetMs, offsetMax: w.offsetMs, verdict: '' });
  }
  for (const s of out) s.verdict = verdictOf(s);
  return out;
}

function verdictOf(s: FlaggedSpan): string {
  const ms = (x: number) => `${x > 0 ? '+' : ''}${Math.round(x)} ms`;
  const moving = s.offsetMax - s.offsetMin > 2 * OFFSET_FLAG_MS;
  if (moving) return `the beat moves against the grid (${ms(s.offsetMin)} to ${ms(s.offsetMax)}): a different tempo or a tempo drift here`;
  if (s.flags.includes('loose') && !s.flags.includes('early') && !s.flags.includes('late')) return `only ${Math.round(s.onGrid * 100)}% of the strong hits are on the grid: free rhythm, swing or a tempo change`;
  const parts: string[] = [];
  if (s.flags.includes('late')) parts.push(`the music is ${Math.round(s.offsetMax)} ms later than the grid`);
  if (s.flags.includes('early')) parts.push(`the music is ${Math.round(-s.offsetMin)} ms earlier than the grid`);
  if (s.flags.includes('loose')) parts.push(`${Math.round(s.onGrid * 100)}% of hits on the grid`);
  if (s.flags.includes('triplet')) parts.push('off-beats are mostly triplets: snap 1/3 or 1/6 here');
  return parts.join('; ');
}
