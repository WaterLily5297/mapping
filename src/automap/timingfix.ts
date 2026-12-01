/**
 * A local fix for a part of the song where the grid does not fit (flagged by timingcheck.ts): the
 * tempo and beat of that part, measured on its own, as a new red line where it fits the audio best,
 * and a red line back to the previous grid after it if the music returns to it. The result is a
 * proposal (the chart's red lines plus the new ones) for the editor's review table; nothing is
 * applied here. Works on clips of any length (the whole-song detector keeps clips under 60 s on one BPM).
 */
import type { Analysis } from './analysis';
import { estimateTempo, phaseOffset } from './analysis';
import { sliceAnalysis, timingFit } from './tempomap';

export interface Line { time: number; beatLength: number }
export interface LocalFix {
  /** the chart's lines plus the new ones, in time order */
  lines: Line[];
  added: Line[];
  /** grid fit (timingFit) of the chart's lines and of the fix */
  before: number;
  after: number;
}

/** a fix must fit the song at least this much better (relative) to be offered */
export const MIN_GAIN = 0.02;

const fold = (bpm: number, ref: number) => { let b = bpm; while (b > ref * 1.42) b /= 2; while (b < ref / 1.42) b *= 2; return b; };
const lineAt = (ls: Line[], t: number) => { let r = ls[0]; for (const l of ls) { if (l.time <= t + 0.5) r = l; else break; } return r; };

/** the beats of `grid` within [t0, t1] */
function beats(grid: Line, t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let k = Math.ceil((t0 - grid.time) / grid.beatLength); grid.time + k * grid.beatLength <= t1; k++) out.push(Math.round(grid.time + k * grid.beatLength));
  return out;
}

export function proposeLocalFix(a: Analysis, chart: Line[], t0: number, t1: number): LocalFix | null {
  const reds = [...chart].filter((l) => l.beatLength > 0).sort((x, y) => x.time - y.time);
  if (!reds.length) return null;
  const dur = a.durationMs;
  const s0 = Math.max(0, t0), s1 = Math.min(dur, Math.max(t1, t0 + 6000));
  if (s1 - s0 < 4000) return null;
  const sub = sliceAnalysis(a, s0, s1);
  const prev = lineAt(reds, s0);
  const bpm = fold(estimateTempo(sub).bpm, 60000 / prev.beatLength);
  const local: Line = { time: s0 + phaseOffset(sub, bpm, 'model').offsetMs, beatLength: 60000 / bpm };
  const before = timingFit(a, reds, dur);
  const minGap = (t: number) => reds.every((r) => Math.abs(r.time - t) >= prev.beatLength * 2);
  const withLines = (extra: Line[]) => [...reds, ...extra].sort((x, y) => x.time - y.time);

  // the new red line: a beat of the local grid near the start of the part, where the song fits best
  let best: { line: Line; fit: number } | null = null;
  for (const t of beats(local, s0 - 4000, s0 + 4000)) {
    if (t <= 0 || !minGap(t)) continue;
    const line = { time: t, beatLength: local.beatLength };
    const fit = timingFit(a, withLines([line]), dur);
    if (!best || fit > best.fit) best = { line, fit };
  }
  if (!best) return null;
  const added: Line[] = [best.line];
  let after = best.fit;
  // back to the previous grid after the part, if the music returns to it
  const next = reds.find((r) => r.time > best!.line.time);
  if (!next || next.time > s1 + 4000) {
    let back: { line: Line; fit: number } | null = null;
    for (const t of beats(prev, s1 - 4000, Math.min(dur, s1 + 4000))) {
      if (t <= best.line.time + best.line.beatLength * 4 || !minGap(t)) continue;
      const line = { time: t, beatLength: prev.beatLength };
      const fit = timingFit(a, withLines([best.line, line]), dur);
      if (fit > after * (1 + MIN_GAIN / 2) && (!back || fit > back.fit)) back = { line, fit };
    }
    if (back) { added.push(back.line); after = back.fit; }
  }
  if (after < before * (1 + MIN_GAIN)) return null;
  return { lines: withLines(added), added, before, after };
}
