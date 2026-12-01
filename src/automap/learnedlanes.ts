/** Rearrange fixed chart notes using lane transitions learned from human Ranked rows. */
import type { Note } from '../core/beatmap';
import model from './lane-model.json';
import { laneFeatures, laneGap, laneScore } from './lanescore';

export interface LaneLink { before: Note; after: Note; direction: number; distance: number; kind: 'pitch' | 'brightness' }
export interface LaneRule { note: Note; lo: number; hi: number; anchor: number }
export const hasLaneModel = (keys: number): keys is 4 | 7 => keys === 4 || keys === 7;

function follows({ before, after, direction, distance }: LaneLink, moving?: Note, lane = -1) {
  const delta = (after === moving ? lane : after.column) - (before === moving ? lane : before.column);
  return Math.sign(delta) === direction && Math.abs(delta) >= distance;
}

export function arrangeLanes(rules: LaneRule[], links: LaneLink[], keys: 4 | 7, jackMs: number) {
  const weights = model[keys];
  const lanes: number[][] = Array.from({ length: keys }, () => []);
  const rows: { time: number; mask: number }[] = [], rowOf: number[] = [];
  const original = rules.map(({ note }) => note.column);
  const incident = new Map<Note, LaneLink[]>();
  for (const link of links) for (const note of [link.before, link.after]) {
    const edges = incident.get(note) ?? [];
    edges.push(link);
    incident.set(note, edges);
  }
  for (const [i, { note }] of rules.entries()) {
    let row = rows[rows.length - 1];
    if (!row || note.time - row.time > 8) { row = { time: note.time, mask: 0 }; rows.push(row); }
    row.mask |= 1 << note.column;
    rowOf.push(rows.length - 1);
    lanes[note.column].push(i);
  }
  const timeFree = (i: number) => {
    const n = rules[i].note;
    return Math.max(n.time + jackMs, (n.endTime ?? -Infinity) + jackMs * 0.5);
  };
  const insertion = (list: number[], index: number) => {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < index) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const score = (i: number, mask: number) => {
    const prev = rows[i - 1], current = rows[i], next = rows[i + 1];
    return (prev ? laneScore(laneFeatures(keys, prev.mask, mask, laneGap(current.time - prev.time)), weights) : 0)
      + (next ? laneScore(laneFeatures(keys, mask, next.mask, laneGap(next.time - current.time)), weights) : 0);
  };
  // Each move keeps a playable placement. Two passes let neighboring rows adapt to each other.
  for (const direction of [1, -1]) for (let j = 0; j < rules.length; j++) {
    const i = direction > 0 ? j : rules.length - j - 1;
    const { note, lo, hi, anchor } = rules[i], column = note.column, row = rows[rowOf[i]];
    const mask = row.mask ^ (1 << column);
    let best = column, bestScore = score(rowOf[i], row.mask) - anchor * Math.abs(column - original[i]);
    for (let lane = lo; lane <= hi; lane++) {
      if (lane === column || (mask & (1 << lane))) continue;
      const list = lanes[lane], at = insertion(list, i);
      if ((at > 0 && timeFree(list[at - 1]) > note.time) || (at < list.length && timeFree(i) > rules[list[at]].note.time)) continue;
      if (incident.get(note)?.some((link) => !follows(link, note, lane))) continue;
      const candidate = score(rowOf[i], mask | (1 << lane)) - anchor * Math.abs(lane - original[i]);
      if (candidate > bestScore + 1e-9) { best = lane; bestScore = candidate; }
    }
    if (best !== column) {
      lanes[column].splice(insertion(lanes[column], i), 1);
      lanes[best].splice(insertion(lanes[best], i), 0, i);
      row.mask = mask | (1 << best);
      note.column = best;
    }
  }
  return {
    rearranged: rules.reduce((n, { note }, i) => n + Number(note.column !== original[i]), 0),
    pitchLinks: links.filter((link) => link.kind === 'pitch').length,
    brightnessLinks: links.filter((link) => link.kind === 'brightness').length,
    violations: links.filter((link) => !follows(link)).length,
  };
}
