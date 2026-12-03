/**
 * Star calibration with a guard against over-processing the model's chart.
 *
 * The plain star fit (tools/difficultyfit.ts) aims at the exact target, so a V32 chart that is
 * 0.3★ off gets notes removed or added until it is within 0.1★ of the centre, even when the user
 * allowed ±0.25★. Here the fit aims only at the near edge of the user's tolerance band (the
 * smallest edit that satisfies it). Every search is limited to `maxEditShare` of the original notes.
 * When that cannot reach the target, a bounded halfway fit may keep more of the original rhythm;
 * the remaining gap is reported as partial.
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

export function guardedFitDifficulty(map: Beatmap, target: number, o: FitOptions & {
  /** Share of original notes that may change, clamped to [0, 1]. Negative/non-finite values allow no edits. */
  maxEditShare?: number;
  startStars?: number;
  audio?: AudioResidualSource;
} = {}): GuardedFitResult {
  const tol = Math.max(0.02, o.tolerance ?? 0.1);
  const start = o.startStars ?? starRating(map).stars;
  const aim = fitAim(start, target, tol);
  const base = { startStars: start, aim };
  if (aim === start || !map.notes.length) {
    return { ...base, map, stars: start, added: 0, removed: 0, reached: Math.abs(start - target) <= tol, untouched: true, partial: false };
  }
  const fitTol = Math.max(0.03, tol * BAND_MARGIN * 0.5);
  const requestedShare = o.maxEditShare ?? MAX_FIT_EDIT_SHARE;
  const share = Number.isFinite(requestedShare) ? Math.max(0, Math.min(1, requestedShare)) : 0;
  const cap = Math.floor(map.notes.length * share);
  const maxEdits = o.maxEdits === undefined ? cap
    : Number.isFinite(o.maxEdits) ? Math.max(0, Math.min(cap, Math.floor(o.maxEdits))) : 0;
  if (maxEdits === 0) {
    return { ...base, map, stars: start, added: 0, removed: 0, reached: false, untouched: false, partial: true };
  }
  const fitOpts = {
    ...o, tolerance: fitTol, maxEdits,
    audioResiduals: o.audio ? diagnoseAudioResiduals(map, o.audio) : o.audioResiduals,
  };
  let f = fitDifficulty(map, aim, fitOpts);
  const budgetLimited = f.budgetLimited;
  if (budgetLimited && Math.abs(f.stars - target) > tol) {
    // Preserve the conservative partial-fit behavior, with the same hard cap on this second search.
    const half = fitDifficulty(map, start + (aim - start) / 2, fitOpts);
    if (half.added + half.removed < f.added + f.removed) f = half;
  }
  const reached = Math.abs(f.stars - target) <= tol;
  return { ...base, map: f.map, stars: f.stars, added: f.added, removed: f.removed, reached, untouched: false, partial: budgetLimited && !reached };
}
