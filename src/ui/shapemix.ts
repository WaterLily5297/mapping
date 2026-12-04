/**
 * Shape mix panel helpers (Generate screen): the ranked default for a key count and star level, and
 * the closest AI style tags for a mix (the AI engine has no shape controls of its own).
 */
import { normalizeMix, type ShapeMix, type MixShape } from '../analysis/shapes';
export { rankedShapeDefault, normalizeMix, type ShapeDefault } from '../analysis/shapes';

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
