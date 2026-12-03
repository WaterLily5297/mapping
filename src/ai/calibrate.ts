/**
 * Star calibration with a guard against over-processing the model's chart.
 *
 * The plain star fit (tools/difficultyfit.ts) aims at the exact target, so a V32 chart that is
 * 0.3★ off gets notes removed or added until it is within 0.1★ of the centre, even when the user
 * allowed ±0.25★. Here the fit aims only at the near edge of the user's tolerance band (the
 * smallest edit that satisfies it), and when that still needs more than `maxEditShare` of the notes
 * changed, it is done halfway and reported as partial instead of rewriting the model's rhythm.
 */
import type { Beatmap } from '../core/beatmap';
import { diagnoseAudioResiduals, type AudioResidualSource } from '../automap/inverseaudio';
import { starRating } from '../analysis/difficulty';
import { fitDifficulty, type FitOptions } from '../tools/difficultyfit';

/** at most this share of the model's notes is added or removed by the star fit */
export const MAX_FIT_EDIT_SHARE = 0.35;
/** the fit aims this far inside the tolerance band (as a share of the band), not at its edge */
export const BAND_MARGIN = 0.35;

export interface GuardedFitResult {
  map: Beatmap;
  stars: number;
  startStars: number;
  /** the star value the fit aimed at */
  aim: number;
  added: number;
  removed: number;
  /** the result is within target ± tolerance */
  reached: boolean;
  /** no edit was needed (already inside the band) */
  untouched: boolean;
  /** the edit was limited by maxEditShare */
  partial: boolean;
}

/** the star value to aim at: the near side of the band [target - tol, target + tol], a little inside */
export function fitAim(start: number, target: number, tolerance: number): number {
  const tol = Math.max(0, tolerance);
  if (Math.abs(start - target) <= tol) return start;
  const inset = tol * (1 - BAND_MARGIN);
  return start > target ? target + inset : target - inset;
}

export function guardedFitDifficulty(map: Beatmap, target: number, o: FitOptions & { tolerance?: number; maxEditShare?: number; startStars?: number; audio?: AudioResidualSource } = {}): GuardedFitResult {
  const tol = Math.max(0.02, o.tolerance ?? 0.1);
  const start = o.startStars ?? starRating(map).stars;
  const aim = fitAim(start, target, tol);
  const base = { startStars: start, aim };
  if (aim === start || !map.notes.length) {
    return { ...base, map, stars: start, added: 0, removed: 0, reached: Math.abs(start - target) <= tol, untouched: true, partial: false };
  }
  const fitTol = Math.max(0.03, tol * BAND_MARGIN * 0.5);
  const cap = Math.max(1, Math.round(map.notes.length * (o.maxEditShare ?? MAX_FIT_EDIT_SHARE)));
  const fitOpts = { ...o, tolerance: fitTol, audioResiduals: o.audio ? diagnoseAudioResiduals(map, o.audio) : o.audioResiduals };
  let f = fitDifficulty(map, aim, fitOpts);
  let partial = false;
  if (f.added + f.removed > cap) {
    // halfway: keep most of the model's rhythm, report the gap instead of erasing it
    const half = start + (aim - start) / 2;
    const g = fitDifficulty(map, half, fitOpts);
    if (g.added + g.removed <= f.added + f.removed) { f = g; partial = true; }
  }
  return { ...base, map: f.map, stars: f.stars, added: f.added, removed: f.removed, reached: Math.abs(f.stars - target) <= tol, untouched: false, partial };
}
