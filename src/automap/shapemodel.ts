/**
 * Shape model: per measure, the music -> the shares of shapes (analysis/shapes.ts MIX_SHAPES) a ranked
 * mapper writes there. Not trained yet (scripts/bench/train-shape-model.ts writes this file).
 */
export interface ShapeModel { keys: number[]; mean: number[]; std: number[]; w: number[][] }
export const SHAPE_MODEL: ShapeModel | null = null;

/** predicted shape shares (MIX_SHAPES order) for one measure's style features, or null without a model */
export function predictShapes(x: number[], keys: number, m: ShapeModel | null = SHAPE_MODEL): number[] | null {
  if (!m) return null;
  const kk = m.keys.reduce((best, k) => (Math.abs(k - keys) < Math.abs(best - keys) ? k : best), m.keys[0]);
  const f = [...x, ...m.keys.map((k) => (k === kk ? 1 : 0))].map((v, i) => (m.std[i] > 0 ? (v - m.mean[i]) / m.std[i] : v));
  const l = m.w.map((w) => w.reduce((acc, v, i) => acc + v * (f[i] ?? 0), 0));
  const mx = Math.max(...l), e = l.map((v) => Math.exp(v - mx)), t = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / t);
}
