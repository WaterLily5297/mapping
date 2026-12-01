/**
 * Carry a passage's notes over to a repeat of it (recurring phrases, src/automap/phrases.ts).
 *
 * Notes are mapped beat by beat through the chart's red lines, not by milliseconds, so a repeat at
 * another tempo (or after a tempo change) lands on its own grid; holds keep their length in beats.
 * The result is merged with the same local rules as a generated range (mergeRange): notes outside
 * the target and holds crossing its edges win, colliding notes are dropped or holds shortened, and
 * with keepExisting the notes already in the target stay (the copy only fills free spots).
 * Lane-count independent; mirror flips columns (keys - 1 - c).
 */
import { type Beatmap, type Note, cloneBeatmap } from '../core/beatmap';
import { chartRedLines, mergeRange, type RangeMergeResult } from './timingedit';

interface L { time: number; beatLength: number }
/** beats from the first red line to t (negative before it), counting across every red line */
export function beatAt(lines: L[], t: number): number {
  const ls = [...lines].sort((a, b) => a.time - b.time);
  if (!ls.length) return t / 500;
  let beats = 0;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i], next = ls[i + 1];
    if (!next || t < next.time || i === ls.length - 1) return beats + (t - l.time) / l.beatLength;
    beats += (next.time - l.time) / l.beatLength;
  }
  return beats;
}
/** the time of a beat position (inverse of beatAt) */
export function timeAtBeat(lines: L[], b: number): number {
  const ls = [...lines].sort((a, c) => a.time - c.time);
  if (!ls.length) return b * 500;
  let beats = 0;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i], next = ls[i + 1];
    const span = next ? (next.time - l.time) / l.beatLength : Infinity;
    if (b < beats + span || !next) return l.time + (b - beats) * l.beatLength;
    beats += span;
  }
  return ls[ls.length - 1].time;
}

export interface CarryOptions {
  mirror?: boolean;
  keepExisting?: boolean;
  divisor?: number;
  /** target sub-spans (ms, [t0, t1)) to leave alone: bars where the repeat sounds different */
  skip?: { t0: number; t1: number }[];
}
export interface CarryResult extends RangeMergeResult { copied: number }

/** copy the notes starting in `from` (ms, [t0, t1)) to the same beat positions from `to.t0` */
export function carryOver(map: Beatmap, from: { t0: number; t1: number }, to: { t0: number; t1: number }, opts: CarryOptions = {}): CarryResult {
  const reds = chartRedLines(map), keys = Number(map.difficulty.get('CircleSize') ?? 4);
  const b0 = beatAt(reds, from.t0), bt = beatAt(reds, to.t0);
  const move = (t: number) => Math.round(timeAtBeat(reds, bt + (beatAt(reds, t) - b0)));
  const skipped = (t: number) => (opts.skip ?? []).some((s) => t >= s.t0 - 1 && t < s.t1 - 1);
  const copied: Note[] = map.notes
    .filter((n) => n.time >= from.t0 - 1 && n.time < from.t1 - 1)
    .map((n) => ({ ...n, time: move(n.time), endTime: n.endTime === undefined ? undefined : move(n.endTime), column: opts.mirror ? keys - 1 - n.column : n.column }))
    // a skipped bar keeps what the target has: copied notes starting there are left out, and holds
    // that would run into it end before it
    .filter((n) => !skipped(n.time))
    .map((n) => {
      if (n.endTime === undefined) return n;
      const s = (opts.skip ?? []).find((x) => x.t0 > n.time && x.t0 < n.endTime!);
      return s ? { ...n, endTime: s.t0 - 1 > n.time ? s.t0 - 1 : undefined } : n;
    });
  const gen = cloneBeatmap(map);
  gen.notes = copied;
  // replace mode clears the target's own notes first, except in skipped bars (they keep what they
  // have) and except notes reaching outside the target (holds crossing its edges stay)
  const lo = to.t0 - 1, hi = to.t1 - 2;
  const base = cloneBeatmap(map);
  if (!opts.keepExisting) base.notes = map.notes.filter((n) => !(n.time >= lo && n.time <= hi && (n.endTime ?? n.time) <= hi && !skipped(n.time))).map((n) => ({ ...n }));
  // the target bar's end belongs to the next bar: merge up to just before it
  const r = mergeRange(base, gen, lo, hi, opts.divisor ?? 4, { keepExisting: true });
  return { ...r, removed: map.notes.length - base.notes.length, copied: copied.length };
}
