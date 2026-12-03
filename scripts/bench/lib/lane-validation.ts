import { rng } from '../../../src/core/rng';

/** Zero is an explicit candidate: fitting is allowed to keep the shipped prior. */
export const LANE_FIT_SHARES = [0, 0.25, 0.5, 0.75, 1] as const;

export interface LaneValidationFold {
  rows: number;
  /** Summed transition NLL, in LANE_FIT_SHARES order, before division by rows. */
  losses: readonly number[];
}

export function validateLaneWeights(value: unknown, size: number, label: string): asserts value is number[] {
  if (!Array.isArray(value) || value.length !== size || !value.every((weight) => typeof weight === 'number' && Number.isFinite(weight))) {
    throw new Error(`Invalid ${label}: expected ${size} finite weights`);
  }
}

export function blendLaneWeights(prior: number[], fit: number[], share: number): number[] {
  validateLaneWeights(prior, fit.length, 'prior weights');
  validateLaneWeights(fit, prior.length, 'fitted weights');
  if (!Number.isFinite(share) || share < 0 || share > 1) throw new Error('Lane fit share must be between zero and one');
  // Preserve the prior exactly, including its precision, when it wins validation.
  if (share === 0) return [...prior];
  const weights = prior.map((weight, i) => (1 - share) * weight + share * fit[i]);
  validateLaneWeights(weights, prior.length, 'blended weights');
  return weights;
}

/** Inner folds score the same precision that will be written to the model file. */
export function laneCandidateWeights(prior: number[], fit: number[], share: number): number[] {
  const weights = blendLaneWeights(prior, fit, share);
  return share === 0 ? weights : weights.map((weight) => +weight.toFixed(4));
}

/** Select using inner validation only. Outer held-out losses must never be passed here. */
export function selectLaneShare(folds: readonly LaneValidationFold[]) {
  if (!folds.length) throw new Error('Lane fitting needs at least one non-empty validation fold');
  const losses: number[] = LANE_FIT_SHARES.map(() => 0);
  let rows = 0;
  for (const [foldIndex, fold] of folds.entries()) {
    if (!Number.isSafeInteger(fold.rows) || fold.rows <= 0) throw new Error(`Invalid transition count in validation fold ${foldIndex}`);
    if (fold.losses.length !== losses.length) throw new Error(`Missing share losses in validation fold ${foldIndex}`);
    for (let i = 0; i < losses.length; i++) {
      const loss = fold.losses[i];
      if (!Number.isFinite(loss) || loss < 0) throw new Error(`Non-finite or negative validation loss in fold ${foldIndex}, share ${LANE_FIT_SHARES[i]}`);
      losses[i] += loss;
      if (!Number.isFinite(losses[i])) throw new Error('Validation loss overflow');
    }
    rows += fold.rows;
    if (!Number.isSafeInteger(rows)) throw new Error('Validation transition count overflow');
  }
  const candidates = losses.map((loss, i) => ({ share: LANE_FIT_SHARES[i], nll: loss / rows }));
  let best = candidates[0];
  for (const candidate of candidates.slice(1)) {
    // Treat round-off as a tie; ties prefer the smaller change to the prior.
    const tolerance = 1e-12 * Math.max(1, Math.abs(best.nll), Math.abs(candidate.nll));
    if (candidate.nll < best.nll - tolerance) best = candidate;
  }
  return { selectedShare: best.share, folds: folds.length, rows, candidates };
}

export interface PairedLaneSong {
  audioHash: string;
  mapperId: number;
  priorNll: number;
  selectedNll: number;
}

/** Descriptive outer-holdout evidence; never used to select the weights. */
export function summarizePairedLaneSongs(songs: readonly PairedLaneSong[], seed = 1729) {
  if (!songs.length) throw new Error('Paired lane reporting needs at least one held-out song');
  if (!Number.isSafeInteger(seed)) throw new Error('Bootstrap seed must be a finite integer');
  const seen = new Set<string>();
  const groups = new Map<number, { mean: number; songs: number }>();
  const deltas: number[] = [];
  for (const song of songs) {
    if (!song.audioHash || seen.has(song.audioHash)) throw new Error('Held-out song hashes must be non-empty and unique');
    if (!Number.isSafeInteger(song.mapperId) || song.mapperId <= 0) throw new Error('Held-out mapper IDs must be positive integers');
    if (![song.priorNll, song.selectedNll].every((loss) => Number.isFinite(loss) && loss >= 0)) throw new Error('Held-out song losses must be finite and non-negative');
    seen.add(song.audioHash);
    const delta = song.selectedNll - song.priorNll;
    deltas.push(delta);
    const group = groups.get(song.mapperId) ?? { mean: 0, songs: 0 };
    group.mean = group.mean * (group.songs / (group.songs + 1)) + delta / (group.songs + 1);
    group.songs++;
    groups.set(song.mapperId, group);
  }
  const clusters = [...groups.values()];
  const meanSongDeltaNll = deltas.reduce((sum, delta) => sum + delta / deltas.length, 0);
  const bootstrapSamples = clusters.length < 2 ? 0 : 2000;
  let bootstrapCi95: [number, number] | null = null;
  if (bootstrapSamples) {
    // Songs from the same mapper may be correlated: resample whole mapper groups,
    // not transitions, and retain equal song weighting within each draw.
    const rand = rng(seed), draws: number[] = [];
    for (let i = 0; i < bootstrapSamples; i++) {
      let mean = 0, count = 0;
      for (let j = 0; j < clusters.length; j++) {
        const cluster = clusters[Math.floor(rand() * clusters.length)];
        mean = mean * (count / (count + cluster.songs)) + cluster.mean * (cluster.songs / (count + cluster.songs));
        count += cluster.songs;
      }
      draws.push(mean);
    }
    draws.sort((a, b) => a - b);
    const quantile = (p: number) => {
      const index = (draws.length - 1) * p, lower = Math.floor(index);
      const fraction = index - lower;
      return draws[lower] * (1 - fraction) + draws[Math.ceil(index)] * fraction;
    };
    bootstrapCi95 = [quantile(0.025), quantile(0.975)];
  }
  return {
    songs: songs.length,
    mappers: groups.size,
    meanSongDeltaNll,
    improvedSongs: deltas.filter((delta) => delta < 0).length,
    worsenedSongs: deltas.filter((delta) => delta > 0).length,
    unchangedSongs: deltas.filter((delta) => delta === 0).length,
    bootstrapUnit: 'mapper' as const,
    bootstrapSamples,
    bootstrapSeed: seed,
    bootstrapCi95,
  };
}
