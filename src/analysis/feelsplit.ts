/**
 * Leak-free grouping and replay-window helpers for Feel-Scoring training (scripts/bench/train-feel-model.ts).
 *
 * Strict rule: two charts that share a song, a recording or a mapper must land on the same side of the
 * train / held-out split. Groups are therefore the connected components of the "shares any identity
 * key" graph (union-find), not a single title::creator string. Pure functions, unit-tested in
 * test/feel.test.ts; no file system access here.
 */
import type { NoteResult } from '../tools/judge';

export interface ChartIdentity {
  /** normalized song identity, e.g. "artist::title" */
  song?: string;
  /** the audio actually used: beatmap set, audio hash or archive path */
  recording?: string;
  /** mapper name or id */
  mapper?: string;
  /**
   * An explicit group for charts with no real identity (the built-in synthetic references). Used as-is
   * so the default training run stays byte-for-byte reproducible.
   */
  group?: string;
}

export const normId = (s: string | undefined | null): string =>
  (s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

function keysOf(id: ChartIdentity): string[] {
  const out: string[] = [];
  const song = normId(id.song);
  const rec = normId(id.recording);
  const mapper = normId(id.mapper);
  if (song) out.push(`song:${song}`);
  if (rec) out.push(`rec:${rec}`);
  if (mapper && mapper !== 'unknown') out.push(`mapper:${mapper}`);
  return out;
}

/**
 * One group id per item. Items with real identity keys are unioned whenever they share any key; the
 * group id is `c:` plus the smallest key of the component (deterministic, order-independent). Items
 * with no identity keys use `group` (or a unique `solo:<index>` when that is missing too).
 */
export function leakFreeGroups(items: readonly ChartIdentity[]): string[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; }
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    // keep the lexicographically smallest key as root so ids do not depend on input order
    if (ra < rb) parent.set(rb, ra); else parent.set(ra, rb);
  };
  const itemKeys = items.map(keysOf);
  for (const ks of itemKeys) {
    for (const k of ks) if (!parent.has(k)) parent.set(k, k);
    for (let i = 1; i < ks.length; i++) union(ks[0], ks[i]);
  }
  return items.map((it, i) => {
    const ks = itemKeys[i];
    if (ks.length) return `c:${find(ks[0])}`;
    return it.group ?? `solo:${i}`;
  });
}

/** FNV-1a string hash (the split rule the shipped params were trained with). */
export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** ~20% of groups held out by a seeded hash; at least one when there are two groups or more. */
export function heldOutGroups(groupIds: readonly string[], seed: number): Set<string> {
  const groups = [...new Set(groupIds)].sort();
  const val = new Set(groups.filter((g) => hashStr(`${seed}:${g}`) % 5 === 0));
  if (val.size === 0 && groups.length > 1) val.add(groups[groups.length - 1]);
  return val;
}

/**
 * Every song / recording / mapper key seen on both sides of a split. Empty means no leakage. The
 * trainer refuses to write parameters when this is not empty.
 */
export function splitLeaks(items: readonly ChartIdentity[], heldOut: readonly boolean[]): string[] {
  const train = new Set<string>();
  const val = new Set<string>();
  items.forEach((it, i) => {
    const ks = keysOf(it);
    if (!ks.length && it.group) ks.push(`group:${it.group}`);
    for (const k of ks) (heldOut[i] ? val : train).add(k);
  });
  return [...val].filter((k) => train.has(k)).sort();
}

export interface ReplayWindow {
  t0: number;
  t1: number;
  notes: number;
  /** osu!mania accuracy of the judged notes in the window, 0..1 */
  accuracy: number;
  misses: number;
}

const VALUE: Record<NoteResult['judgement'], number> = { MAX: 305, '300': 300, '200': 200, '100': 100, '50': 50, miss: 0 };

/** Per-window accuracy from judged replay results (windows with fewer than `minNotes` notes are skipped). */
export function replayWindows(results: readonly NoteResult[], windowMs = 8000, minNotes = 24): ReplayWindow[] {
  if (!results.length) return [];
  const end = results.reduce((m, r) => Math.max(m, r.time), 0);
  const out: ReplayWindow[] = [];
  for (let t0 = 0; t0 <= end; t0 += windowMs) {
    const t1 = t0 + windowMs;
    const inWin = results.filter((r) => r.time >= t0 && r.time < t1);
    if (inWin.length < minNotes) continue;
    const acc = inWin.reduce((s, r) => s + VALUE[r.judgement], 0) / (305 * inWin.length);
    out.push({ t0, t1, notes: inWin.length, accuracy: acc, misses: inWin.filter((r) => r.judgement === 'miss').length });
  }
  return out;
}

/** Spearman rank correlation with average ranks for ties; 0 when undefined. */
export function spearman(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  const rank = (xs: readonly number[]) => {
    const idx = xs.slice(0, n).map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
    const r = new Array<number>(n);
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a), rb = rank(b);
  const mean = (n + 1) / 2;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i] - mean) * (rb[i] - mean);
    da += (ra[i] - mean) ** 2;
    db += (rb[i] - mean) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}
