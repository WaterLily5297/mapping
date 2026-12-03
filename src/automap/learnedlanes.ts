/** Rearrange fixed chart notes using lane transitions learned from human Ranked rows (2K..18K). */
import type { Note } from '../core/beatmap';
import model from './lane-model.json';
import { laneFeatures, laneGap, laneScore } from './lanescore';

export interface LaneLink { before: Note; after: Note; direction: number; distance: number; kind: 'pitch' | 'brightness' }
export interface LaneRule { note: Note; lo: number; hi: number; anchor: number }
export const hasLaneModel = (keys: number): boolean => Number.isInteger(keys) && keys >= 2 && keys <= 18;

/** Human-ranked weights for 4K through 10K, with a shared prior for the other supported key counts. */
export function laneWeightsFor(keys: number): readonly number[] {
  if (keys <= 4) return model[4];
  if (keys === 5) return model[5];
  if (keys === 6) return model[6];
  if (keys === 7) return model[7];
  if (keys === 8) return model[8];
  if (keys === 9) return model[9];
  if (keys === 10) return model[10];
  // 11K..18K: blend 7K (large multi-K sample) with 8K wide-key transition prior
  return model[7].map((w7, i) => 0.65 * w7 + 0.35 * model[8][i]);
}

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const pSplit = Math.floor(K / 2);
  if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
  return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
}

function hasAvoidableThreeHandChord(mask: number, K: number): boolean {
  if (K < 4) return false;
  const nHands = K > 10 ? 4 : 2;
  let total = 0;
  const counts = new Array<number>(nHands).fill(0);
  for (let c = 0; c < K; c++) {
    if (mask & (1 << c)) {
      total++;
      counts[ergoHandOf(c, K)]++;
    }
  }
  return total >= 3 && total <= 2 * nHands && counts.some((v) => v >= 3);
}

function follows({ before, after, direction, distance }: LaneLink, moving?: Note, lane = -1) {
  const delta = (after === moving ? lane : after.column) - (before === moving ? lane : before.column);
  return Math.sign(delta) === direction && Math.abs(delta) >= distance;
}

export function arrangeLanes(rules: LaneRule[], links: LaneLink[], keys: number, jackMs: number) {
  const weights = laneWeightsFor(keys);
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
      if (hasAvoidableThreeHandChord(mask | (1 << lane), keys)) continue;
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

/**
 * Band- and link-safe repeating-bar motif reuse for MusicChart (`2K..18K`):
 * unifies repeated rhythmic bars while strictly keeping every note inside its `LaneRule` [lo, hi] band,
 * preserving exact timestamps/LNs, preserving zero `LaneLink` pitch/leap violations, and avoiding
 * jacks, LN overlaps, or 3+ simultaneous same-hand chords.
 */
export function applyMusicChartMotifs(
  rules: LaneRule[],
  links: LaneLink[],
  keys: number,
  jackMs: number,
  barMs: number,
  offset: number,
): number {
  if (keys < 2 || !(barMs > 0) || rules.length < 8) return 0;
  const incident = new Map<Note, LaneLink[]>();
  for (const link of links) {
    for (const note of [link.before, link.after]) {
      const list = incident.get(note) ?? [];
      list.push(link);
      incident.set(note, list);
    }
  }

  // Group rules into rows (<= 8 ms) and bars
  const rows: { time: number; items: LaneRule[] }[] = [];
  for (const rule of rules) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(rule.note.time - prev.time) <= 8) prev.items.push(rule);
    else rows.push({ time: rule.note.time, items: [rule] });
  }
  const barGroups = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const b = Math.floor((rows[i].time - offset) / barMs + 1e-6);
    const list = barGroups.get(b) ?? [];
    list.push(i);
    barGroups.set(b, list);
  }
  const barKeys = [...barGroups.keys()].sort((a, b) => a - b);

  interface BarMotif { relTimes: number[]; sizes: number[]; cols: number[][] }
  const motifs: BarMotif[] = [];
  let reused = 0;

  for (const b of barKeys) {
    const idx = barGroups.get(b)!;
    if (idx.length < 3) continue;
    const bStart = offset + b * barMs;
    const relTimes = idx.map((i) => rows[i].time - bStart);
    const sizes = idx.map((i) => rows[i].items.length);

    let match: BarMotif | null = null;
    for (let m = motifs.length - 1; m >= Math.max(0, motifs.length - 32); m--) {
      const cand = motifs[m];
      if (cand.relTimes.length !== relTimes.length) continue;
      let ok = true;
      for (let k = 0; k < relTimes.length; k++) {
        if (Math.abs(relTimes[k] - cand.relTimes[k]) > 18 || sizes[k] !== cand.sizes[k]) { ok = false; break; }
      }
      if (ok) { match = cand; break; }
    }

    if (match) {
      // Check band rules, unique columns per row, and 3+ same-hand chord cap before testing links & jacks
      let valid = true;
      for (let k = 0; k < idx.length && valid; k++) {
        const items = rows[idx[k]].items;
        const targetCols = match.cols[k];
        let mask = 0;
        for (let j = 0; j < items.length; j++) {
          const c = targetCols[j];
          if (c < items[j].lo || c > items[j].hi || (mask & (1 << c))) { valid = false; break; }
          mask |= 1 << c;
        }
        if (valid && hasAvoidableThreeHandChord(mask, keys)) valid = false;
      }

      if (valid) {
        // Check jackMs & LN non-overlap against preceding, intra-bar, and following rows
        const first = idx[0], last = idx[idx.length - 1];
        const laneStart = new Array<number>(keys).fill(-Infinity);
        const laneEnd = new Array<number>(keys).fill(-Infinity);
        for (let i = 0; i < first; i++) {
          for (const r of rows[i].items) {
            const n = r.note;
            if (n.time > laneStart[n.column]) laneStart[n.column] = n.time;
            const end = n.endTime ?? n.time;
            if (end > laneEnd[n.column]) laneEnd[n.column] = end;
          }
        }
        for (let k = 0; k < idx.length && valid; k++) {
          const items = rows[idx[k]].items;
          const targetCols = match.cols[k];
          for (let j = 0; j < items.length; j++) {
            const n = items[j].note;
            const c = targetCols[j];
            if (n.time - laneStart[c] < jackMs - 0.5 || laneEnd[c] > n.time - Math.min(40, jackMs * 0.5)) {
              valid = false;
              break;
            }
            laneStart[c] = n.time;
            laneEnd[c] = n.endTime ?? n.time;
          }
        }
        for (let i = last + 1; i < rows.length && valid; i++) {
          if (rows[i].time - rows[last].time > 5000) break;
          for (const r of rows[i].items) {
            const n = r.note;
            if (n.time - laneStart[n.column] < jackMs - 0.5 || laneEnd[n.column] > n.time - Math.min(40, jackMs * 0.5)) {
              valid = false;
              break;
            }
          }
        }
      }

      if (valid) {
        // Tentatively apply columns, verify 0 link violations, rollback if any link breaks
        const saved: number[] = [];
        for (let k = 0; k < idx.length; k++) {
          rows[idx[k]].items.forEach((r, j) => { saved.push(r.note.column); r.note.column = match!.cols[k][j]; });
        }
        let linkOk = true;
        for (let k = 0; k < idx.length && linkOk; k++) {
          for (const r of rows[idx[k]].items) {
            if (incident.get(r.note)?.some((link) => !follows(link))) { linkOk = false; break; }
          }
        }
        if (linkOk) {
          reused++;
          continue;
        }
        // Rollback
        let p = 0;
        for (let k = 0; k < idx.length; k++) {
          rows[idx[k]].items.forEach((r) => { r.note.column = saved[p++]; });
        }
      }
    }

    motifs.push({
      relTimes,
      sizes,
      cols: idx.map((i) => rows[i].items.map((r) => r.note.column)),
    });
  }
  return reused;
}
