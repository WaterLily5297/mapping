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

export type SectionSvPreset = 'subtle-dynamics' | 'climax-lift' | 'drop-breath';

export type SvSectionInput =
  | { startMs: number; endMs: number; mood: string }
  | { t0: number; t1: number; mood: string };

const secBounds = (s: SvSectionInput): [number, number] =>
  'startMs' in s ? [s.startMs, s.endMs] : [s.t0, s.t1];

/**
 * Apply a restrained, Ranked-readable SV dynamics curve driven by Audio Intelligence sections.
 * Touches only green lines; leaves red lines and notes completely intact (one undoable commit).
 */
export function applySectionSvTemplate(
  map: Beatmap,
  sections: readonly SvSectionInput[],
  preset: SectionSvPreset = 'subtle-dynamics',
): { map: Beatmap; added: number } {
  if (!sections.length) return { map, added: 0 };
  const [firstStart] = secBounds(sections[0]);
  const [, lastEnd] = secBounds(sections[sections.length - 1]);
  const tStart = Math.max(0, Math.round(firstStart));
  const tEnd = Math.round(lastEnd);
  let next = removeSvIn(map, tStart, tEnd);
  let added = 0;

  const multFor = (mood: string): number => {
    const m = mood.toLowerCase();
    if (preset === 'climax-lift') {
      if (m.includes('climax')) return 1.12;
      if (m.includes('build')) return 1.04;
      if (m.includes('calm') || m.includes('break')) return 0.94;
      return 1.0;
    }
    if (preset === 'drop-breath') {
      if (m.includes('climax')) return 1.1;
      if (m.includes('build')) return 0.95;
      if (m.includes('calm') || m.includes('break')) return 0.88;
      return 1.0;
    }
    // subtle-dynamics (default Ranked-safe ±8%)
    if (m.includes('climax')) return 1.08;
    if (m.includes('build')) return 1.02;
    if (m.includes('calm') || m.includes('break')) return 0.92;
    return 1.0;
  };

  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const [raw0, raw1] = secBounds(s);
    const s0 = Math.max(0, Math.round(raw0));
    const s1 = Math.max(s0 + 1, Math.round(raw1));
    const m = s.mood.toLowerCase();
    const nextMood = sections[i + 1]?.mood.toLowerCase() ?? '';

    if (m.includes('build') && nextMood.includes('climax') && s1 - s0 >= 1500) {
      const rampStart = preset === 'drop-breath' ? 0.92 : 0.96;
      const rampEnd = preset === 'climax-lift' ? 1.12 : 1.08;
      const beforeCount = svPoints(next).length;
      next = svRamp(next, s0, s1, rampStart, rampEnd, 1, 'ease');
      added += Math.max(0, svPoints(next).length - beforeCount);
    } else if (preset === 'drop-breath' && m.includes('climax') && s1 - s0 >= 1200) {
      // Brief 1-beat emphasis punch at the drop downbeat, then settle to climax cruise
      const red = redLineAt(next, s0);
      const beatMs = red?.beatLength ?? 400;
      next = setSvAt(next, s0, 1.18);
      next = setSvAt(next, Math.min(s1, Math.round(s0 + beatMs)), 1.08);
      added += 2;
    } else {
      next = setSvAt(next, s0, multFor(s.mood));
      added += 1;
    }
  }
  // Reset cleanly to 1.0x after the final section
  next = setSvAt(next, tEnd, 1.0);
  added += 1;
  return { map: next, added };
}
