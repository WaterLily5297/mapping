/**
 * Shape mix panel helpers (Generate screen): the ranked default for a key count and star level, and
 * the closest AI style tags for a mix (the AI engine has no shape controls of its own).
 */
import { MIX_SHAPES, type ShapeMix, type MixShape } from '../analysis/shapes';
import { RANKED_SHAPE_MIX, SHAPE_STAR_BINS } from '../analysis/shapedefaults';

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

/**
 * The AI's style tags closest to a mix: a group of shapes asked for clearly more than ranked charts
 * use (1.5x and at least 20% of the chart) becomes a wanted tag, clearly less (under 40% of ranked,
 * where ranked has at least 10%) an avoided one. Loose by nature: the model reads tags its own way.
 */
export function mixToAiTags(mix: Partial<ShapeMix>, ranked: ShapeMix, keys: number): { want: string[]; avoid: string[] } {
  const m = normalizeMix(mix);
  const groups: { tag: string; shapes: MixShape[] }[] = [
    { tag: 'style/chordjack', shapes: ['chordjack'] },
    { tag: 'skillset/streams', shapes: ['stream', 'roll', 'trill'] },
    { tag: keys === 4 ? 'style/jumpstream' : 'style/chordstream', shapes: ['chordstream'] },
    { tag: 'skillset/tech', shapes: ['jumptrill', 'splittrill', 'bracket', 'anchor', 'chordroll'] },
  ];
  const want: string[] = [], avoid: string[] = [];
  for (const g of groups) {
    const a = g.shapes.reduce((s, k) => s + m[k], 0), r = g.shapes.reduce((s, k) => s + ranked[k], 0);
    if (a >= Math.max(0.2, 1.5 * r)) want.push(g.tag);
    else if (r >= 0.1 && a <= 0.4 * r) avoid.push(g.tag);
  }
  return { want, avoid };
}
