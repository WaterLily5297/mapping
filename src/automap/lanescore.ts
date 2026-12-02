/** Mirror-symmetric lane features shared by the human-ranked trainer and the arranger (2K..18K). */
export interface RowGeometry {
  centre: number;
  size: number;
  span: number;
  hand: number;
  split: number;
  adjacent: number;
}

const geometry = new Map<number, RowGeometry[]>();

export function rowGeometry(keys: number, mask: number): RowGeometry {
  const middle = (keys - 1) / 2;
  const lanes: number[] = [];
  for (let i = 0; i < keys; i++) if (mask & (1 << i)) lanes.push(i);
  let left: boolean;
  let right: boolean;
  if (keys > 10) {
    // 2-player 4-hand coop (P1: 0..pSplit-1, P2: pSplit..keys-1): treat P1-L/P2-L as left hands, P1-R/P2-R as right hands
    const pSplit = Math.floor(keys / 2);
    const p1Mid = Math.floor(pSplit / 2);
    const p2Mid = pSplit + Math.floor((keys - pSplit) / 2);
    left = lanes.some((i) => i < p1Mid || (i >= pSplit && i < p2Mid));
    right = lanes.some((i) => (i >= p1Mid && i < pSplit) || i >= p2Mid);
  } else {
    left = lanes.some((i) => i < middle);
    right = lanes.some((i) => i > middle);
  }
  let adj = 0;
  for (const i of lanes) if (mask & (1 << (i + 1))) adj++;
  return {
    centre: lanes.length ? lanes.reduce((sum, i) => sum + i, 0) / lanes.length : middle,
    size: lanes.length,
    span: lanes.length && keys > 1 ? (lanes[lanes.length - 1] - lanes[0]) / (keys - 1) : 0,
    hand: Number(right) - Number(left),
    split: Number(left && right),
    adjacent: adj / Math.max(1, lanes.length - 1),
  };
}

export function laneGeometry(keys: number): RowGeometry[] {
  const cached = geometry.get(keys);
  if (cached) return cached;
  const rows = Array.from({ length: 1 << keys }, (_, mask) => rowGeometry(keys, mask));
  geometry.set(keys, rows);
  return rows;
}

export const laneGap = (ms: number) => ms <= 90 ? 75 : ms <= 150 ? 120 : ms <= 240 ? 195 : ms <= 400 ? 320 : 550;

export function laneFeatures(keys: number, previous: number, next: number, gap: number): number[] {
  const useTable = keys <= 10;
  const rows = useTable ? laneGeometry(keys) : null;
  const a = rows ? rows[previous] : rowGeometry(keys, previous);
  const b = rows ? rows[next] : rowGeometry(keys, next);
  const overlapSize = rows ? rows[previous & next].size : rowGeometry(keys, previous & next).size;
  const denom = Math.max(1, keys - 1);
  const travel = Math.abs(b.centre - a.centre) / denom;
  const shared = overlapSize / Math.max(1, Math.min(a.size, b.size));
  const sameHand = Number(a.hand !== 0 && a.hand === b.hand), fast = 120 / (120 + gap);
  return [travel, travel ** 2, travel * fast, shared, shared * fast, sameHand, sameHand * fast, b.span, b.split, b.adjacent];
}

export const laneScore = (features: readonly number[], weights: readonly number[]) => features.reduce((s, x, i) => s + x * weights[i], 0);
