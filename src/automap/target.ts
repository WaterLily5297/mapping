/**
 * Set the difficulty BEFORE generating: give a target star rating (Star Rating Rebirth) and the
 * built-in generator searches its own settings until the chart lands there.
 *
 *   1. pick the preset tier that fits the target (easy .. expert)
 *   2. if the tier cannot reach the target even at its densest / sparsest, move one tier up / down
 *   3. bisect the density filter inside the tier
 *   4. polish with fitDifficulty (clean note removal / addition) to get within the tolerance
 */
import { type Beatmap, sortNotes } from '../core/beatmap';
import { LoopGuard } from '../core/guard';
import type { Analysis } from './analysis';
import { type AutoMapOptions, type Difficulty, generateFromAnalysis, songStyleProbs, loudnessForMap, _setChordByEnergy, withScratch, measureShapeMix, songShapeMixOf } from './generate';
import { STYLE_MODEL } from './stylemodel';
import { starRating } from '../analysis/difficulty';
import { diagnoseAudioResiduals } from './inverseaudio';
import { fitDifficulty } from '../tools/difficultyfit';
import { chartQuality } from './quality';
import { detectOnsets, estimateTempo } from './analysis';
import { analyzeShapes, shapeMixOf, MIX_SHAPES, type ShapeMix } from '../analysis/shapes';
import { estimateSongCeiling, enforceSectionCeilings } from './songceiling';

const TIERS: Difficulty[] = ['easy', 'normal', 'hard', 'insane', 'expert'];

/** rough Rebirth star range of each preset at default density (4K-7K songs around 150-190 BPM) */
export function tierFor(stars: number): Difficulty {
  if (stars < 1.8) return 'easy';
  if (stars < 2.8) return 'normal';
  if (stars < 4.0) return 'hard';
  if (stars < 5.5) return 'insane';
  return 'expert';
}

export interface TargetResult {
  map: Beatmap;
  stars: number;
  target: number;
  reached: boolean;
  difficulty: Difficulty;
  density: number;
  intensity: number;
  /** generator runs used by the search */
  tries: number;
  /** Notes trimmed by per-section anti-overstuffing when audioProfile is provided */
  ceilingTrimmed?: number;
  /** Estimated natural song XXY SR ceiling when audioProfile is provided */
  ceilingMaxSr?: number;
}

/** From this target up, auto style decides per song between speed (dense streams / jumpstream /
 *  handstream) and chordjack, the two families the hardest ranked maps split into: */
export const SPEED_FIRST_STARS = 6;
/** per key count: from these stars the search tries speed mode (rows, not chords) first; default SPEED_FIRST_STARS */
let SPEED_FIRST_BY_KEYS: Record<number, number> = {};
export function _setSpeedFirstStars(keys: number[], stars: number) { SPEED_FIRST_BY_KEYS = Object.fromEntries(keys.map((k) => [k, stars])); }
const speedFirstAt = (keys: number) => SPEED_FIRST_BY_KEYS[keys] ?? SPEED_FIRST_STARS;
/** ... songs whose average chordjack probability (style model, at the target) is below this go
 *  speed-first. Chosen on training songs only (scripts/bench, every third song held out). */
export const CHORDJACK_CUTOFF = 0.39;

/** research switch: find density and tier with the song-wide chord sizes, then size chords by the
 *  music's energy group at that density, so the star fit trims notes instead of the search dropping rows */
let ENERGY_CHORDS_AFTER_SEARCH = false;
export function _setEnergyChordsAfterSearch(on: boolean) { ENERGY_CHORDS_AFTER_SEARCH = on; }

export function generateForStars(
  a: Analysis,
  opts: AutoMapOptions & { targetStars: number; tolerance?: number; fit?: boolean; maxIterations?: number; maxMs?: number; _depth?: number },
): TargetResult {
  const depth = opts._depth ?? 0;
  const maxDepth = 4;
  let ceilingMaxSr: number | undefined;
  const effectiveTarget = opts.targetStars;
  if (depth === 0 && opts.audioProfile) {
    const tempoBpm = opts.bpm ?? estimateTempo(a).bpm;
    const sc = estimateSongCeiling(opts.audioProfile, tempoBpm, opts.keys);
    // reported only: your Target ★ is followed even above the song's natural ceiling (the ceiling
    // still decides where the notes go, and the fit below brings the stars back to your target)
    ceilingMaxSr = sc.recommendedMaxSr;
  }
  const target = effectiveTarget;
  // 8K N+1: the star search runs on the 7K part (so the difficulty fit never touches the scratch
  // lane); the scratch notes are added after, and the stars reported are the full chart's
  if (opts.layout === 'scratch' && opts.keys === 8 && depth < maxDepth) {
    let r = generateForStars(a, { ...opts, keys: 7, layout: 'standard', _depth: depth + 1 });
    let map = withScratch(a, r.map), stars = starRating(map).stars;
    // the scratch lane adds a little: search once more with the 7K part's target lowered by that much
    if (Math.abs(stars - target) > (opts.tolerance ?? 0.1)) {
      const r2 = generateForStars(a, { ...opts, keys: 7, layout: 'standard', targetStars: Math.max(0.5, target - (stars - r.stars)), _depth: depth + 1 });
      const map2 = withScratch(a, r2.map), stars2 = starRating(map2).stars;
      if (Math.abs(stars2 - target) < Math.abs(stars - target)) { r = r2; map = map2; stars = stars2; }
    }
    return { ...r, map, stars, target, reached: Math.abs(stars - target) <= (opts.tolerance ?? 0.1) };
  }
  // co-op: two half-width charts side by side, one per player, each at the target stars
  if (opts.layout === 'coop' && opts.keys % 2 === 0 && opts.keys >= 8 && depth < maxDepth) {
    const half = opts.keys / 2;
    const p1 = generateForStars(a, { ...opts, keys: half, layout: 'standard', _depth: depth + 1 });
    const p2 = generateForStars(a, { ...opts, keys: half, layout: 'standard', seed: (opts.seed ?? 7) + 101, _depth: depth + 1 });
    const map = { ...p1.map, difficulty: new Map(p1.map.difficulty), notes: sortNotes([...p1.map.notes, ...p2.map.notes.map((n) => ({ ...n, column: n.column + half }))]) };
    map.difficulty.set('CircleSize', String(opts.keys));
    const stars = (p1.stars + p2.stars) / 2;
    return { ...p1, map, stars, reached: p1.reached && p2.reached, tries: p1.tries + p2.tries };
  }
  // (speedBias undefined = not decided yet; 0 = decided against speed)
  if (opts.style === 'auto' && opts.speedBias === undefined && !opts.jackBias && target >= speedFirstAt(opts.keys) && depth < maxDepth) {
    const probs = songStyleProbs(a, opts.keys, target, opts.bpm, opts.offset);
    if (probs[STYLE_MODEL.classes.indexOf('chordjack')] >= CHORDJACK_CUTOFF) return generateForStars(a, { ...opts, speedBias: 0, _depth: depth + 1 });
    const speedy = generateForStars(a, { ...opts, speedBias: 1, _depth: depth + 1 });
    if (speedy.reached) return speedy;
    const plain = generateForStars(a, { ...opts, speedBias: 0, _depth: depth + 1 });
    return Math.abs(speedy.stars - target) <= Math.abs(plain.stars - target) ? speedy : { ...plain, tries: plain.tries + speedy.tries };
  }
  const tol = opts.tolerance ?? 0.1;
  const searchGuard = new LoopGuard({ maxIterations: opts.maxIterations ?? 32, maxMs: opts.maxMs ?? 45_000, convergenceEps: 1e-4, stagnationLimit: 4 });
  let tries = 0;
  const gen = (difficulty: Difficulty, density: number, intensity = 1) => {
    tries++;
    const map = generateFromAnalysis(a, { ...opts, difficulty, density, intensity, onProgress: undefined });
    return { map, stars: starRating(map).stars, difficulty, density, intensity };
  };

  let ti = TIERS.indexOf(opts.difficulty ?? tierFor(target));
  if (ti < 0) ti = 0;
  let hiRun = gen(TIERS[ti], 1);
  let loRun = gen(TIERS[ti], 0.05);
  // walk tiers until the target is inside [sparsest, densest] of one tier
  for (let guard = 0; guard < TIERS.length && searchGuard.step(); guard++) {
    if (hiRun.stars < target && ti < TIERS.length - 1) { ti++; hiRun = gen(TIERS[ti], 1); loRun = gen(TIERS[ti], 0.05); continue; }
    if (loRun.stars > target && ti > 0) { ti--; hiRun = gen(TIERS[ti], 1); loRun = gen(TIERS[ti], 0.05); continue; }
    break;
  }
  const diff = TIERS[ti];
  let best = Math.abs(hiRun.stars - target) < Math.abs(loRun.stars - target) ? hiRun : loRun;

  let lo = 0.05, hi = 1;
  if (hiRun.stars >= target && loRun.stars <= target) {
    for (let i = 0; i < 9 && Math.abs(best.stars - target) > tol / 2 && searchGuard.step(); i++) {
      const mid = (lo + hi) / 2;
      const r = gen(diff, mid);
      if (Math.abs(r.stars - target) < Math.abs(best.stars - target)) best = r;
      if (searchGuard.observe(best.stars)) break;
      if (r.stars < target) lo = mid; else hi = mid;
    }
  }

  // the densest expert chart is still too easy: raise intensity (more onsets, bigger chords, streams)
  // (speed mode goes further: up to 4x the detected onsets, as dense as the hardest ranked streams)
  const maxIntensity = opts.speedBias ? 3 : 2;
  if (diff === 'expert' && hiRun.stars < target - tol && searchGuard.step()) {
    const top = gen(diff, 1, maxIntensity);
    if (Math.abs(top.stars - target) < Math.abs(best.stars - target)) best = top;
    if (top.stars > target) {
      let lo2 = 1, hi2 = maxIntensity;
      for (let i = 0; i < 8 && Math.abs(best.stars - target) > tol / 2 && searchGuard.step(); i++) {
        const mid = (lo2 + hi2) / 2;
        const r = gen(diff, 1, mid);
        if (Math.abs(r.stars - target) < Math.abs(best.stars - target)) best = r;
        if (searchGuard.observe(best.stars)) break;
        if (r.stars < target) lo2 = mid; else hi2 = mid;
      }
    }
  }

  let { map, stars } = best;
  if (ENERGY_CHORDS_AFTER_SEARCH) {
    _setChordByEnergy(true);
    try { const r = gen(best.difficulty, best.density, best.intensity); map = r.map; stars = r.stars; } finally { _setChordByEnergy(false); }
  }
  let ceilingTrimmed: number | undefined;
  if (depth === 0 && opts.audioProfile && opts.respectCeiling !== false && map.notes.length > 0) {
    const enforced = enforceSectionCeilings(map, opts.audioProfile, {
      bpm: opts.bpm,
      keys: opts.keys,
      targetStars: target,
      respectCeiling: true,
    });
    if (enforced.trimmedNotes > 0) {
      map = enforced.map;
      stars = starRating(map).stars;
      ceilingTrimmed = enforced.trimmedNotes;
    }
  }
  if (opts.fit !== false && Math.abs(stars - target) > tol && searchGuard.state().stoppedBy !== 'timeout' && searchGuard.state().stoppedBy !== 'memory') {
    const f = fitDifficulty(map, target, {
      tolerance: tol, seed: opts.seed, loudness: loudnessForMap(a, map),
      audioResiduals: diagnoseAudioResiduals(map, { analysis: a, profile: opts.audioProfile }),
    });
    if (Math.abs(f.stars - target) < Math.abs(stars - target)) { map = f.map; stars = f.stars; }
  }
  // auto style that cannot reach a high target cleanly: let loud sections become chordjack
  if (opts.style === 'auto' && !opts.jackBias && !opts.speedBias && stars < target - tol && depth < maxDepth && !searchGuard.state().stoppedBy) {
    const again = generateForStars(a, { ...opts, jackBias: 1, _depth: depth + 1 });
    if (Math.abs(again.stars - target) < Math.abs(stars - target)) return { ...again, tries: again.tries + tries };
  }
  return { map, stars, target, reached: Math.abs(stars - target) <= tol, difficulty: best.difficulty, density: best.density, intensity: best.intensity, tries, ceilingTrimmed, ceilingMaxSr };
}

/**
 * Quick rules candidates kept by best-of-N: each seed places the same rhythm in other patterns.
 * On 10 held-out songs per group (scripts/bench/qr-rerank.ts, picked by chartQuality), rhythm F1 and
 * pattern mix were the same for any N; star error per candidate count 1 / 3 / 6:
 *   7K 0.029 / 0.018 / 0.015, 6K 0.023 / 0.011 / 0.014, 4K 0.074 / 0.053 / 0.049;
 * dirt 7K 103 / 101 / 96, 7K 6+ stars 151 / 146 / 142, 6K 49 / 49 / 43, 4K no change (ranked maps on
 * the same songs: 7K 129, 7K 6+ 182, 6K 60, 4K 228, so lower is not always closer to ranked).
 * Each candidate costs a full generation (about 4 s for a 3-minute song), so 3 by default.
 */
export const QR_CANDIDATES = 3;

/** generateForStars for N seeds (opts.seed, +1, ...), keeping the chart with the best quality score */
export function generateBestOf(
  a: Analysis,
  opts: AutoMapOptions & { targetStars: number; tolerance?: number; fit?: boolean },
  n = QR_CANDIDATES,
): TargetResult & { quality: number; candidates: number } {
  const onsets = detectOnsets(a, 0.6);
  const base = opts.seed ?? 7;
  // section-by-section shapes without a mix of the player's: the model's own song average is the target
  if (opts.autoShapes && !opts.shapeMix) {
    const tempo = opts.bpm ? { bpm: opts.bpm, offset: opts.offset ?? 0 } : estimateTempo(a);
    const rows = measureShapeMix(a, tempo.offset, 60000 / tempo.bpm, opts.keys, opts.targetStars, a.rms.length * a.frameDur * 1000);
    if (rows) opts = { ...opts, shapeMix: songShapeMixOf(rows) };
  }
  // a shape mix: correct the family weights on the first seed, then use them for every candidate
  if (opts.shapeMix && !opts.shapeWeights) opts = { ...opts, shapeWeights: calibrateShapeMix(a, opts, 3).weights };
  const mixTarget = opts.shapeMix ? MIX_SHAPES.map((s) => Math.max(0, opts.shapeMix?.[s] ?? 0)) : null;
  const mixDistance = (map: Beatmap) => {
    if (!mixTarget) return 0;
    const t = mixTarget.reduce((x, y) => x + y, 0) || 1, got = shapeMixOf(analyzeShapes(map).share);
    return MIX_SHAPES.reduce((acc, s, i) => acc + Math.abs(got[s] - mixTarget[i] / t), 0) / 2;
  };
  const count = Math.max(1, Math.min(24, Math.floor(n)));
  const guard = new LoopGuard({ maxIterations: count, maxMs: 90_000 });
  let best: (TargetResult & { quality: number }) | null = null;
  let ran = 0;
  for (let k = 0; k < count && guard.step(); k++) {
    const r = generateForStars(a, { ...opts, seed: base + k * 7919 });
    // with a shape mix the candidate closest to it counts too (distance 0..1)
    const q = chartQuality(r.map, a, opts.targetStars, { onsets }).total - (mixTarget ? mixDistance(r.map) : 0);
    ran++;
    if (!best || q > best.quality) best = { ...r, quality: q };
  }
  return { ...best!, candidates: ran };
}

/**
 * The family weights that give a chart close to `opts.shapeMix`: generate, measure the shapes
 * (analysis/shapes.ts), scale each weight by wanted / measured, up to `rounds` corrections.
 * The shares that come out depend on the music (how much of it is fast, chordy, sparse), so the
 * weights cannot be set once for all songs.
 */
export function calibrateShapeMix(
  a: Analysis,
  opts: AutoMapOptions & { targetStars: number; tolerance?: number; fit?: boolean },
  rounds = 2,
): { weights: Partial<ShapeMix>; mix: ShapeMix; distance: number } {
  const want = MIX_SHAPES.map((s) => Math.max(0, opts.shapeMix?.[s] ?? 0));
  const tw = want.reduce((x, y) => x + y, 0) || 1;
  const target = want.map((v) => v / tw);
  let w = [...target];
  let best: { weights: Partial<ShapeMix>; mix: ShapeMix; distance: number } | null = null;
  const maxRounds = Math.max(0, Math.min(10, Math.floor(rounds)));
  const guard = new LoopGuard({ maxIterations: maxRounds + 1, maxMs: 60_000, convergenceEps: 1e-3, stagnationLimit: 2 });
  for (let r = 0; r <= maxRounds && guard.step(); r++) {
    const weights = Object.fromEntries(MIX_SHAPES.map((s, i) => [s, w[i]])) as Partial<ShapeMix>;
    const res = generateForStars(a, { ...opts, shapeWeights: weights });
    const mix = shapeMixOf(analyzeShapes(res.map).share);
    const got = MIX_SHAPES.map((s) => mix[s]);
    const distance = got.reduce((acc, v, i) => acc + Math.abs(v - target[i]), 0) / 2;
    if (!best || distance < best.distance) best = { weights, mix, distance };
    if (distance < 0.05 || guard.observe(best.distance)) break;
    // multiplicative correction (damped); shapes asked for but never made get a push
    w = w.map((v, i) => (target[i] > 0 ? Math.max(1e-3, v) * Math.pow(target[i] / Math.max(got[i], 0.02), 0.7) : 0));
    const s = w.reduce((x, y) => x + y, 0) || 1;
    w = w.map((v) => v / s);
  }
  return best!;
}
