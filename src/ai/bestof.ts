import type { Beatmap } from '../core/beatmap';
import { LoopGuard } from '../core/guard';
import type { Analysis } from '../automap/analysis';
import { detectOnsets } from '../automap/analysis';
import type { AudioProfile } from '../automap/audiofeatures';
import { scoreInverseAudioFit } from '../automap/inverseaudio';
import { chartQuality } from '../automap/quality';
import { starRating } from '../analysis/difficulty';
import { analyzeKinematics } from '../analysis/kinematics';
import { MIX_SHAPES, normalizeMix, rankedShapeDefault, shapeMixDistance, type ShapeMix } from '../analysis/shapes';
import type { AiOptions, AiJob } from './mapperatorinator';
import type { AiPostOptions, SelectPenalties } from './postprocess';

/** seeds of the candidates are this far apart */
export const SEED_STEP = 7919;
/** hard ceiling on AI best-of-N candidates to prevent runaway loops / OOM */
export const MAX_AI_CANDIDATES = 16;
/** Untuned weights for candidate selection. */
export const SELECT_PENALTY_WEIGHTS = {
  fastJacks: 1,
  calmOverstuffed: 1,
  sameAudioCounts: 1,
  harmonicLnTails: 1,
  motifBars: 1,
  loopBars: 1,
  w_lm: 1,
  w_shape: 1,
} as const satisfies Record<keyof SelectPenalties | 'w_lm' | 'w_shape', number>;

function scorePenalties(penalties: SelectPenalties, notes: number): number {
  const keys = Object.keys(penalties) as (keyof SelectPenalties)[];
  return keys.reduce((sum, name) => sum + SELECT_PENALTY_WEIGHTS[name] * penalties[name], 0) / Math.max(1, notes);
}

/**
 * AI best of N: run the model N times with seeds spaced apart and keep the result with the best
 * quality score (the same score as Quick rules' best of N), taken on the raw AI output. Measured as
 * delivered, after the star adjustment (scripts/bench/seed-rerank.ts --fit), on held-out songs:
 * hard 4K best of 3: rhythm F1 0.933 -> 0.948, skill-mix distance 0.459 -> 0.328, fast jacks the
 * same; hard 7K best of 4: F1 0.914 -> 0.911, skill mix 0.167 -> 0.163, fast jacks 14.4 -> 11.7;
 * mid 7K best of 3: F1 0.912 -> 0.920. Each candidate is a full AI run, so it is opt-in. `start`
 * is called once per candidate, in turn.
 */
export async function aiBestOf<P extends { map: Beatmap; penalties?: SelectPenalties }>(n: number, opts: AiOptions, targetStars: number, o: {
  start: (opts: AiOptions) => Pick<AiJob, 'done'>; post: (osuText: string) => P;
  /** The song's analysis. Without it, rewrite mode makes one candidate. */
  analyze: () => Analysis | undefined;
  mode?: AiPostOptions['mode'];
  /** In select mode, score all original candidate texts together by mean relative surprisal. */
  critic?: (osuTexts: string[]) => Promise<number[]>;
  /** In select mode, compare the shape mix to the ranked mix for the target stars. */
  shapeDistance?: boolean;
  /** An explicit shape mix enables distance scoring with this target instead. */
  shapeMix?: Partial<ShapeMix>;
  log?: (line: string) => void; cancelled?: () => boolean;
  maxIterations?: number; maxMs?: number;
  /** Advanced Settings: an extra score added to each candidate's (0 … 1, the user's criteria) */
  extraScore?: (p: P) => number;
  /** Optional audio profile for implicit inverse envelope scoring */
  audioProfile?: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>;
  /** Optional time range when ranking single-section candidates */
  range?: { lo: number; hi: number };
}): Promise<{ best: P; scores: number[]; picked: number; all: P[] }> {
  const log = o.log ?? (() => {});
  const select = o.mode === 'select';
  let shapeTarget: ShapeMix | undefined;
  if (select && o.shapeMix != null) {
    const entries = Object.entries(o.shapeMix);
    const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
    if (!Number.isFinite(total) || total <= 0 || entries.some(([key, weight]) =>
      !(MIX_SHAPES as readonly string[]).includes(key) || !Number.isFinite(weight) || weight < 0)) {
      throw new Error('Shape mix requires known shapes with finite, nonnegative weights and a positive total.');
    }
    shapeTarget = normalizeMix(o.shapeMix);
    log('shape target: requested mix');
  } else if (select && o.shapeDistance) {
    const ranked = rankedShapeDefault(opts.keys, targetStars);
    if (ranked) {
      shapeTarget = normalizeMix(ranked.mix);
      log(`${ranked.transferred ? 'warning: ' : ''}shape target: ranked ${ranked.fromKeys}K ${ranked.range} for ${targetStars.toFixed(2)}★`);
    } else {
      log('warning: no ranked shape mix available');
    }
  }
  const limit = o.maxIterations ?? MAX_AI_CANDIDATES;
  if (select && (!Number.isSafeInteger(n) || n < 1 || n > limit)) {
    throw new Error(`Select mode requires a candidate count between 1 and ${limit} (received ${n}).`);
  }
  const cap = Math.max(1, Math.min(limit, Math.floor(n)));
  const an = cap > 1 || select ? o.analyze() : undefined;
  if (!an && !select) { const p = o.post((await o.start(opts).done).osuText); return { best: p, scores: [], picked: 0, all: [p] }; }
  if (!an) log('warning: audio analysis unavailable; scoring candidates without audio quality terms');
  if (select && opts.seed === undefined) log('seed 1 (default)');
  const base = opts.seed ?? (select ? 1 : Math.floor(Math.random() * 1e6));
  const onsets = an ? detectOnsets(an, 0.6) : undefined;
  const guard = new LoopGuard({ maxIterations: cap, maxMs: o.maxMs ?? 15 * 60_000 });
  const critic = select ? o.critic : undefined;
  const texts: string[] = [];
  const breakdowns: { quality: number; penalty: number; shape: number | undefined; extras: string }[] = [];
  let best: P | undefined, picked = 0;
  const scores: number[] = [], all: P[] = [];
  const logSelectScore = (k: number, { quality, penalty, shape, extras }: typeof breakdowns[number], lm?: number) => {
    const shapeTerm = shape?.toFixed(3) ?? (o.shapeDistance || o.shapeMix ? 'n/a' : 'off');
    log(`candidate ${k + 1}/${cap}: score ${scores[k].toFixed(2)} (chartQuality ${quality.toFixed(3)} / penalty ${penalty.toFixed(3)} / surprisal ${lm?.toFixed(3) ?? 'off'} / shape distance ${shapeTerm}, ${extras})`);
  };
  for (let k = 0; k < cap; k++) {
    if (o.cancelled?.()) throw new Error('cancelled');
    if (!guard.step()) {
      log(`${select ? 'warning: ' : ''}stopping early (${guard.state().stoppedBy}); returning best candidate so far`);
      break;
    }
    log(`candidate ${k + 1}/${cap}`);
    const res = await o.start({ ...opts, seed: base + k * SEED_STEP }).done;
    const p = o.post(res.osuText);
    const cq = an ? chartQuality(p.map, an, targetStars, { onsets }).total
      : p.map.notes.length ? Math.max(0, 1 - Math.abs(starRating(p.map).stars - targetStars) / 1.5) : 0;
    const kin = analyzeKinematics(p.map);
    // Combine audio-sync/star-fit quality with purely objective hand kinematics & 2K cyclic flow
    // (never imports standalone Feel-Scoring; keeps onset sync & star accuracy primary while favoring
    // cleaner, higher-flow, lower-squeeze candidates across 1K..18K).
    const extra = o.extraScore ? o.extraScore(p) : 0;
    const invBonus = o.audioProfile ? 0.006 * scoreInverseAudioFit(p.map, o.audioProfile, o.range).score : 0;
    const penalty = p.penalties ? scorePenalties(p.penalties, p.map.notes.length) : 0;
    const shape = shapeTarget ? shapeMixDistance(p.map, shapeTarget) : undefined;
    const q = cq + 0.01 * kin.kinematicsScore + 0.004 * kin.flowScore + invBonus + extra - penalty
      - SELECT_PENALTY_WEIGHTS.w_shape * (shape ?? 0);
    scores.push(q);
    all.push(p);
    const extras = `kin ${kin.kinematicsScore.toFixed(1)}, flow ${kin.flowScore.toFixed(1)}${o.extraScore ? `, advanced ${extra.toFixed(2)}` : ''}`;
    const breakdown = { quality: cq, penalty, shape, extras };
    if (critic) {
      texts.push(res.osuText);
      breakdowns.push(breakdown);
    } else if (select) {
      logSelectScore(k, breakdown);
    } else {
      log(`candidate ${k + 1}/${cap}: score ${q.toFixed(2)} (quality ${cq.toFixed(2)}${p.penalties ? `, penalty ${penalty.toFixed(3)}` : ''}, ${extras})`);
    }
    if (!best || q > scores[picked]) { best = p; picked = k; }
  }
  if (select && !best) throw new Error('No candidate generated before the selection limit was reached.');
  if (critic) {
    if (o.cancelled?.()) throw new Error('cancelled');
    log(`V32 critic: scoring ${texts.length} candidate(s) in one batch`);
    const surprisal = await critic(texts);
    if (o.cancelled?.()) throw new Error('cancelled');
    if (surprisal.length !== texts.length || surprisal.some((s) => !Number.isFinite(s) || s < 0)) {
      throw new Error('V32 critic must return one finite, nonnegative score per candidate.');
    }
    picked = 0;
    for (let k = 0; k < all.length; k++) {
      const lmPenalty = SELECT_PENALTY_WEIGHTS.w_lm * surprisal[k];
      scores[k] -= lmPenalty;
      logSelectScore(k, breakdowns[k], lmPenalty);
      if (scores[k] > scores[picked]) picked = k;
    }
    best = all[picked];
  }
  return { best: best!, scores, picked, all };
}
