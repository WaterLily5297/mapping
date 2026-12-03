/**
 * Loop control: finds passages where the same column pattern plays again and again (a bar, or a
 * cycle of a few rows, repeated exactly for many bars) and varies the later repeats.
 *
 * Where loops come from: sequence models (Mapperatorinator V32 sees about 3 s of context) fall into
 * cycles on steady rhythms, and motif reuse copies one bar onto every later bar with the same
 * rhythm. A pattern that plays twice reads as a motif; the third, fourth, tenth time reads as a loop.
 *
 * What it changes: only the columns of whole bars, by one permutation of the lanes per bar, so every
 * row keeps its time, its chord size and its hold lengths, and the shape inside the bar stays one
 * figure. A variation is kept only when it adds no faster jack, no hold overlap, no 3-note hand
 * and (5K and up) no wider hand movement than the bar had. Song-agnostic, 1K..18K.
 *
 * Never used by Strict Vibe Mapping v2 (`src/vibe/*`).
 */
import type { Note } from '../core/beatmap';

export interface RepetitionOptions {
  keys: number;
  /** bar length in ms */
  barMs: number;
  /** time of the first bar line (the red line) */
  offset: number;
  /** how many times a loop may play in total before later repeats are varied (default 2: a pattern and its repeat) */
  maxPlays?: number;
}

export interface VaryOptions extends RepetitionOptions {
  /** shortest same-lane gap of the chart (ms): a variation never adds a jack shorter than this */
  jackMs: number;
  seed?: number;
  /** only vary bars that start inside [lo, hi) */
  range?: { lo: number; hi: number };
}

export interface RepetitionStats {
  /** bars with at least 3 rows */
  bars: number;
  /** bars that only repeat a loop beyond `maxPlays` (what varyRepetition changes) */
  overRepeatBars: number;
  /** most bars one loop covers, its first pass included */
  longestLoopBars: number;
  /** most consecutive bars with the same columns and rhythm */
  identicalBarRun: number;
}

export interface VaryReport extends RepetitionStats {
  barsVaried: number;
  /** over-repeat bars where no permutation passed the playability checks */
  barsKept: number;
}

interface Row { t: number; notes: Note[] }

/** rows with less than this many rows are not counted as bars */
const MIN_BAR_ROWS = 3;
/** a loop of more than two bars is a phrase, not a loop */
const MAX_LOOP_BARS = 2;
/** timing tolerance between repeats (ms) */
const TOL = 3;

const keyOf = (cols: readonly number[]) => [...cols].sort((a, b) => a - b).join(',');

export function groupRows(notes: readonly Note[]): Row[] {
  const sorted = [...notes].sort((a, b) => a.time - b.time || a.column - b.column);
  const rows: Row[] = [];
  for (const n of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(n.time - r.t) <= TOL) r.notes.push(n);
    else rows.push({ t: n.time, notes: [n] });
  }
  return rows;
}

function barsOf(rows: readonly Row[], o: RepetitionOptions): { bar: number; idx: number[] }[] {
  const out: { bar: number; idx: number[] }[] = [];
  rows.forEach((r, i) => {
    const b = Math.floor((r.t - o.offset) / o.barMs + 1e-6);
    const last = out[out.length - 1];
    if (last && last.bar === b) last.idx.push(i);
    else out.push({ bar: b, idx: [i] });
  });
  return out.filter((g) => g.idx.length >= MIN_BAR_ROWS);
}

/** every loop this bar continues: each row equals the row `lag` rows earlier, `ms` earlier */
function loopsOf(rows: readonly Row[], keys: readonly string[], idx: readonly number[], barMs: number): Loop[] {
  const first = idx[0];
  let maxLag = 0;
  while (first - maxLag - 1 >= 0 && rows[first].t - rows[first - maxLag - 1].t <= MAX_LOOP_BARS * barMs + TOL) maxLag++;
  const out: Loop[] = [];
  for (let lag = 1; lag <= Math.min(maxLag, 96); lag++) {
    const ms = rows[first].t - rows[first - lag].t;
    if (ms < barMs / 8) continue;
    let ok = true;
    for (const k of idx) {
      if (keys[k] !== keys[k - lag] || Math.abs(rows[k].t - rows[k - lag].t - ms) > TOL) { ok = false; break; }
    }
    if (ok) out.push({ lag, ms });
  }
  return out;
}

interface Loop { lag: number; ms: number }
interface BarLoop { bar: number; idx: number[]; loop: Loop | null; lags: Loop[]; run: number; allowed: number }

/** loop runs bar by bar: `run` counts consecutive repeat bars of one loop. A loop whose shortest
 *  lag changes from bar to bar (a 2-bar cycle made of 6- and 10-row pieces) is followed through the
 *  lags its bars share. */
export function detect(rows: readonly Row[], keys: readonly string[], o: RepetitionOptions): BarLoop[] {
  const maxPlays = Math.max(1, Math.round(o.maxPlays ?? 2));
  const out: BarLoop[] = [];
  let prev: BarLoop | null = null;
  for (const { bar, idx } of barsOf(rows, o)) {
    const all = loopsOf(rows, keys, idx, o.barMs);
    let lags = all, run = all.length ? 1 : 0;
    if (all.length && prev && prev.run > 0 && prev.bar === bar - 1) {
      const shared = all.filter((l) => prev!.lags.some((p) => Math.abs(p.ms - l.ms) <= TOL));
      if (shared.length) { lags = shared; run = prev.run + 1; }
    }
    const loop = lags[0] ?? null;
    const periodBars = loop ? Math.max(1, Math.round(loop.ms / o.barMs)) : 1;
    const cur: BarLoop = { bar, idx, loop, lags, run, allowed: periodBars * (maxPlays - 1) };
    out.push(cur);
    prev = cur;
  }
  return out;
}

function statsOf(rows: readonly Row[], keys: readonly string[], loops: readonly BarLoop[], o: RepetitionOptions): RepetitionStats {
  let longest = 0, over = 0, identical = 1, run = 1;
  for (let i = 0; i < loops.length; i++) {
    const l = loops[i];
    if (l.loop) longest = Math.max(longest, l.run + Math.max(1, Math.round(l.loop.ms / o.barMs)));
    if (l.run > l.allowed) over++;
    if (i > 0) {
      const p = loops[i - 1];
      const same = p.bar === l.bar - 1 && p.idx.length === l.idx.length && l.idx.every((k, j) => {
        const pk = p.idx[j];
        return keys[k] === keys[pk] && Math.abs((rows[k].t - rows[l.idx[0]].t) - (rows[pk].t - rows[p.idx[0]].t)) <= TOL;
      });
      run = same ? run + 1 : 1;
      identical = Math.max(identical, run);
    }
  }
  return { bars: loops.length, overRepeatBars: over, longestLoopBars: longest, identicalBarRun: loops.length ? identical : 0 };
}

/** how loopy a chart is (nothing is changed) */
export function measureRepetition(notes: readonly Note[], o: RepetitionOptions): RepetitionStats {
  if (o.keys < 1 || !(o.barMs > 0) || !notes.length) return { bars: 0, overRepeatBars: 0, longestLoopBars: 0, identicalBarRun: 0 };
  const rows = groupRows(notes);
  const keys = rows.map((r) => keyOf(r.notes.map((n) => n.column)));
  return statsOf(rows, keys, detect(rows, keys, o), o);
}

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const p = Math.floor(K / 2);
  if (c < p) return c < Math.floor(p / 2) ? 0 : 1;
  return (c - p) < Math.floor((K - p) / 2) ? 2 : 3;
}

/** lane permutations to vary a bar with: all of them up to 6K; on more keys, ones that keep each
 *  hand's lanes together (mirror, hand swap, each hand reversed or rotated, and their combinations) */
export function lanePermutations(K: number, cap = 400): number[][] {
  const id = [...Array(K).keys()];
  const seen = new Set<string>([id.join(',')]);
  const out: number[][] = [];
  if (K <= 1) return out;
  if (K <= 6) {
    const rec = (cur: number[], left: number[]) => {
      if (!left.length) { const k = cur.join(','); if (!seen.has(k)) { seen.add(k); out.push(cur); } return; }
      left.forEach((c, i) => rec([...cur, c], [...left.slice(0, i), ...left.slice(i + 1)]));
    };
    rec([], id);
    return out;
  }
  const hands = K > 10 ? 4 : 2;
  const blocks: number[][] = Array.from({ length: hands }, () => []);
  for (let c = 0; c < K; c++) blocks[ergoHandOf(c, K)].push(c);
  const gens: number[][] = [id.map((c) => K - 1 - c)];
  for (const b of blocks) {
    if (b.length < 2) continue;
    const rev = [...id], rot = [...id];
    b.forEach((c, i) => { rev[c] = b[b.length - 1 - i]; rot[c] = b[(i + 1) % b.length]; });
    gens.push(rev, rot);
  }
  // swap the hands (2 players on 11K+: each player's hands, then the players)
  for (let h = 0; h + 1 < hands; h += 2) {
    const a = blocks[h], b = blocks[h + 1];
    if (a.length !== b.length || !a.length) continue;
    const sw = [...id];
    a.forEach((c, i) => { sw[c] = b[i]; sw[b[i]] = c; });
    gens.push(sw);
  }
  const queue = [id];
  while (queue.length && out.length < cap) {
    const p = queue.shift()!;
    for (const g of gens) {
      const q = p.map((c) => g[c]);
      const k = q.join(',');
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(q);
      queue.push(q);
      if (out.length >= cap) break;
    }
  }
  return out;
}

function seeded(seed: number) {
  let s = (seed >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/**
 * Vary bars that repeat a loop more than `maxPlays` times (in place on `notes`, columns only).
 * Repeats are found on the chart as it came in, so a whole loop is varied bar by bar, not only its
 * first over-repeat bar.
 */
export function varyRepetition(notes: Note[], o: VaryOptions): VaryReport {
  const K = o.keys;
  const empty = { bars: 0, overRepeatBars: 0, longestLoopBars: 0, identicalBarRun: 0, barsVaried: 0, barsKept: 0 };
  if (K < 2 || !(o.barMs > 0) || notes.length < MIN_BAR_ROWS * 2) return empty;
  const rows = groupRows(notes);
  const origKeys = rows.map((r) => keyOf(r.notes.map((n) => n.column)));
  const loops = detect(rows, origKeys, o);
  const stats = statsOf(rows, origKeys, loops, o);
  const todo = loops.filter((l) => l.run > l.allowed && (!o.range || (rows[l.idx[0]].t >= o.range.lo && rows[l.idx[0]].t < o.range.hi)));
  if (!todo.length) return { ...stats, barsVaried: 0, barsKept: 0 };

  const perms = lanePermutations(K);
  const rand = seeded(o.seed ?? 0x5eed);
  const nHands = K > 10 ? 4 : 2;
  const jack = o.jackMs - 0.5;
  const lnGap = Math.min(40, o.jackMs * 0.5);
  const curKeys = [...origKeys];
  const barStartOf = new Map(loops.map((l) => [l.bar, l.idx] as const));

  /** short jacks and hold overlaps around a bar if its rows had these columns */
  const hazards = (idx: readonly number[], cols: readonly number[][]) => {
    const lastStart = new Array<number>(K).fill(-Infinity);
    const lastEnd = new Array<number>(K).fill(-Infinity);
    const first = idx[0], last = idx[idx.length - 1];
    const t0 = rows[first].t, t1 = rows[last].t;
    for (let i = first - 1; i >= 0 && t0 - rows[i].t <= 3000; i--) {
      for (const n of rows[i].notes) {
        if (lastStart[n.column] === -Infinity) lastStart[n.column] = n.time;
        lastEnd[n.column] = Math.max(lastEnd[n.column], n.endTime ?? n.time);
      }
    }
    let jacks = 0, overlaps = 0;
    const visit = (col: number, n: Note) => {
      if (n.time - lastStart[col] < jack) jacks++;
      if (lastEnd[col] > n.time - lnGap) overlaps++;
      lastStart[col] = n.time;
      lastEnd[col] = Math.max(lastEnd[col], n.endTime ?? n.time);
    };
    idx.forEach((ri, k) => rows[ri].notes.forEach((n, j) => visit(cols[k][j], n)));
    const touched = new Set(cols.flat());
    for (let i = last + 1; i < rows.length && rows[i].t - t1 <= 3000 && touched.size; i++) {
      for (const n of rows[i].notes) {
        if (!touched.has(n.column)) continue;
        visit(n.column, n);
        touched.delete(n.column);
      }
    }
    return { jacks, overlaps };
  };
  const overloads = (cols: readonly number[][]) => cols.reduce((s, r) => {
    if (K < 4 || r.length < 3 || r.length > 2 * nHands) return s;
    const hc = new Array<number>(nHands).fill(0);
    for (const c of r) hc[ergoHandOf(c, K)]++;
    return s + (hc.some((v) => v >= 3) ? 1 : 0);
  }, 0);
  const movement = (idx: readonly number[], cols: readonly number[][]) => {
    const mean = (cs: readonly number[]) => cs.reduce((x, y) => x + y, 0) / cs.length;
    let prevMean = idx[0] > 0 ? mean(rows[idx[0] - 1].notes.map((n) => n.column)) : mean(cols[0]);
    let s = 0;
    for (const r of cols) { const m = mean(r); s += Math.abs(m - prevMean); prevMean = m; }
    return s / cols.length / Math.max(1, K - 1);
  };

  let barsVaried = 0, barsKept = 0;
  for (const l of todo) {
    const { idx, loop } = l;
    const cur = idx.map((ri) => rows[ri].notes.map((n) => n.column));
    const base = { ...hazards(idx, cur), over: overloads(cur), move: movement(idx, cur) };
    // the bars around it, as they are now: a variation must not equal any of them
    const recent: string[] = [];
    for (const d of [1, 2, 3, 4, -1, -2]) {
      const pIdx = barStartOf.get(l.bar - d);
      if (pIdx && pIdx.length === idx.length) recent.push(pIdx.map((k) => curKeys[k]).join('|'));
    }
    const order = perms.map((p) => ({ p, r: rand() })).sort((a, b) => a.r - b.r).map((x) => x.p);
    let chosen: number[][] | null = null;
    for (const p of order) {
      const cand = cur.map((r) => r.map((c) => p[c]));
      const candKeys = cand.map(keyOf);
      const sig = candKeys.join('|');
      if (recent.includes(sig) || sig === cur.map(keyOf).join('|')) continue;
      // the loop must not simply continue through the varied bar
      if (loop) {
        let continues = true;
        for (let k = 0; k < idx.length && continues; k++) {
          const back = idx[k] - loop.lag;
          const backKey = back >= idx[0] ? candKeys[back - idx[0]] : curKeys[back];
          if (candKeys[k] !== backKey) continues = false;
        }
        if (continues) continue;
      }
      const h = hazards(idx, cand);
      if (h.jacks > base.jacks || h.overlaps > base.overlaps) continue;
      if (overloads(cand) > base.over) continue;
      if (K >= 5 && movement(idx, cand) > base.move + 0.03) continue;
      chosen = cand;
      break;
    }
    if (!chosen) { barsKept++; continue; }
    idx.forEach((ri, k) => {
      rows[ri].notes.forEach((n, j) => { n.column = chosen![k][j]; });
      curKeys[ri] = keyOf(chosen![k]);
    });
    barsVaried++;
  }
  return { ...stats, barsVaried, barsKept };
}
