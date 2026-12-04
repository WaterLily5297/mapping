/**
 * Shape analysis: how the notes move, not only how many there are. The pattern classifier
 * (patterns.ts) names most 7K passages by chord density alone ("light / dense chordstream": 52% of
 * ranked 7K time), which says nothing about how the chords are laid out. This looks at each row
 * against its neighbours, whatever its size:
 *   - shape label per row: jack / chordjack (shares a column with the previous row), trill /
 *     jumptrill / split trill / bracket (two sets of columns alternating), anchor (one column on
 *     every other row while the rest move), roll / chord roll (steady movement one way), stream /
 *     chordstream (none of these), slow (no row within half a beat);
 *   - per chart: shares of those labels, and dimensions that hold for any label: lane movement,
 *     direction changes, both-hand rows, hand alternation, adjacent vs spread chords, symmetric
 *     chords, column balance, repeated shapes, grace notes, and the snap mix.
 * Works for any key count; the hands follow analysis/patterns.ts handOf (an odd key count's middle
 * column belongs to neither hand).
 */
import { RANKED_SHAPE_MIX, SHAPE_STAR_BINS } from './shapedefaults';
import { type Beatmap, getKeys } from '../core/beatmap';
import { redLineAt } from '../core/timing';
import { handOf } from './patterns';

export type Shape = 'jack' | 'chordjack' | 'trill' | 'jumptrill' | 'splittrill' | 'bracket' | 'anchor' | 'roll' | 'chordroll' | 'stream' | 'chordstream' | 'slow';
export const SHAPES: Shape[] = ['stream', 'chordstream', 'roll', 'chordroll', 'trill', 'jumptrill', 'splittrill', 'bracket', 'anchor', 'jack', 'chordjack', 'slow'];

export const SHAPE_INFO: Record<Shape, { name: string; about: string }> = {
  stream: { name: 'Stream', about: 'Single notes moving between columns without a fixed figure' },
  chordstream: { name: 'Chordstream', about: 'Chords and notes moving between columns without a fixed figure' },
  roll: { name: 'Roll', about: 'Single notes moving steadily one way across the columns' },
  chordroll: { name: 'Chord roll', about: 'Chords moving steadily one way (stairs)' },
  trill: { name: 'Trill', about: 'Two single columns alternating' },
  jumptrill: { name: 'Jumptrill', about: 'Two chords alternating, each on its own block of columns' },
  splittrill: { name: 'Split trill', about: 'Two chords alternating with their columns interleaved' },
  bracket: { name: 'Bracket', about: 'A chord alternating with notes between its columns' },
  anchor: { name: 'Anchor', about: 'One column on every other row while the rest move' },
  jack: { name: 'Jack', about: 'A note in the same column as the row before' },
  chordjack: { name: 'Chordjack', about: 'Chords sharing columns with the row before' },
  slow: { name: 'Slow', about: 'No other row within half a beat' },
};

export interface ShapeDimensions {
  /** mean lane distance between consecutive rows' centres, as a share of the lane range */
  movement: number;
  /** share of moves that reverse direction */
  turns: number;
  /** share of rows with notes in both hands */
  twoHands: number;
  /** share of consecutive single-hand rows that switch hands */
  handAlternation: number;
  /** share of chords whose columns are all next to each other */
  adjacentChords: number;
  /** share of chords that are their own mirror image */
  symmetricChords: number;
  /** share of rows that repeat a column of the row before */
  jacks: number;
  /** column use evenness: 1 = every column equally, 0 = one column only */
  columnBalance: number;
  /** share of rows whose shape (columns) appeared in the 16 rows before */
  repeatedShapes: number;
  /** share of rows within 1/16 beat of another row (grace notes, flams) */
  graces: number;
  /** share of rows per snap: 1/1, 1/2, 1/4, 1/3 or 1/6, 1/8, other */
  snaps: Record<'1/1' | '1/2' | '1/4' | '1/3-1/6' | '1/8' | 'other', number>;
  /** mean notes per row */
  notesPerRow: number;
}

export interface ShapeAnalysis {
  keys: number;
  /** one label per row, in time order (rows = distinct note times) */
  labels: Shape[];
  times: number[];
  /** share of rows per label */
  share: Record<Shape, number>;
  dims: ShapeDimensions;
}

const eq = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const disjoint = (a: number[], b: number[]) => a.every((x) => !b.includes(x));
const centre = (c: number[]) => c.reduce((s, x) => s + x, 0) / c.length;

export function analyzeShapes(map: Beatmap): ShapeAnalysis {
  const K = getKeys(map);
  const byT = new Map<number, number[]>();
  for (const n of map.notes) (byT.get(n.time) ?? byT.set(n.time, []).get(n.time)!).push(n.column);
  const times = [...byT.keys()].sort((a, b) => a - b);
  const rows = times.map((t) => [...new Set(byT.get(t)!)].sort((a, b) => a - b));
  const n = rows.length;
  const beatAt = (t: number) => redLineAt(map, t)?.beatLength ?? 500;
  const labels: (Shape | null)[] = new Array(n).fill(null);
  const set = (i: number, s: Shape) => { if (i >= 0 && i < n && !labels[i]) labels[i] = s; };
  const fast = (i: number) => i > 0 && times[i] - times[i - 1] <= beatAt(times[i]) / 2 + 2;

  // slow rows: nothing within half a beat on either side
  for (let i = 0; i < n; i++) {
    const half = beatAt(times[i]) / 2 + 2;
    const prevGap = i ? times[i] - times[i - 1] : Infinity, nextGap = i + 1 < n ? times[i + 1] - times[i] : Infinity;
    if (prevGap > half && nextGap > half) labels[i] = 'slow';
  }
  // jacks: a column shared with the previous row (within a fast passage)
  for (let i = 1; i < n; i++) {
    if (!fast(i) || rows[i].every((c) => !rows[i - 1].includes(c))) continue;
    const s: Shape = rows[i].length > 1 || rows[i - 1].length > 1 ? 'chordjack' : 'jack';
    set(i, s); set(i - 1, s);
  }
  // alternating figures over 4 rows: two disjoint groups of columns taking turns (chord sizes may vary
  // from row to row), named by the groups' geometry: nested (outer pair / inner pair) = split trill,
  // interleaved (1-3-5 / 2-4-6) = bracket, otherwise (blocks or loose sets) = jumptrill; single notes = trill
  const share1 = (a: number[], b: number[]) => a.some((x) => b.includes(x));
  for (let i = 0; i + 3 < n; i++) {
    if (!(fast(i + 1) && fast(i + 2) && fast(i + 3))) continue;
    if (!share1(rows[i], rows[i + 2]) || !share1(rows[i + 1], rows[i + 3])) continue;
    const A = [...new Set([...rows[i], ...rows[i + 2]])].sort((a, b) => a - b);
    const B = [...new Set([...rows[i + 1], ...rows[i + 3]])].sort((a, b) => a - b);
    if (!disjoint(A, B)) continue;
    let s: Shape;
    // one side always the same single column while the other side's rows change: an anchor
    const single = (a: number[], b: number[]) => a.length === 1 && eq(a, b);
    const anchorSide = (single(rows[i], rows[i + 2]) && !eq(rows[i + 1], rows[i + 3])) || (single(rows[i + 1], rows[i + 3]) && !eq(rows[i], rows[i + 2]));
    if (anchorSide) s = 'anchor';
    else if ([0, 1, 2, 3].every((k) => rows[i + k].length === 1)) s = 'trill';
    else {
      const inside = (X: number[], Y: number[]) => X.every((x) => x > Y[0] && x < Y[Y.length - 1]) && Y.every((y) => y < X[0] || y > X[X.length - 1]);
      const merged = [...A.map((c) => [c, 0]), ...B.map((c) => [c, 1])].sort((a, b) => a[0] - b[0]);
      let switches = 0; for (let k = 1; k < merged.length; k++) if (merged[k][1] !== merged[k - 1][1]) switches++;
      if (inside(A, B) || inside(B, A)) s = 'splittrill';
      else if (switches >= 3 && switches === merged.length - 1) s = 'bracket';
      else s = 'jumptrill';
    }
    for (let k = 0; k < 4; k++) set(i + k, s);
  }
  // rolls: centres moving one way for 3 steps, no shared columns between neighbours
  for (let i = 0; i + 3 < n; i++) {
    if (!(fast(i + 1) && fast(i + 2) && fast(i + 3))) continue;
    const c = [0, 1, 2, 3].map((k) => centre(rows[i + k]));
    const d = [c[1] - c[0], c[2] - c[1], c[3] - c[2]];
    const oneWay = d.every((x) => x > 0) || d.every((x) => x < 0);
    if (!oneWay || [1, 2, 3].some((k) => !disjoint(rows[i + k], rows[i + k - 1]))) continue;
    const s: Shape = [0, 1, 2, 3].every((k) => rows[i + k].length === 1) ? 'roll' : 'chordroll';
    for (let k = 0; k < 4; k++) set(i + k, s);
  }
  // chord stairs: equal-sized blocks of adjacent columns moving one way for 2 steps (in 7K a
  // two-note block has room for 3 positions before it turns)
  const block = (r: number[]) => r.length > 1 && r[r.length - 1] - r[0] === r.length - 1;
  for (let i = 0; i + 2 < n; i++) {
    if (!(fast(i + 1) && fast(i + 2))) continue;
    const r3 = [rows[i], rows[i + 1], rows[i + 2]];
    if (!r3.every(block) || !r3.every((r) => r.length === r3[0].length) || !disjoint(r3[0], r3[1]) || !disjoint(r3[1], r3[2])) continue;
    const d1 = centre(r3[1]) - centre(r3[0]), d2 = centre(r3[2]) - centre(r3[1]);
    if ((d1 > 0 && d2 > 0) || (d1 < 0 && d2 < 0)) for (let k = 0; k < 3; k++) set(i + k, 'chordroll');
  }
  // anchor: one column on rows i, i+2, i+4 and not on i+1, i+3, while the rows between do not recur
  for (let i = 0; i + 4 < n; i++) {
    if (![1, 2, 3, 4].every((k) => fast(i + k))) continue;
    if (share1(rows[i + 1], rows[i + 3])) continue;
    for (const c of rows[i]) {
      if (rows[i + 2].includes(c) && rows[i + 4].includes(c) && !rows[i + 1].includes(c) && !rows[i + 3].includes(c)) {
        for (let k = 0; k < 5; k++) set(i + k, 'anchor');
        break;
      }
    }
  }
  const out: Shape[] = labels.map((l, i) => l ?? (rows[i].length > 1 ? 'chordstream' : 'stream'));

  // dimensions
  const mid = (K - 1) / 2;
  let move = 0, turns = 0, lastDir = 0, moves = 0, two = 0, alt = 0, altN = 0, chords = 0, adj = 0, sym = 0, jacks = 0, rep = 0, graces = 0;
  const colUse = new Array(K).fill(0);
  const snaps = { '1/1': 0, '1/2': 0, '1/4': 0, '1/3-1/6': 0, '1/8': 0, other: 0 };
  const recent: string[] = [];
  rows.forEach((r, i) => {
    for (const c of r) colUse[c]++;
    const hands = new Set(r.map((c) => handOf(c, K)).filter((h) => h !== -1));
    if (r.some((c) => c < mid) && r.some((c) => c > mid)) two++;
    if (r.length > 1) {
      chords++;
      if (r[r.length - 1] - r[0] === r.length - 1) adj++;
      if (r.every((c) => r.includes(K - 1 - c))) sym++;
    }
    if (i > 0) {
      const d = centre(r) - centre(rows[i - 1]);
      move += Math.abs(d) / Math.max(1, K - 1); moves++;
      const dir = Math.sign(d); if (dir && lastDir && dir !== lastDir) turns++; if (dir) lastDir = dir;
      if (r.some((c) => rows[i - 1].includes(c))) jacks++;
      const ph = new Set(rows[i - 1].map((c) => handOf(c, K)).filter((h) => h !== -1));
      if (hands.size === 1 && ph.size === 1) { altN++; if ([...hands][0] !== [...ph][0]) alt++; }
      if (times[i] - times[i - 1] <= beatAt(times[i]) / 16 + 1) graces++;
    }
    const key = r.join(',');
    if (recent.includes(key)) rep++;
    recent.push(key); if (recent.length > 16) recent.shift();
    // snap of the row against its red line
    const red = redLineAt(map, times[i]);
    const b = red ? (times[i] - red.time) / red.beatLength : 0, f = b - Math.floor(b + 1e-6);
    const on = (d: number) => Math.abs(f * d - Math.round(f * d)) * (red ? red.beatLength / d : 500) < 3;
    if (on(1)) snaps['1/1']++; else if (on(2)) snaps['1/2']++; else if (on(4)) snaps['1/4']++; else if (on(3) || on(6)) snaps['1/3-1/6']++; else if (on(8)) snaps['1/8']++; else snaps.other++;
  });
  const total = colUse.reduce((a, b) => a + b, 0) || 1;
  const entropy = -colUse.reduce((s, c) => (c ? s + (c / total) * Math.log(c / total) : s), 0);
  const share = Object.fromEntries(SHAPES.map((s) => [s, 0])) as Record<Shape, number>;
  for (const l of out) share[l] += 1 / Math.max(1, n);
  const per = (x: number, d: number) => (d ? x / d : 0);
  return {
    keys: K, labels: out, times, share,
    dims: {
      movement: per(move, moves), turns: per(turns, moves), twoHands: per(two, n), handAlternation: per(alt, altN),
      adjacentChords: per(adj, chords), symmetricChords: per(sym, chords), jacks: per(jacks, Math.max(0, n - 1)),
      columnBalance: K > 1 ? entropy / Math.log(K) : 1, repeatedShapes: per(rep, n), graces: per(graces, Math.max(0, n - 1)),
      snaps: Object.fromEntries(Object.entries(snaps).map(([k, v]) => [k, per(v, n)])) as ShapeDimensions['snaps'],
      notesPerRow: per(map.notes.length, n),
    },
  };
}

/** the shapes a mix target is made of (what the generator can make and this analysis can see) */
export const MIX_SHAPES = ['stream', 'chordstream', 'roll', 'chordroll', 'trill', 'jumptrill', 'splittrill', 'bracket', 'anchor', 'chordjack'] as const satisfies readonly Shape[];
export type MixShape = (typeof MIX_SHAPES)[number];
export type ShapeMix = Record<MixShape, number>;

/** a chart's shape shares as a mix (MIX_SHAPES only, summing to 1; jacks count as chordjack) */
export function shapeMixOf(share: Record<Shape, number>): ShapeMix {
  const v = MIX_SHAPES.map((s) => (share[s] ?? 0) + (s === 'chordjack' ? share.jack ?? 0 : 0));
  const t = v.reduce((a, b) => a + b, 0) || 1;
  return Object.fromEntries(MIX_SHAPES.map((s, i) => [s, v[i] / t])) as ShapeMix;
}

export interface ShapeDefault {
  mix: ShapeMix;
  /** the key count and star range the numbers come from */
  fromKeys: number;
  range: string;
  /** true when no ranked charts of this key count were measured (nearest key count used) */
  transferred: boolean;
}

const rangeName = (b: number) => (b + 1 < SHAPE_STAR_BINS.length ? `${SHAPE_STAR_BINS[b]}–${SHAPE_STAR_BINS[b + 1]}★` : `${SHAPE_STAR_BINS[b]}★+`);

/** ranked charts' shape mix for these keys and stars (nearest key count and star range with data) */
export function rankedShapeDefault(keys: number, stars: number): ShapeDefault | null {
  const rows = Object.keys(RANKED_SHAPE_MIX).map((k) => k.split('|').map(Number));
  if (!rows.length) return null;
  let want = 0;
  for (let i = 0; i < SHAPE_STAR_BINS.length; i++) if (stars >= SHAPE_STAR_BINS[i]) want = i;
  const haveKeys = [...new Set(rows.map((r) => r[0]))];
  // the nearest key count; of two equally near, the one with data at these stars, then the wider one
  const hasBin = (k: number) => rows.some((r) => r[0] === k && r[1] === want);
  const k = [...haveKeys].sort((a, b) => Math.abs(a - keys) - Math.abs(b - keys) || Number(hasBin(b)) - Number(hasBin(a)) || b - a)[0];
  const b = rows.filter((r) => r[0] === k).map((r) => r[1]).sort((x, y) => Math.abs(x - want) - Math.abs(y - want) || y - x)[0];
  const v = RANKED_SHAPE_MIX[`${k}|${b}`];
  return { mix: Object.fromEntries(MIX_SHAPES.map((s, i) => [s, v[i]])) as ShapeMix, fromKeys: k, range: rangeName(b), transferred: k !== keys };
}

/** a mix as shares summing to 1 */
export function normalizeMix(m: Partial<ShapeMix>): ShapeMix {
  const t = MIX_SHAPES.reduce((s, k) => s + Math.max(0, m[k] ?? 0), 0) || 1;
  return Object.fromEntries(MIX_SHAPES.map((k) => [k, Math.max(0, m[k] ?? 0) / t])) as ShapeMix;
}

/** Total variation from a normalized target. A chart with no classified shapes has no mix. */
export function shapeMixDistance(map: Beatmap, target: ShapeMix): number | undefined {
  const mix = shapeMixOf(analyzeShapes(map).share);
  if (!MIX_SHAPES.some((k) => mix[k] > 0)) return undefined;
  return MIX_SHAPES.reduce((sum, k) => sum + Math.abs(mix[k] - target[k]), 0) / 2;
}
