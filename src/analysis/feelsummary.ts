/**
 * Read-only Feel-Scoring summary for the Editor and the non-strict generators.
 *
 * This is a thin, side-effect-free view over `scoreFeel` (src/analysis/feelmodel.ts) with the shipped
 * `FeelModelParams`. It never changes a chart and is never used to choose, rank, filter or edit notes:
 * generators call it only after their output is final, and Strict Vibe Mapping (src/vibe/*) does not
 * use it at all. Keeping the summary separate keeps the "display only" contract easy to audit and test.
 */
import type { Beatmap } from '../core/beatmap';
import {
  scoreFeel,
  DEFAULT_FEEL_PARAMS,
  type FeelHotspot,
  type FeelModelParams,
  type FeelSubScores,
} from './feelmodel';

export interface FeelSummaryWindow {
  t0: number;
  t1: number;
  score: number;
}

export interface FeelSummary {
  /** overall 0..100 (higher = cleaner biomechanical flow); 50 when there are fewer than two rows */
  score: number;
  band: FeelBand;
  subScores: FeelSubScores;
  keys: number;
  keyTightness: number;
  notes: number;
  /** local 0..100 scores over the chart in fixed windows, for timelines and the editor overview */
  windows: FeelSummaryWindow[];
  /** the most severe spots first */
  hotspots: FeelHotspot[];
  /** which parameter vector produced the numbers (from the shipped feel-params.json) */
  model: { version: number; method: string; seed: number; valAuc: number };
  /** always true: the summary is for display and never feeds back into generation */
  readOnly: true;
}

export type FeelBand = 'smooth' | 'fair' | 'awkward' | 'rough';

/** Display band for a 0..100 feel score. */
export function feelBand(score: number): FeelBand {
  if (!Number.isFinite(score)) return 'fair';
  if (score >= 75) return 'smooth';
  if (score >= 55) return 'fair';
  if (score >= 35) return 'awkward';
  return 'rough';
}

/** Colour for a 0..100 feel score (green → amber → red), as an `rgb()` string. */
export function feelColor(score: number): string {
  const s = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) / 100 : 0.5;
  // red (241,108,108) at 0, amber (240,196,110) at 0.5, green (143,214,164) at 1
  const lerp = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);
  if (s < 0.5) {
    const t = s / 0.5;
    return `rgb(${lerp(241, 240, t)},${lerp(108, 196, t)},${lerp(108, 110, t)})`;
  }
  const t = (s - 0.5) / 0.5;
  return `rgb(${lerp(240, 143, t)},${lerp(196, 214, t)},${lerp(110, 164, t)})`;
}

export const HOTSPOT_LABEL: Record<FeelHotspot['kind'], string> = {
  'micro-jack': 'micro-jack',
  'hand-overload': 'hand overload',
  'ln-independence': 'LN independence',
  'awkward-stretch': 'awkward stretch',
  'fatigue-spike': 'fatigue spike',
};

export interface FeelSummaryOptions {
  lo?: number;
  hi?: number;
  windowMs?: number;
  maxHotspots?: number;
  params?: FeelModelParams;
}

/**
 * Score a chart for display. Pure: the input map is not modified (callers may verify this with
 * `writeOsu` before and after; the tests do).
 */
export function feelSummary(map: Beatmap, opts: FeelSummaryOptions = {}): FeelSummary {
  const params = opts.params ?? DEFAULT_FEEL_PARAMS;
  const r = scoreFeel(map, { lo: opts.lo, hi: opts.hi, windowMs: opts.windowMs ?? 2000, params });
  const max = Math.max(0, opts.maxHotspots ?? 8);
  return {
    score: r.score,
    band: feelBand(r.score),
    subScores: r.subScores,
    keys: r.keys,
    keyTightness: r.keyTightness,
    notes: r.notes,
    windows: r.windows.map((w) => ({ t0: w.t0Ms, t1: w.t1Ms, score: w.score })),
    hotspots: r.hotspots.slice(0, max),
    model: {
      version: params.version,
      method: params.provenance?.method ?? 'unknown',
      seed: params.provenance?.seed ?? 0,
      valAuc: params.provenance?.valAuc ?? 0,
    },
    readOnly: true,
  };
}

/** One console line for CLI generator output. */
export function feelLine(s: FeelSummary): string {
  const ss = s.subScores;
  const top = s.hotspots[0];
  return `feel      ${s.score.toFixed(1)}/100 (${s.band}) | flow ${ss.flow} jack ${ss.jackComfort} balance ${ss.handBalance} LN ${ss.lnIndependence}`
    + (top ? ` | worst: ${HOTSPOT_LABEL[top.kind]} at ${fmtMs(top.timeMs)}` : '')
    + '  [read-only, does not change the chart]';
}

function fmtMs(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`;
}
