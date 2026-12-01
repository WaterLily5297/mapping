/**
 * Scroll velocity (SV) edits for the Timing & SV tab. An SV point is an inherited ("green") timing
 * point: beatLength = -100 / multiplier. Every edit returns a new chart (one undoable step) and
 * touches only green lines; red lines and notes stay.
 */
import { type Beatmap, type TimingPoint, cloneBeatmap } from '../core/beatmap';
import { redLineAt, svAt } from '../core/timing';

export const SV_MIN = 0.01, SV_MAX = 10;
const clampSv = (x: number) => Math.max(SV_MIN, Math.min(SV_MAX, x));

export function svPoints(map: Beatmap): TimingPoint[] {
  return map.timingPoints.filter((p) => !p.uninherited).sort((a, b) => a.time - b.time);
}

function green(map: Beatmap, t: number, x: number): TimingPoint {
  const r = redLineAt(map, t);
  return { time: Math.round(t), beatLength: -100 / clampSv(x), meter: r?.meter ?? 4, sampleSet: r?.sampleSet ?? 0, sampleIndex: r?.sampleIndex ?? 0, volume: r?.volume ?? 100, uninherited: false, effects: r?.effects ?? 0 };
}
const sorted = (pts: TimingPoint[]) => pts.sort((a, b) => a.time - b.time || Number(b.uninherited) - Number(a.uninherited));

/** set the multiplier from t on (replaces a green line at the same ms) */
export function setSvAt(map: Beatmap, t: number, x: number): Beatmap {
  const next = cloneBeatmap(map);
  next.timingPoints = sorted([...next.timingPoints.filter((p) => p.uninherited || Math.round(p.time) !== Math.round(t)), green(map, t, x)]);
  return next;
}

/** remove the green lines from t0 to t1 (inclusive) */
export function removeSvIn(map: Beatmap, t0: number, t1: number): Beatmap {
  const next = cloneBeatmap(map);
  next.timingPoints = next.timingPoints.filter((p) => p.uninherited || p.time < t0 || p.time > t1);
  return next;
}

/**
 * A ramp: green lines on every 1/divisor tick from t0 to t1, the multiplier moving from x0 to x1
 * (linearly, or 'ease' for a smooth start and end), and back to what was in force at t1 after it.
 * Green lines already in the range are replaced.
 */
export function svRamp(map: Beatmap, t0: number, t1: number, x0: number, x1: number, divisor = 1, shape: 'linear' | 'ease' = 'linear'): Beatmap {
  if (t1 <= t0) return map;
  const after = svAt(map, t1 + 1);
  let next = removeSvIn(map, t0, t1);
  const pts: TimingPoint[] = [];
  let t = t0;
  while (t < t1 - 0.5) {
    const r = redLineAt(map, t);
    const step = (r?.beatLength ?? 500) / divisor;
    const f = (t - t0) / (t1 - t0), g = shape === 'ease' ? 0.5 - 0.5 * Math.cos(Math.PI * f) : f;
    pts.push(green(map, t, x0 + (x1 - x0) * g));
    t += step;
  }
  pts.push(green(map, t1, after));
  next = cloneBeatmap(next);
  next.timingPoints = sorted([...next.timingPoints, ...pts]);
  return next;
}

/** the SV curve between two times, for drawing: [time, multiplier] at each change */
export function svCurve(map: Beatmap, t0: number, t1: number): [number, number][] {
  const out: [number, number][] = [[t0, svAt(map, t0)]];
  for (const p of svPoints(map)) if (p.time > t0 && p.time <= t1) out.push([p.time, svAt(map, p.time)]);
  return out;
}
