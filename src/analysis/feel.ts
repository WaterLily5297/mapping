/**
 * How a chart (or part of it) feels under the hands: the numbers the Compose tab's Feel panel shows
 * for the selection or the part on screen. Nothing here judges; it measures, so the mapper can see
 * whether the physical load matches what the music asks for.
 *
 * Hands: the left hand plays the left half of the lanes and the right hand the right half; with an
 * odd key count the middle lane is counted on its own (either hand plays it).
 */
import { type Beatmap, getKeys } from '../core/beatmap';

export interface Feel {
  notes: number;
  rows: number;
  /** shortest time between two rows, and between two notes in one lane (ms); null when there are none */
  minRowGapMs: number | null;
  minLaneRepeatMs: number | null;
  /** share of rows with two notes or more */
  chordShare: number;
  /** share of notes per hand (and the middle lane on odd key counts) */
  hands: { left: number; right: number; middle: number };
  /** consecutive single notes: how often the next one is in each lane, from each lane (counts, K x K) */
  transitions: number[][];
  /** consecutive rows that repeat a lane (jacks), and holds */
  jacks: number;
  holds: number;
  /** load per second: notes per second, and how many holds are down, from lo in 1 s steps */
  load: { t: number; nps: number; held: number }[];
  maxNps: number;
}

export function feelOf(map: Beatmap, lo = -Infinity, hi = Infinity): Feel {
  const K = getKeys(map);
  const notes = map.notes.filter((n) => n.time >= lo && n.time <= hi).sort((a, b) => a.time - b.time || a.column - b.column);
  const rows: { t: number; cols: number[] }[] = [];
  for (const n of notes) {
    const r = rows[rows.length - 1];
    if (r && r.t === n.time) r.cols.push(n.column); else rows.push({ t: n.time, cols: [n.column] });
  }
  let minRow: number | null = null, minLane: number | null = null, jacks = 0;
  const lastInLane = new Array(K).fill(-Infinity);
  for (let i = 0; i < rows.length; i++) {
    if (i > 0) { const g = rows[i].t - rows[i - 1].t; minRow = minRow === null ? g : Math.min(minRow, g); }
    for (const c of rows[i].cols) {
      if (lastInLane[c] > -Infinity) { const g = rows[i].t - lastInLane[c]; minLane = minLane === null ? g : Math.min(minLane, g); }
      lastInLane[c] = rows[i].t;
    }
    if (i > 0 && rows[i].cols.some((c) => rows[i - 1].cols.includes(c))) jacks++;
  }
  const half = Math.floor(K / 2), odd = K % 2 === 1;
  let left = 0, right = 0, middle = 0;
  for (const n of notes) {
    if (odd && n.column === half) middle++;
    else if (n.column < half) left++;
    else right++;
  }
  const total = Math.max(1, notes.length);
  const transitions = Array.from({ length: K }, () => new Array(K).fill(0));
  for (let i = 1; i < rows.length; i++) if (rows[i].cols.length === 1 && rows[i - 1].cols.length === 1) transitions[rows[i - 1].cols[0]][rows[i].cols[0]]++;
  const from = Number.isFinite(lo) ? lo : (notes[0]?.time ?? 0);
  const to = Number.isFinite(hi) ? hi : (notes.length ? Math.max(...notes.map((n) => n.endTime ?? n.time)) : 0);
  const load: Feel['load'] = [];
  for (let t = from; t < to; t += 1000) {
    const nps = notes.filter((n) => n.time >= t && n.time < t + 1000).length;
    const held = notes.filter((n) => n.endTime !== undefined && n.time < t + 1000 && n.endTime > t).length;
    load.push({ t, nps, held });
  }
  return {
    notes: notes.length, rows: rows.length, minRowGapMs: minRow, minLaneRepeatMs: minLane,
    chordShare: rows.length ? rows.filter((r) => r.cols.length > 1).length / rows.length : 0,
    hands: { left: left / total, right: right / total, middle: middle / total },
    transitions, jacks, holds: notes.filter((n) => n.endTime !== undefined).length,
    load, maxNps: load.reduce((m, x) => Math.max(m, x.nps), 0),
  };
}
