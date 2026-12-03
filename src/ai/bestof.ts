import type { Beatmap } from '../core/beatmap';
import { LoopGuard } from '../core/guard';
import type { Analysis } from '../automap/analysis';
import { detectOnsets } from '../automap/analysis';
import type { AudioProfile } from '../automap/audiofeatures';
import { scoreInverseAudioFit } from '../automap/inverseaudio';
import { chartQuality } from '../automap/quality';
import { analyzeKinematics } from '../analysis/kinematics';
import type { AiOptions, AiJob } from './mapperatorinator';

/** seeds of the candidates are this far apart */
export const SEED_STEP = 7919;
/** hard ceiling on AI best-of-N candidates to prevent runaway loops / OOM */
export const MAX_AI_CANDIDATES = 16;

/**
 * AI best of N: run the model N times with seeds spaced apart and keep the result with the best
 * quality score (the same score as Quick rules' best of N), taken on the raw AI output. Measured as
 * delivered, after the star adjustment (scripts/bench/seed-rerank.ts --fit), on held-out songs:
 * hard 4K best of 3: rhythm F1 0.933 -> 0.948, skill-mix distance 0.459 -> 0.328, fast jacks the
 * same; hard 7K best of 4: F1 0.914 -> 0.911, skill mix 0.167 -> 0.163, fast jacks 14.4 -> 11.7;
 * mid 7K best of 3: F1 0.912 -> 0.920. Each candidate is a full AI run, so it is opt-in. `start`
 * is called once per candidate, in turn.
 */
export async function aiBestOf<P extends { map: Beatmap }>(n: number, opts: AiOptions, targetStars: number, o: {
  start: (opts: AiOptions) => Pick<AiJob, 'done'>; post: (osuText: string) => P;
  /** the song's analysis (undefined: no scoring possible, one candidate is made) */
  analyze: () => Analysis | undefined;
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
  const cap = Math.max(1, Math.min(o.maxIterations ?? MAX_AI_CANDIDATES, Math.floor(n)));
  const an = cap > 1 ? o.analyze() : undefined;
  if (!an) { const p = o.post((await o.start(opts).done).osuText); return { best: p, scores: [], picked: 0, all: [p] }; }
  const base = opts.seed ?? Math.floor(Math.random() * 1e6);
  const onsets = detectOnsets(an, 0.6);
  const guard = new LoopGuard({ maxIterations: cap, maxMs: o.maxMs ?? 15 * 60_000 });
  let best: P | undefined, picked = 0;
  const scores: number[] = [], all: P[] = [];
  for (let k = 0; k < cap; k++) {
    if (o.cancelled?.()) throw new Error('cancelled');
    if (!guard.step()) {
      log(`stopping early (${guard.state().stoppedBy}); returning best candidate so far`);
      break;
    }
    log(`candidate ${k + 1}/${cap}`);
    const res = await o.start({ ...opts, seed: base + k * SEED_STEP }).done;
    const p = o.post(res.osuText);
    const cq = chartQuality(p.map, an, targetStars, { onsets }).total;
    const kin = analyzeKinematics(p.map);
    // Combine audio-sync/star-fit quality with purely objective hand kinematics & 2K cyclic flow
    // (never imports standalone Feel-Scoring; keeps onset sync & star accuracy primary while favoring
    // cleaner, higher-flow, lower-squeeze candidates across 1K..18K).
    const extra = o.extraScore ? o.extraScore(p) : 0;
    const invBonus = o.audioProfile ? 0.006 * scoreInverseAudioFit(p.map, o.audioProfile, o.range).score : 0;
    const q = cq + 0.01 * kin.kinematicsScore + 0.004 * kin.flowScore + invBonus + extra;
    scores.push(q);
    all.push(p);
    log(`candidate ${k + 1}/${cap}: score ${q.toFixed(2)} (quality ${cq.toFixed(2)}, kin ${kin.kinematicsScore.toFixed(1)}, flow ${kin.flowScore.toFixed(1)}${o.extraScore ? `, advanced ${extra.toFixed(2)}` : ''})`);
    if (!best || q > scores[picked]) { best = p; picked = k; }
  }
  return { best: best!, scores, picked, all };
}
