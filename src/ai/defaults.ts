/**
 * Default AI setup per key count, chosen from held-out evaluations (scripts/bench/compare-ai.ts):
 * which Mapperatorinator model, whether to condition on a reference mapper, and which LoRA to
 * apply when it is installed. Anything set on the command line or in the UI wins.
 */
import type { AiModel } from './mapperatorinator';
import { MAPPER_DIFFICULTY_BOOST } from './mappers';

export interface AiDefault {
  model: AiModel;
  /** condition on the best-fitting reference mapper */
  mapper: 'auto' | 'none';
  /** LoRA name in the store, used when installed (`maniamap lora-list`) */
  lora?: string;
  /** osu! stars added to the model's difficulty input (the model maps easier than asked) */
  starBoost?: number;
  /** like starBoost, but depending on the target (osu! stars) */
  starBoostAt?: (officialStars: number) => number;
  /** why: the evaluation behind this default */
  basis?: string;
}

const FALLBACK: AiDefault = {
  model: 'v32', mapper: 'auto',
  basis: '4K, 6 held-out songs: reference mapper skill-mix distance 0.50 -> 0.40 at equal rhythm F1',
};

export const AI_DEFAULTS: Record<number, AiDefault> = {
  // 1K and 2K have almost no ranked maps in V32's training set (22 / 5 total), so raw V32
  // massively overshoots star rating (+1.5..+1.8★) with 550-770 fast jacks/1k; lowering the
  // input difficulty by 1.0★ and disabling reference mapper conditioning keeps them playable.
  1: {
    model: 'v32', mapper: 'none',
    starBoost: -1.0,
    basis: '1K GPU audit on open-license audio: raw V32 overshot 3.0★ -> 4.86★ (772 fast jacks/1k) with sparse 1K training coverage',
  },
  2: {
    model: 'v32', mapper: 'none',
    starBoost: -1.0,
    basis: '2K GPU audit on open-license audio: raw V32 overshot 3.5★ -> 5.06★ (552 fast jacks/1k) with sparse 2K training coverage',
  },
  // 7K, 6 held-out songs at 6.9-10.3 stars (none in the 7K LoRA's training data): plain V32 is best
  // (rhythm F1 0.89, skill-mix distance 0.08, 11 fast jacks); a reference mapper makes it worse
  // (0.83, 0.14, 30) and the mania-7k LoRA with a mapper does not recover that (0.88, 0.13, 21).
  // Around 3 stars the mapper helps the pattern mix (0.38 -> 0.34) but 7K is chosen for 6+ stars.
  // No starBoost: the raw bias is -0.06 stars at 6-10 stars.
  7: {
    model: 'v32', mapper: 'none',
    // below ~5.5 stars the model maps easier than asked: on 18 held-out sections at 2.3-4.3 stars
    // (Rebirth) its raw charts were 0.84 stars under the target, so the star fit added 29% of the
    // notes by rule. 6.9-10.3 stars: +0.07, no boost. Full boost up to 4 stars, none from 5.5.
    // A boost of 0.85 overshot (6 songs at 2.3-4.3 stars: raw bias -0.81 -> +0.73, and with the extra
    // notes rhythm F1 0.92 -> 0.89, skill-mix distance 0.31 -> 0.44); the response is ~1.8 stars per
    // unit, so 0.4: on the same 6 sections raw bias -0.81 -> -0.07 (mean error 0.81 -> 0.29), rhythm
    // F1 0.924 -> 0.924, skill-mix distance 0.31 -> 0.32, dirt 20 -> 32 (docs/research/rules-engine.md).
    starBoostAt: (s) => 0.4 * Math.max(0, Math.min(1, (5.5 - s) / 1.5)),
    basis: '7K, 6 held-out songs at 6.9-10.3 stars: without a reference mapper rhythm F1 0.83 -> 0.89, skill-mix distance 0.14 -> 0.08, fast jacks 30 -> 11',
  },
};

export function aiDefaultsFor(keys: number): AiDefault {
  return AI_DEFAULTS[keys] ?? FALLBACK;
}

/** the default LoRA for these keys, if it is installed */
export function defaultLora(keys: number, installed: string[]): string | undefined {
  const l = aiDefaultsFor(keys).lora;
  return l && installed.includes(l) ? l : undefined;
}

/**
 * The difficulty to give the model for a target in osu! stars: with a reference mapper the model
 * aims lower, and some key counts need a measured calibration on top.
 */
export function modelStars(keys: number, officialStars: number, withMapper: boolean): number {
  const d = aiDefaultsFor(keys);
  return officialStars + (withMapper ? MAPPER_DIFFICULTY_BOOST : 0) + (d.starBoost ?? 0) + (d.starBoostAt?.(officialStars) ?? 0);
}
