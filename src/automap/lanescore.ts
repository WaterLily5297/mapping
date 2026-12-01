/** Mirror-symmetric lane features shared by the human-ranked trainer and the arranger. */
const geometry = new Map<number, { centre: number; size: number; span: number; hand: number; split: number; adjacent: number }[]>();

export function laneGeometry(keys: number) {
  const cached = geometry.get(keys);
  if (cached) return cached;
  const middle = (keys - 1) / 2;
  const rows = Array.from({ length: 1 << keys }, (_, mask) => {
    const lanes = Array.from({ length: keys }, (_, i) => i).filter((i) => mask & (1 << i));
    const left = lanes.some((i) => i < middle), right = lanes.some((i) => i > middle);
    return {
      centre: lanes.length ? lanes.reduce((sum, i) => sum + i, 0) / lanes.length : middle,
      size: lanes.length,
      span: lanes.length ? (lanes[lanes.length - 1] - lanes[0]) / (keys - 1) : 0,
      hand: Number(right) - Number(left), split: Number(left && right),
      adjacent: lanes.filter((i) => mask & (1 << (i + 1))).length / Math.max(1, lanes.length - 1),
    };
  });
  geometry.set(keys, rows);
  return rows;
}

export const laneGap = (ms: number) => ms <= 90 ? 75 : ms <= 150 ? 120 : ms <= 240 ? 195 : ms <= 400 ? 320 : 550;

export function laneFeatures(keys: number, previous: number, next: number, gap: number): number[] {
  const rows = laneGeometry(keys), a = rows[previous], b = rows[next];
  const travel = Math.abs(b.centre - a.centre) / (keys - 1);
  const shared = rows[previous & next].size / Math.max(1, Math.min(a.size, b.size));
  const sameHand = Number(a.hand !== 0 && a.hand === b.hand), fast = 120 / (120 + gap);
  return [travel, travel ** 2, travel * fast, shared, shared * fast, sameHand, sameHand * fast, b.span, b.split, b.adjacent];
}

export const laneScore = (features: readonly number[], weights: readonly number[]) => features.reduce((s, x, i) => s + x * weights[i], 0);
