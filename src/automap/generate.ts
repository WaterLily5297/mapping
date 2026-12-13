/**
 * Rule-based chart generator for any key count.
 *
 *   audio -> onsets (+strength, pitch centroid) -> snap to beat grid
 *         -> density filter -> chord sizes -> column assignment -> LNs
 *
 * It is deliberately deterministic for a given seed so results are reproducible,
 * and every stage is a small function you can replace (e.g. with an ML model).
 */
import { type Beatmap, type Note, type TimingPoint, createBeatmap, makeNote, sortNotes, getKeys } from '../core/beatmap';
import { snapTime, redLineAt } from '../core/timing';
import { rng } from '../core/rng';
import { type Style, type StyleDef, type Family, STYLES, placeColumns, type PlannedRow } from './patternize';
import { applyMotifSymmetry, alignLnReleases } from './phrasemotif';
import { varyRepetition } from './repetition';
import { estimateSongCeiling, type SectionCeiling } from './songceiling';
import { songContext, measureFeatures, predictStyle } from './stylefeatures';
import { STYLE_MODEL, styleModelFor } from './stylemodel';
import { gridTicksFor, gridDivisors, rhythmContext, tickFeatures, rhythmScore } from './rhythm';
import { RHYTHM_MODEL, RHYTHM_MODELS_BY_KEYS } from './rhythmmodel';
import { chordTarget, chordTargetByEnergy, chordSizeAt } from './chordtargets';
import { gridTarget, tickClass } from './gridtargets';
import { MIX_SHAPES, type ShapeMix } from '../analysis/shapes';
import { predictShapes } from './shapemodel';
import { rhythmPrior, type ExampleMeasure } from './retrieval';
import { lnConvert } from '../tools/lnconvert';
import { placeLongNotes } from './longnotes';
import { energyCurve } from './energy';
import { LN_MODEL } from './lnmodel';
import { type Analysis, type Onset, analyze, detectOnsets, estimateTempo, beatPhase, ONSET_LATENCY, LATENCY_FRAC, WIN, stereoWidth, STEREO_WIDTH_AUTO } from './analysis';

export type Difficulty = 'easy' | 'normal' | 'hard' | 'insane' | 'expert';
export type { Style } from './patternize';
/** a style, or 'auto': the learned model picks one per measure from the music and the target stars */
export type StyleChoice = Style | 'auto';
export { STYLES } from './patternize';

export type KeyLayout = 'standard' | 'middle-left' | 'middle-right' | 'scratch' | 'coop';

/** the layouts a key count offers */
export function layoutsFor(keys: number): KeyLayout[] {
  return ['standard', ...(keys % 2 === 1 && keys >= 3 ? ['middle-left', 'middle-right'] as const : []), ...(keys === 8 ? ['scratch'] as const : []), ...(keys % 2 === 0 && keys >= 8 ? ['coop'] as const : [])];
}

export interface AutoMapOptions {
  keys: number;
  /** chords follow the music's energy: calm parts mostly single notes, the climax the most chords, in
   *  the ranked maps' proportions per energy group (auto style; 7K, and 8K+ through the 7K table).
   *  Held-out 7K: character closer to ranked maps (profile gap 0.087 -> 0.073) but rhythm match
   *  0.817 -> 0.803 (docs/research/rules-engine.md, finding 4). Off by default. */
  energyChords?: boolean;
  /** shape mix target (analysis/shapes.ts MIX_SHAPES, any scale): the pattern families are chosen
   *  with these weights and played as coherent figures; generateBestOf corrects the weights until
   *  the chart's measured shapes come close (shapeWeights holds the corrected ones) */
  shapeMix?: Partial<ShapeMix>;
  shapeWeights?: Partial<ShapeMix>;
  /** key layout: 'standard'; odd key counts: the middle column played by the left or right hand
   *  ('middle-left' / 'middle-right'; standard: by neither, shared); 8K: 'scratch' (N+1: column 1 is
   *  a scratch lane with its own sparse notes, the rest a 7K chart; SpecialStyle 1); even key counts
   *  from 8K: 'coop' (two half-width charts side by side, one per player, each at the target stars) */
  layout?: KeyLayout;
  /** shapes follow the music section by section: each measure's family weights come from the shape
   *  model (shapemodel.ts), corrected per shape by shapeWeights / shapeMix when the loop set them */
  autoShapes?: boolean;
  difficulty?: Difficulty;
  /** pattern style: auto (default in the app), balanced, stream, jumpstream, chordjack, tech, ln */
  style?: StyleChoice;
  /** use this timing (all red lines, e.g. from an existing map) instead of detecting one BPM:
   *  songs with tempo changes are snapped to their real beat grid */
  timingPoints?: TimingPoint[];
  /** star target (lets auto style pick styles that fit it) */
  targetStars?: number;
  /** 0..1: auto style leans towards chordjack in loud sections (to reach high targets) */
  jackBias?: number;
  /** 0..1: for targets the clean styles cannot reach: auto style leans to jumpstream, and streams
   *  get more and bigger chords (jumpstream / handstream), as the hardest ranked maps do */
  speedBias?: number;
  /** where notes may go: 'learned' (default) scores every grid tick with the rhythm model trained
   *  on ranked maps; 'onsets' keeps only detected onsets, ranked by strength and beat position */
  rhythm?: 'learned' | 'onsets';
  /** 1/8 and 1/6 ticks for targets from 5.5 stars. Default: on for 5K and up, off for 1K-4K
   *  (on held-out 6+ star maps it brought 7K closer to ranked maps but not 4K) */
  fineGrid?: boolean;
  /** override BPM/offset instead of detecting them */
  bpm?: number;
  offset?: number;
  /** snap divisor (default depends on difficulty) */
  divisor?: number;
  /** 0..1 how many onsets survive the density filter (default from difficulty) */
  density?: number;
  /** 0..1 fraction of eligible sustained notes that become LNs */
  lnRatio?: number;
  /** max notes per chord (default from difficulty and key count) */
  maxChord?: number;
  /** 1..2: push past the preset (used to reach high star targets). Above 1 it detects more
   *  onsets, makes bigger chords and fills loud gaps with 1/4 streams. Default 1. */
  intensity?: number;
  /** minimum ms between two notes in the same column (jack limit) */
  minJackGap?: number;
  /** 0..1 how strongly the lane target (pitch or stereo position) decides the column */
  pitchFollow?: number;
  /**
   * Sound direction: where a note's lane leans. 'stereo' follows the stereo position of the sound
   * (left channel -> left lanes), relative to the surrounding phrase; 'pitch' follows pitch (low ->
   * left); 'auto' (default) uses stereo when the song has a clearly panned mix (stereoWidth at least
   * STEREO_WIDTH_AUTO) and pitch otherwise (mono or centred mixes). Stereo needs analyzeStereo().
   */
  direction?: 'auto' | 'stereo' | 'pitch';
  /**
   * Contrast: how strongly the song's loudness (over about one measure) moves notes from quiet to
   * loud parts, on top of the rhythm model's choice of ticks. 0 = the rhythm model alone; default
   * defaultContrast(stars). Ranked maps follow loudness more than onsets (scripts/bench/contour.ts).
   */
  contrast?: number;
  /** Reuse & mirror repeated bar motifs and refine non-motif bars with look-ahead beam search (default true). */
  motifSymmetry?: boolean;
  /** Give other lanes to bars that only loop a pattern played twice already (default true; not with stereo direction). */
  varyLoops?: boolean;
  /** Optional 6-direction audio intelligence profile for per-section difficulty ceilings & anti-overstuffing. */
  audioProfile?: import('./audiofeatures').AudioProfile;
  /** Clamp target difficulty and per-section density to the song's natural ceiling (default true when audioProfile is provided). */
  respectCeiling?: boolean;
  seed?: number;
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
  onProgress?: (stage: string, p: number) => void;
}

interface Preset {
  divisor: number;
  density: number;
  chordFrac: number;
  minJackGapBeats: number;
  lnRatio: number;
  od: number;
  hp: number;
  sensitivity: number;
}

const PRESETS: Record<Difficulty, Preset> = {
  easy:   { divisor: 2, density: 0.35, chordFrac: 0.25, minJackGapBeats: 1,    lnRatio: 0.15, od: 7,   hp: 7,   sensitivity: 0.3 },
  normal: { divisor: 2, density: 0.55, chordFrac: 0.34, minJackGapBeats: 0.5,  lnRatio: 0.2,  od: 7.5, hp: 7.5, sensitivity: 0.45 },
  hard:   { divisor: 4, density: 0.7,  chordFrac: 0.45, minJackGapBeats: 0.5,  lnRatio: 0.25, od: 8,   hp: 8,   sensitivity: 0.6 },
  insane: { divisor: 4, density: 0.85, chordFrac: 0.55, minJackGapBeats: 0.25, lnRatio: 0.25, od: 8,   hp: 8,   sensitivity: 0.75 },
  expert: { divisor: 4, density: 1.0,  chordFrac: 0.7,  minJackGapBeats: 0.25, lnRatio: 0.3,  od: 8.5, hp: 8.5, sensitivity: 0.9 },
};

export interface GridOnset extends Onset {
  snapped: number;
  /** position inside the beat: 0 = on beat, 0.5 = half, ... */
  beatFrac: number;
  /** 0-based beat index from offset */
  beatIndex: number;
}

/** Snap onsets to the grid, merging ones that land on the same tick. */
export function snapOnsets(map: Beatmap, onsets: Onset[], divisor: number): GridOnset[] {
  const byTick = new Map<number, GridOnset>();
  for (const o of onsets) {
    const s = snapTime(map, o.time, divisor);
    const r = redLineAt(map, s)!;
    const beats = (s - r.time) / r.beatLength;
    const beatIndex = Math.round(beats * divisor) / divisor;
    const g: GridOnset = {
      ...o, snapped: s, beatIndex: Math.floor(beatIndex + 1e-6),
      beatFrac: Math.round((beatIndex - Math.floor(beatIndex + 1e-6)) * divisor) / divisor,
    };
    const prev = byTick.get(s);
    if (!prev || prev.strength < g.strength) byTick.set(s, prev ? { ...g, strength: Math.max(g.strength, prev.strength) } : g);
  }
  return [...byTick.values()].sort((a, b) => a.snapped - b.snapped);
}

/** Metrical weight: downbeats > beats > half > quarter > other. */
function metricWeight(g: GridOnset): number {
  if (g.beatFrac === 0) return g.beatIndex % 4 === 0 ? 1 : 0.8;
  if (g.beatFrac === 0.5) return 0.6;
  if (g.beatFrac === 0.25 || g.beatFrac === 0.75) return 0.4;
  return 0.3;
}

/** Keep the most important onsets: combined score = strength * metric weight. */
export function densityFilter(onsets: GridOnset[], density: number): GridOnset[] {
  if (density >= 1) return onsets;
  const scored = onsets.map((o) => ({ o, s: o.strength * (0.5 + metricWeight(o)) }));
  const sorted = [...scored].sort((a, b) => b.s - a.s);
  const keep = Math.max(1, Math.round(onsets.length * Math.max(0.02, density)));
  const thr = sorted[Math.min(sorted.length - 1, keep - 1)].s;
  return scored.filter((x) => x.s >= thr).map((x) => x.o);
}

/** Generate a beatmap from a pre-computed analysis. */
export function generateFromAnalysis(a: Analysis, opts: AutoMapOptions): Beatmap {
  if (opts.layout === 'scratch' && opts.keys === 8) return withScratch(a, generateFromAnalysis(a, { ...opts, keys: 7, layout: 'standard' }));
  const keys = opts.keys;
  if (!(keys >= 1 && keys <= 18)) throw new Error('keys must be 1..18');
  const diff = opts.difficulty ?? 'hard';
  const P = PRESETS[diff];
  const rand = rng(opts.seed ?? 12345);
  const progress = opts.onProgress ?? (() => {});

  progress('tempo', 0);
  const reds = (opts.timingPoints ?? []).filter((p) => p.uninherited && p.beatLength > 0).sort((x, y) => x.time - y.time);
  const tempo = reds.length ? { bpm: 60000 / reds[0].beatLength, offset: reds[0].time, confidence: 1 }
    : opts.bpm ? { bpm: opts.bpm, offset: opts.offset ?? 0, confidence: 1 } : estimateTempo(a);
  if (!reds.length && opts.bpm && opts.offset === undefined) {
    tempo.offset = estimateTempoOffsetOnly(a, opts.bpm);
  }
  progress('tempo', 1);

  const beatLen = 60000 / tempo.bpm;
  // put the red line on the first beat at/after 0 ms
  let offset = reds.length ? reds[0].time : tempo.offset % beatLen;
  if (offset < 0) offset += beatLen;

  const map = createBeatmap({
    keys,
    bpm: tempo.bpm,
    offset,
    od: P.od,
    hp: P.hp,
    title: opts.metadata?.title,
    artist: opts.metadata?.artist,
    creator: opts.metadata?.creator ?? 'maniamap auto',
    version: opts.metadata?.version ?? `${keys}K ${diff[0].toUpperCase()}${diff.slice(1)} (auto)`,
    audioFilename: opts.metadata?.audioFilename,
  });

  if (reds.length) map.timingPoints = reds.map((p) => ({ ...p }));

  // tempo-aware grid: at very high BPM a 1/4 grid is finer than anything mappers use (284 BPM:
  // 53 ms); keep the grid step at 60 ms or more unless a divisor is asked for
  let divisor = opts.divisor ?? P.divisor;
  if (opts.divisor === undefined) while (divisor > 1 && beatLen / divisor < 60) divisor /= 2;
  const auto = opts.style === 'auto';
  const style = STYLES[(auto || !opts.style ? 'balanced' : opts.style) as Style];
  // songs with tempo changes: measures laid out per red line, and beat-based rules use the local beat
  const songMs = a.rms.length * a.frameDur * 1000;
  const measures = reds.length > 1 ? measuresOf(reds, songMs) : undefined;
  const beatAt = reds.length > 1 ? (t: number) => redLineAt(map, t)?.beatLength ?? beatLen : undefined;
  const measureStyles = auto
    ? autoStyles(a, offset, beatLen, keys, opts.targetStars ?? TIER_STARS[diff], opts.jackBias ?? 0, songMs, opts.speedBias ?? 0, measures)
    : null;
  // section-by-section shapes: the shape model's prediction per measure, smoothed over neighbours,
  // scaled per shape so the song as a whole meets the target
  const shapeRows = opts.autoShapes ? measureShapeMix(a, offset, beatLen, keys, opts.targetStars ?? TIER_STARS[diff], songMs) : null;
  // the model decides where each shape goes; the target (or the loop's corrected weights) decides how much
  const shapeAvg = shapeRows ? songShapeMixOf(shapeRows) : null;
  const shapeTarget = opts.shapeWeights ?? opts.shapeMix;
  const shapeGain = MIX_SHAPES.map((k) => (shapeTarget && shapeAvg ? Math.max(0, shapeTarget[k] ?? 0) / Math.max(1e-3, shapeAvg[k] ?? 0) : 1));
  const rowMixAt = (t: number): Partial<Record<Family, number>> | undefined => {
    if (!shapeRows) return undefined;
    const p = shapeRows[Math.max(0, Math.min(shapeRows.length - 1, Math.floor((t - offset) / (beatLen * 4) + 1e-6)))];
    return shapeFamilyWeights(Object.fromEntries(MIX_SHAPES.map((k, i) => [k, p[i] * shapeGain[i]])) as Partial<ShapeMix>);
  };
  const styleAt = (t: number): StyleDef => {
    if (!measureStyles) return style;
    if (measures) {
      let lo = 0, hi = measures.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (measures[mid].t0 <= t + 1e-6) lo = mid; else hi = mid - 1; }
      return measureStyles[lo] ?? style;
    }
    const m = Math.floor((t - offset) / (beatLen * 4) + 1e-6);
    return measureStyles[Math.max(0, Math.min(measureStyles.length - 1, m))] ?? style;
  };
  const extra = Math.max(0, Math.min(1, (opts.intensity ?? 1) - 1));
  // speed mode can go past intensity 2: more rows (not bigger chords), up to 4x the onsets
  const rowExtra = Math.max(0, Math.min(opts.speedBias ? 2 : 1, (opts.intensity ?? 1) - 1));
  // Native section-relationship shaping when 6-direction AudioProfile is provided and overmapping is not forced
  const songCeiling = opts.audioProfile && opts.respectCeiling !== false ? estimateSongCeiling(opts.audioProfile, 60000 / beatLen, keys) : null;
  const sectionAt = (t: number): SectionCeiling | null => {
    if (!songCeiling) return null;
    for (let i = 0; i < songCeiling.sections.length; i++) {
      const s = songCeiling.sections[i];
      if (t >= s.t0 && (t < s.t1 || i === songCeiling.sections.length - 1)) return s;
    }
    return songCeiling.sections[0] ?? null;
  };
  const sectionBias = songCeiling && songCeiling.sections.length > 1
    ? (t: number): number => {
        const s = sectionAt(t);
        if (!s) return 0;
        const frac = Math.max(0, Math.min(1, (t - s.t0) / Math.max(1, s.t1 - s.t0)));
        if (s.mood === 'Calm') {
          // Immediate release breath after Climax -> Calm drop-off
          const dropBreath = s.relationToPrev === 'release-drop' && (t - s.t0) <= beatLen * 2.5 ? -0.45 : 0;
          return -0.65 + dropBreath;
        }
        if (s.mood === 'Build') return -0.15 + 0.55 * frac; // smooth tension ramp into drop-impact
        if (s.mood === 'Climax') return 0.35 + s.escalation * 1.4; // controlled Chorus 2 escalation
        return 0;
      }
    : undefined;
  const onsets = detectOnsets(a, Math.min(1, P.sensitivity + 0.15 * extra));
  const snapped = snapOnsets(map, onsets, divisor);
  let grid = opts.rhythm === 'onsets'
    ? densityFilter(snapped, opts.density ?? P.density)
    // above the densest preset (intensity > 1) the rhythm model adds its next most likely ticks
    : learnedRhythm(a, map, opts.divisor ? [divisor] : gridDivisors(beatLen, (opts.fineGrid ?? (keys >= 5 || (opts.speedBias ?? 0) > 0)) ? opts.targetStars ?? TIER_STARS[diff] : 0, divisor), onsets,
      opts.targetStars ?? TIER_STARS[diff], Math.round(snapped.length * Math.min(1, opts.density ?? P.density) * (1 + 1.5 * rowExtra)),
      opts.contrast ?? defaultContrast(opts.targetStars ?? TIER_STARS[diff]), beatLen * 4, sectionBias);
  // streams: from the intensity search, plus the style's own taste for them (not on the easiest tiers)
  // (auto style follows the music's own rhythm: no extra fill beyond what the star search asks for)
  const fillAt = (t: number) => Math.min(1, (opts.rhythm === 'onsets' ? extra : 0) + (divisor >= 4 && !auto ? styleAt(t).fill : 0));
  const learned = opts.rhythm !== 'onsets';
  if ((extra > 0 && !learned) || (divisor >= 4 && (measureStyles ?? [style]).some((st) => st.fill > 0))) grid = streamFill(map, a, grid, beatLen, Math.max(divisor, 4), fillAt, rand);

  // ---- chord sizes
  const maxChordFor = (st: StyleDef) => Math.max(1, Math.min(keys, opts.maxChord ?? Math.max(1, Math.round(keys * Math.min(0.85, (P.chordFrac + 0.25 * extra) * Math.max(1, st.chordScale))))));
  // the music's energy where the row is: intense parts get the chords, calm parts single notes (ranked
  // maps: chord rows calm 0.51 -> peak 0.75 of rows; sized by strength alone it was 0.81 -> 0.59)
  const energyEnv = CHORD_ENERGY > 0 || LN_CALM > 0 ? energyEnvelope(a, map, onsets) : null;
  const energyAt = (t: number) => (energyEnv ? energyEnv[Math.max(0, Math.min(energyEnv.length - 1, Math.round(t / 1000 / a.frameDur)))] ?? 0 : 0);
  const chordScore = (g: GridOnset) => g.strength * (0.6 + 0.4 * metricWeight(g)) * Math.max(0.2, 1 + CHORD_ENERGY * (CHORD_CALM_ONLY ? Math.min(0, energyAt(g.snapped)) : energyAt(g.snapped)));
  const strengths = grid.map(chordScore).sort((x, y) => x - y);
  const pct = (v: number) => {
    let lo = 0, hi = strengths.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (strengths[m] < v) lo = m + 1; else hi = m; }
    return strengths.length ? lo / strengths.length : 0;
  };

  // ---- chord sizes per row (the rhythm plan)
  // auto style in 7K sizes chords through the ranked maps' chord-size distribution at these stars:
  // on held-out songs chord-size distance 0.244 -> 0.155 at 6+ stars (54 songs better, 6 worse),
  // with rhythm F1 and pattern mix a little better and less dirt; 4K and 6K were not better.
  // 8K and up: the ranked 7K distribution. Ranked charts play about the same rows per second at
  // every key count for the same stars (3.5-4.5 stars: 6.1-6.7 rows/s from 5K to 12K) with only a
  // little more per row (1.6-1.9 notes); sized by key count, 10K had 3.4 rows/s at 2.5 notes per row
  // and 18K 1.6 at 4 (scripts/bench/keycount-survey.ts, docs/research/rules-engine.md)
  // a key count with its own ranked chord sizes uses them; 8K and up otherwise borrow ranked 7K's
  const ownChords = CHORD_OWN_KEYS.includes(keys) && chordTarget(keys, opts.targetStars ?? TIER_STARS[diff]) !== null;
  const chordKeys = ownChords ? keys : keys >= CHORDS_FROM_7K_AT && keys !== 7 && WIDE_CHORDS_FROM_7K ? 7 : keys;
  const chordDist = auto && CHORD_TARGETS_ON && (ownChords || CHORD_TARGET_KEYS.includes(chordKeys)) ? chordTarget(chordKeys, opts.targetStars ?? TIER_STARS[diff]) : null;
  // ... and, with energy groups, through the distribution of the row's energy group (the song's
  // measures in quartiles of the energy curve: calm, low, high, peak), ranking the row's strength
  // only against rows of the same group: ranked mappers let calm parts breathe and open up at the climax
  const energyDists = chordDist && (opts.energyChords ?? CHORD_BY_ENERGY) ? chordTargetByEnergy(chordKeys, opts.targetStars ?? TIER_STARS[diff]) : null;
  let groupAt: ((t: number) => number) | null = null;
  let pctInGroup: ((grp: number, v: number) => number) | null = null;
  if (energyDists && grid.length) {
    const bar = beatLen * 4;
    const first = offset + Math.floor((grid[0].snapped - offset) / bar) * bar;
    const { energy } = energyCurve(a, onsets, bar, offset, first, grid[grid.length - 1].snapped);
    if (energy.length >= 8) {
      const sorted = [...energy].sort((x, y) => x - y), q = (f: number) => sorted[Math.floor(f * (sorted.length - 1))];
      const q1 = q(0.25), q2 = q(0.5), q3 = q(0.75);
      groupAt = (t: number) => { const e = energy[Math.max(0, Math.min(energy.length - 1, Math.floor((t - first) / bar)))]; return e <= q1 ? 0 : e <= q2 ? 1 : e <= q3 ? 2 : 3; };
      const byGroup: number[][] = [[], [], [], []];
      for (const g of grid) byGroup[groupAt(g.snapped)].push(chordScore(g));
      byGroup.forEach((v) => v.sort((x, y) => x - y));
      pctInGroup = (grp: number, v: number) => {
        const arr = byGroup[grp];
        let lo = 0, hi = arr.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
        return arr.length ? lo / arr.length : 0;
      };
    }
  }
  const jackLimit = opts.minJackGap ?? ((opts.speedBias ?? 0) > 0 && (opts.targetStars ?? 0) >= (keys <= 5 ? MINIJACK_STARS_LOW_KEYS : 7.5)
    ? Math.max(beatLen / 4 - 3, 60)
    : Math.max(beatLen * P.minJackGapBeats - 3, beatLen / 2 - 3, beatLen / 4 + 3, 91));
  const plan: PlannedRow[] = [];
  let prevTime = -Infinity;
  for (const g of grid) {
    const t = g.snapped;
    const lbt = beatAt ? beatAt(t) : beatLen;
    const style = styleAt(t);
    const maxChord = maxChordFor(style);
    const speed = opts.speedBias ?? 0;
    // in speed mode intensity buys rows, not chords: the hardest ranked streams are ~80% single notes
    const cx = speed > 0 ? extra * 0.25 : extra;
    const jumpChance = Math.max(style.fastChords, cx);
    const p = pct(chordScore(g));
    let chordSize = 1;
    if (maxChord > 1 && chordDist) {
      if (groupAt && pctInGroup && energyDists) { const grp = groupAt(t); chordSize = chordSizeAt(energyDists[grp], pctInGroup(grp, chordScore(g))); }
      else chordSize = chordSizeAt(chordDist, p);
      if (style.chordScale > 1 && chordSize > 1 && rand() < style.chordScale - 1) chordSize++;
      chordSize = Math.min(maxChord, chordSize);
    } else if (maxChord > 1) {
      // top percentiles get bigger chords; downbeats get a bonus
      chordSize = 1 + Math.floor(Math.pow(p, 2.2 - 1.2 * cx) * maxChord * (g.beatFrac === 0 ? 1 : 0.6) * Math.min(1, style.chordScale));
      if (style.chordScale > 1 && chordSize > 1 && rand() < style.chordScale - 1) chordSize++;
      chordSize = Math.min(maxChord, chordSize);
    }
    const dt = t - prevTime;
    // fast streams: shrink chords when notes are very close together ...
    if (dt < lbt / 3 && chordSize > 1 && rand() > Math.max(cx * 0.8, jumpChance)) chordSize = Math.max(1, Math.floor(chordSize / 2));
    // ... but jumpstream-style chords on beats and half beats
    if (dt < lbt / 3 && chordSize === 1 && maxChord > 1 && (g.beatFrac === 0 || g.beatFrac === 0.5) && rand() < jumpChance) {
      chordSize = Math.min(maxChord, 2 + (g.beatFrac === 0 && rand() < jumpChance * 0.5 ? 1 : 0));
    }
    if (style.minChord && keys >= 4 && chordSize < style.minChord && rand() < 0.85) chordSize = Math.min(maxChord, Math.max(style.minChord, chordSize));
    // hands in streams: mostly jumps, rarely hands/quads (unless the style is about chords)
    if (dt < lbt / 3 && style.chordScale <= 1.1 && chordSize > Math.max(2, Math.floor(keys / 2)) && rand() < 0.85 - 0.5 * speed) chordSize = Math.max(2, Math.floor(keys / 2));
    // speed escalation: hands (3-note chords in 4K) on strong stream rows
    if (speed > 0 && dt < lbt / 3 && chordSize === 2 && maxChord >= 3 && g.beatFrac === 0 && rand() < speed * 0.15) chordSize = 3;
    // Native section-relationship chord caps & transition accents (anti-Tera quiet cap, drop-impact hit, release breath)
    if (songCeiling) {
      const sec = sectionAt(t);
      if (sec) {
        if (sec.mood === 'Calm' || opts.respectCeiling !== false) {
          chordSize = Math.min(chordSize, sec.maxChordSize);
        }
        if (sec.relationToPrev === 'release-drop' && (t - sec.t0) <= lbt * 2.2) {
          chordSize = 1;
        } else if (sec.relationToPrev === 'drop-impact' && (t - sec.t0) <= lbt * 0.45 && g.beatFrac === 0 && sec.maxChordSize >= 2 && chordSize < 2) {
          chordSize = 2;
        }
      }
    }
    plan.push({ t, size: chordSize, centroid: g.centroid, beatFrac: g.beatFrac, beatIndex: g.beatIndex, style: measureStyles ? style : undefined, mix: rowMixAt(t) });
    prevTime = t;
  }

  // rows closer together than the jack limit cannot use more notes than there are columns, or a
  // fast jack is forced (2K at 4 stars: 37 jacks under 120 ms, all next to a chord): shrink the
  // biggest chord in the window until it fits
  if (FIT_CHORDS_TO_KEYS) for (let i = 1; i < plan.length; i++) {
    let first = i;
    while (first > 0 && plan[i].t - plan[first - 1].t < jackLimit) first--;
    if (first === i) continue;
    let used = 0;
    for (let j = first; j <= i; j++) used += plan[j].size;
    while (used > keys) {
      let big = i;
      for (let j = first; j <= i; j++) if (plan[j].size > plan[big].size) big = j;
      if (plan[big].size <= 1) break;
      plan[big].size--; used--;
    }
  }

  // ---- sound direction: the lane target of each row
  const dir = resolveDirection(a, opts.direction);
  if (dir === 'stereo') {
    const target = relativePan(a, plan.map((r) => r.t), beatLen * 8);
    plan.forEach((r, i) => { r.centroid = target[i]; });
  }

  // ---- column assignment: the pattern engine
  const famTrace: string[] | undefined = PLACE_TRACE ? [] : undefined;
  const mixW = opts.shapeWeights ?? opts.shapeMix;
  const placed = placeColumns(plan, {
    trace: famTrace,
    ...(mixW || shapeRows ? { coherent: true, shapeMix: shapeFamilyWeights(mixW ?? songShapeMixOf(shapeRows!)) } : {}),
    keys, beatLen, style, rand, pitchFollow: opts.pitchFollow ?? (dir === 'stereo' ? 0.8 : 0.5), beatAt,
    ...(opts.layout === 'middle-left' ? { middleHand: 0 as const } : opts.layout === 'middle-right' ? { middleHand: 1 as const } : {}),
    // top-end speed (7.5+ stars): 1/4-beat minijacks, as in the hardest ranked streams; without them
    // dense 1/8 runs in 4K have no free column. Everything else: no jack under 1/2 beat.
    minJackGap: jackLimit,
    lean: dir === 'stereo' ? 1 : 0,
  });
  // Ranked/Tourney-aligned motif reuse, alternating mirror symmetry, and bar-window beam refinement
  if (opts.motifSymmetry !== false && keys >= 2 && beatLen > 0) {
    applyMotifSymmetry(plan, placed, {
      keys,
      barMs: beatLen * 4,
      offset,
      jackLimit,
      stereo: dir === 'stereo',
      beamRefine: !mixW && !shapeRows && dir !== 'stereo',
    });
  }
  // the pattern engine keeps the hands balanced, which overrides the stereo lean; mirror whole
  // measures (pattern shapes stay intact) so the hand on the sound's side plays it
  if (dir === 'stereo') mirrorToDirection(plan, placed, keys, beatLen * 4, offset, jackLimit);
  if (PLACE_TRACE && famTrace) { PLACE_TRACE.length = 0; plan.forEach((r, i) => PLACE_TRACE!.push({ t: r.t, family: famTrace[i] ?? 'slow' })); }
  const notes: Note[] = [];
  plan.forEach((r, i) => { for (const c of placed[i]) notes.push(makeNote(r.t, c)); });

  // ---- long notes: notes followed by sustained loudness and enough room
  const lnRatio = opts.lnRatio ?? P.lnRatio;
  // long notes: the learned model (trained on ranked LN maps) when present, the loudness rule otherwise
  if (lnRatio > 0 && !style.ln) {
    // 6K and wide keys (8K..18K): real osu!mania Ranked/Loved wide-key charts carry fewer long notes than 4K/7K
    // (measured across 577 real Ranked/Loved charts: 8K 2.7%, 10K 11.2%, 12K 2.4%, 16K 3.4% vs 7K 20.7%).
    if (LN_MODEL) {
      map.notes = sortNotes(notes);
      const calm = LN_CALM > 0 ? (t: number) => -LN_CALM * energyAt(t) : undefined;
      if (keys === 6) placeLongNotes(map, a, lnRatio * 0.4, undefined, 1, calm);
      else if (opts.lnRatio === undefined && keys >= 8) {
        const wideScale = keys <= 10 ? 0.5 : 0.35;
        placeLongNotes(map, a, lnRatio * wideScale, undefined, undefined, calm);
      } else placeLongNotes(map, a, lnRatio, undefined, undefined, calm);
    }
    else addLongNotes(map, notes, a, beatLen, divisor, lnRatio, rand);
  }

  map.notes = sortNotes(notes);
  if (style.ln) map.notes = lnConvert(map, { preset: style.ln, seed: opts.seed ?? 12345 }).notes;
  // loop control (automap/repetition.ts); stereo direction keeps each measure on its sound's side
  if (opts.varyLoops !== false && keys >= 2 && beatLen > 0 && dir !== 'stereo') {
    if (varyRepetition(map.notes, { keys, barMs: beatLen * 4, offset, jackMs: jackLimit, seed: opts.seed ?? 12345 }).barsVaried) map.notes = sortNotes(map.notes);
  }
  if (opts.motifSymmetry !== false && keys >= 2) {
    alignLnReleases(map.notes, keys, { minHoldMs: Math.max(80, Math.round(beatLen / 4)), minReleaseGapMs: Math.max(40, Math.round(beatLen / 8)) });
  }
  progress('done', 1);
  return map;
}

/** Fill gaps between onsets (up to one beat) with grid notes where the music is loud, with
 *  probability `amount` per gap: turns sparse rhythm into streams for high difficulty targets. */
/** The `count` grid ticks a mapper would most likely use (rhythm model), in time order. */
/**
 * Mirror each measure whose notes lean to the other side than its sounds (lane targets in
 * row.centroid), unless that would create a jack faster than `jackLimit` at its edges. Mirroring
 * keeps every pattern shape (and its hand split) and only moves it to the other side.
 */
export function mirrorToDirection(rows: PlannedRow[], cols: number[][], keys: number, barMs: number, offset: number, jackLimit: number): number {
  const bar = (t: number) => Math.floor((t - offset) / barMs + 1e-6);
  const groups = new Map<number, number[]>();
  rows.forEach((r, i) => { const b = bar(r.t); const g = groups.get(b) ?? []; g.push(i); groups.set(b, g); });
  const lastHit = (c: number, before: number, from: number) => { for (let i = from; i >= 0; i--) if (rows[i].t < before && cols[i].includes(c)) return rows[i].t; return -Infinity; };
  const nextHit = (c: number, after: number, from: number) => { for (let i = from; i < rows.length; i++) if (rows[i].t > after && cols[i].includes(c)) return rows[i].t; return Infinity; };
  let mirrored = 0;
  for (const idx of [...groups.keys()].sort((x, y) => x - y).map((b) => groups.get(b)!)) {
    const tgt = idx.reduce((s, i) => s + rows[i].centroid, 0) / idx.length;
    let lane = 0, n = 0;
    for (const i of idx) for (const c of cols[i]) { lane += c / Math.max(1, keys - 1); n++; }
    if (!n) continue;
    lane /= n;
    if (Math.abs(tgt - 0.5) < 0.1 || (tgt - 0.5) * (lane - 0.5) >= 0 || Math.abs(lane - 0.5) < 0.02) continue;
    const flip = idx.map((i) => cols[i].map((c) => keys - 1 - c));
    // edges: the first notes of each new column against the previous measure, the last against the next
    const first = idx[0], last = idx[idx.length - 1];
    let ok = true;
    for (let k = 0; k < idx.length && ok; k++) {
      const i = idx[k];
      for (const c of flip[k]) {
        const earlierInBar = idx.slice(0, k).some((j, kk) => flip[kk].includes(c));
        const laterInBar = idx.slice(k + 1).some((j, kk) => flip[k + 1 + kk].includes(c));
        if (!earlierInBar && rows[i].t - lastHit(c, rows[first].t, first - 1) < jackLimit - 0.5) ok = false;
        if (!laterInBar && nextHit(c, rows[last].t, last + 1) - rows[i].t < jackLimit - 0.5) ok = false;
      }
    }
    if (!ok) continue;
    idx.forEach((i, k) => { cols[i] = flip[k]; });
    mirrored++;
  }
  return mirrored;
}

/** which lane target generation uses for this song */
export function resolveDirection(a: Analysis, d: AutoMapOptions['direction']): 'stereo' | 'pitch' {
  if (!a.pan || d === 'pitch') return 'pitch';
  if (d === 'stereo') return 'stereo';
  return stereoWidth(a) >= STEREO_WIDTH_AUTO ? 'stereo' : 'pitch';
}

/**
 * Lane target 0 (left) .. 1 (right) from the stereo position of each row, relative to the rows
 * around it (within `windowMs`): a finite set of lanes cannot hold the exact stereo field, so
 * sounds near the centre are still placed left or right of the others in the same phrase.
 */
export function relativePan(a: Analysis, times: number[], windowMs: number): number[] {
  const at = (t: number) => {
    const f = Math.round(t / 1000 / a.frameDur - (LATENCY_FRAC * WIN) / a.hop);
    // strongest-onset pan in +-2 frames
    let best = 0, w = -1;
    for (let k = f - 2; k <= f + 2; k++) if (k >= 0 && k < a.flux.length && a.flux[k] > w) { w = a.flux[k]; best = a.pan![k]; }
    return best;
  };
  const p = times.map(at);
  return times.map((t, i) => {
    let s = 0, q = 0, n = 0;
    for (let j = i; j >= 0 && t - times[j] <= windowMs / 2; j--) { s += p[j]; q += p[j] * p[j]; n++; }
    for (let j = i + 1; j < times.length && times[j] - t <= windowMs / 2; j++) { s += p[j]; q += p[j] * p[j]; n++; }
    const m = s / n, sd = Math.sqrt(Math.max(0, q / n - m * m));
    // two standard deviations span the lanes; a near-constant phrase stays centred
    return Math.max(0, Math.min(1, 0.5 + (p[i] - m) / (4 * Math.max(sd, 0.02))));
  });
}

/**
 * Default `contrast` for a star target: 0 up to 3 stars, rising to 1.5 at 6 stars and above.
 * 1.5 was tuned on training 7K songs (scripts/bench/contour.ts: it matches the ranked maps'
 * spread between quiet and loud measures). On held-out 6+ star 7K songs it took the density
 * contour's correlation with the ranked maps 0.40 -> 0.59, the contrast 0.56x -> 0.95x of the
 * ranked maps', skill-mix distance 0.25 -> 0.20 and star error 0.15 -> 0.11 (rhythm F1 0.778 ->
 * 0.767). Around 4 stars the charts already had the ranked contrast and 1.5 overshot it (1.45x)
 * and cost rhythm F1 (0.815 -> 0.785), hence the ramp.
 */
export function defaultContrast(stars: number): number {
  return 1.5 * Math.max(0, Math.min(1, (stars - 3) / 3));
}

/**
 * Loudness over a window of `windowMs` around each frame, as a z-score within the song
 * (0 = the song's average, +1 = one standard deviation louder).
 */
export function loudnessEnvelope(a: Analysis, windowMs: number): Float32Array {
  const n = a.rms.length, half = Math.max(1, Math.round(windowMs / 2 / 1000 / a.frameDur));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a.rms[i];
  const env = new Float32Array(n);
  let sum = 0, sq = 0;
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half), hi = Math.min(n, i + half + 1);
    env[i] = (pre[hi] - pre[lo]) / (hi - lo);
    sum += env[i]; sq += env[i] * env[i];
  }
  const mean = sum / Math.max(1, n), sd = Math.sqrt(Math.max(1e-12, sq / Math.max(1, n) - mean * mean));
  for (let i = 0; i < n; i++) env[i] = (env[i] - mean) / sd;
  return env;
}

/** loudness z-score at time t (ms), over windows of `windowMs`: for contrast-aware star adjustment */
export function loudnessAt(a: Analysis, windowMs: number): (t: number) => number {
  const env = loudnessEnvelope(a, windowMs);
  return (t) => env[Math.max(0, Math.min(env.length - 1, Math.round(t / 1000 / a.frameDur)))] ?? 0;
}

/**
 * What contrast follows: the learned music-energy curve (energy.ts) or loudness alone. 'auto' uses
 * energy from 6K up. On held-out songs energy made the density shape closer to the ranked maps for
 * 7K (r 0.511 -> 0.549; 6+ stars 0.606 -> 0.645, rhythm F1 0.760 -> 0.766) and 6K (0.479 -> 0.489),
 * and the star adjustment closer to human easier difficulties (7K shape 0.225 -> 0.243, 6K 0.006 ->
 * 0.068); 4K did not gain (0.499 -> 0.499) and keeps loudness.
 */
export let CONTRAST_SOURCE: 'auto' | 'energy' | 'loudness' = 'auto';
export function _setContrastSource(s: 'auto' | 'energy' | 'loudness') { CONTRAST_SOURCE = s; }
/** the contrast source used for a key count */
export function contrastSourceFor(keys: number): 'energy' | 'loudness' {
  return CONTRAST_SOURCE === 'auto' ? (keys >= 6 ? 'energy' : 'loudness') : CONTRAST_SOURCE;
}

/**
 * The learned energy curve as a per-frame z-score (measures of the map's first red line; linear
 * between measure centres), the same shape as loudnessEnvelope.
 */
export function energyEnvelope(a: Analysis, map: Beatmap, onsets?: Onset[]): Float32Array {
  const red = map.timingPoints.find((p) => p.uninherited && p.beatLength > 0);
  const bar = (red?.beatLength ?? 500) * 4, off = red?.time ?? 0;
  const dur = a.rms.length * a.frameDur * 1000;
  const { starts, energy } = energyCurve(a, onsets ?? detectOnsets(a, 0.5), bar, off, 0, dur);
  const env = new Float32Array(a.rms.length);
  if (!starts.length) return env;
  const centres = starts.map((s) => s + bar / 2);
  let k = 0;
  for (let f = 0; f < env.length; f++) {
    const t = f * a.frameDur * 1000;
    while (k + 1 < centres.length && centres[k + 1] <= t) k++;
    if (t <= centres[0]) env[f] = energy[0];
    else if (k + 1 >= centres.length) env[f] = energy[centres.length - 1];
    else { const u = (t - centres[k]) / (centres[k + 1] - centres[k]); env[f] = energy[k] * (1 - u) + energy[k + 1] * u; }
  }
  return env;
}

/** contrast-aware star adjustment: the song's intensity at time t for this map (CONTRAST_SOURCE) */
export function loudnessForMap(a: Analysis, map: Beatmap): (t: number) => number {
  const red = map.timingPoints.find((p) => p.uninherited && p.beatLength > 0);
  if (contrastSourceFor(getKeys(map)) === 'energy') {
    const env = energyEnvelope(a, map);
    return (t) => env[Math.max(0, Math.min(env.length - 1, Math.round(t / 1000 / a.frameDur)))] ?? 0;
  }
  return loudnessAt(a, (red?.beatLength ?? 500) * 4);
}

export function learnedRhythm(a: Analysis, map: Beatmap, divisors: number | number[], onsets: Onset[], stars: number, count: number, contrast = 0, windowMs = 2000, sectionBias?: (t: number) => number): GridOnset[] {
  const divs = typeof divisors === 'number' ? [divisors] : divisors;
  const finest = Math.max(...divs);
  const ctx = rhythmContext(a, onsets);
  const end = a.rms.length * a.frameDur * 1000;
  const first = onsets[0]?.time ?? 0, last = onsets[onsets.length - 1]?.time ?? end;
  const ticks = gridTicksFor(map, divs, Math.max(0, first - 100), Math.min(end, last + 100));
  const cur = { i: 0 };
  // the key count's own model when there is one (mappers place notes differently in 4K and 7K)
  const rhythmModel = RHYTHM_MODELS_BY_KEYS[getKeys(map)] ?? RHYTHM_MODEL;
  const env = contrast ? (contrastSourceFor(getKeys(map)) === 'energy' ? energyEnvelope(a, map, onsets) : loudnessEnvelope(a, windowMs)) : null;
  const scored = ticks.map((tk) => {
    const x = tickFeatures(ctx, map, tk, stars, cur, finest);
    const f = Math.max(0, Math.min(a.flux.length - 1, tk.frame));
    const p0 = rhythmScore(rhythmModel, x);
    // contrast + section-relationship bias: shift the tick's log-odds by local loudness & macro section role
    const shift = (env ? contrast * env[f] : 0) + (sectionBias ? sectionBias(tk.t) : 0);
    const p = shift !== 0 ? 1 / (1 + Math.exp(-(Math.log(Math.max(1e-6, p0) / Math.max(1e-6, 1 - p0)) + shift))) : p0;
    // accent for chord sizes: the model's confidence mixed with the onset strength there
    const strength = 0.5 * p0 + 0.5 * Math.min(1, x[6]);
    return { g: { time: tk.t, frame: f, snapped: tk.t, beatIndex: tk.beatIndex, beatFrac: tk.beatFrac, strength, centroid: a.centroid[f] ?? 0.5 } as GridOnset, p };
  });
  // research: rhythm prior from similar-sounding ranked measures (retrieval.ts rhythmPrior)
  if (PRIOR.db && scored.length) {
    const red = map.timingPoints.find((p) => p.uninherited && p.beatLength > 0);
    if (red) {
      const pr = rhythmPrior(a, PRIOR.db, { keys: getKeys(map), stars, bpm: 60000 / red.beatLength, offset: red.time, k: PRIOR.k });
      const q = scored.map((x) => pr.at(x.g.snapped));
      const sum = new Map<number, [number, number]>();
      scored.forEach((x, i) => { const m = pr.measureOf(x.g.snapped); const v = sum.get(m) ?? [0, 0]; v[0] += q[i]; v[1]++; sum.set(m, v); });
      scored.forEach((x, i) => {
        const v = sum.get(pr.measureOf(x.g.snapped))!, mean = v[0] / v[1];
        const lo = Math.log(Math.max(1e-6, x.p) / Math.max(1e-6, 1 - x.p)) + PRIOR.beta * (q[i] - mean);
        x.p = 1 / (1 + Math.exp(-lo));
      });
    }
  }
  const keep = Math.max(1, Math.min(scored.length, count));
  // grid targets: keep the best ticks of each grid class (1/2, 1/4, finer) in the ranked maps'
  // proportions at these stars, instead of the best N overall (which favours strong 1/4 onsets)
  const shares = GRID_TARGETS_ON ? gridTarget(getKeys(map), stars) : null;
  if (shares) {
    const byClass: (typeof scored)[] = [[], [], []];
    for (const x of scored) byClass[tickClass(x.g.beatFrac)].push(x);
    const present = shares.map((v, c) => (byClass[c].length ? v : 0));
    const tot = present.reduce((a, b) => a + b, 0);
    if (tot > 0) {
      const chosen = new Set<(typeof scored)[number]>();
      let left = keep;
      // classes in order of how much room they have; a class short of ticks passes its share on
      const order = [0, 1, 2].filter((c) => present[c] > 0).sort((c1, c2) => byClass[c1].length / present[c1] - byClass[c2].length / present[c2]);
      let shareLeft = tot;
      for (const c of order) {
        const want = Math.min(byClass[c].length, Math.round(left * present[c] / shareLeft));
        for (const x of [...byClass[c]].sort((u, v) => v.p - u.p).slice(0, want)) chosen.add(x);
        left -= want; shareLeft -= present[c];
      }
      return scored.filter((x) => chosen.has(x)).map((x) => x.g);
    }
  }
  const thr = [...scored].sort((x, y) => y.p - x.p)[keep - 1]?.p ?? 0;
  return scored.filter((x) => x.p >= thr).map((x) => x.g);
}

/** typical star rating of each preset tier (auto style uses it when no target is given) */
const TIER_STARS: Record<Difficulty, number> = { easy: 1.5, normal: 2.3, hard: 3.3, insane: 4.5, expert: 5.8 };

/** The style model's average probabilities over the whole song (in STYLE_MODEL.classes order). */
export function songStyleProbs(a: Analysis, keys: number, stars: number, bpm?: number, offset?: number): number[] {
  const tempo = bpm ? { bpm, offset: offset ?? 0 } : estimateTempo(a);
  const beatLen = 60000 / tempo.bpm;
  const ctx = songContext(a, detectOnsets(a, 0.5));
  const start = ((tempo.offset % beatLen) + beatLen) % beatLen;
  const n = Math.max(1, Math.floor((a.rms.length * a.frameDur * 1000 - start) / (beatLen * 4)));
  const sum = new Array(STYLE_MODEL.classes.length).fill(0);
  for (let m = 0; m < n; m++) {
    const t0 = start + m * beatLen * 4;
    predictStyle(styleModelFor(keys), measureFeatures(ctx, t0, t0 + beatLen * 4, 4, tempo.bpm, stars, keys)).forEach((v, i) => { sum[i] += v / n; });
  }
  return sum;
}

/** Learned style per measure (4 beats), smoothed over neighbours so sections stay coherent. */
/** how much the music's energy (z) scales a row's chord score; and how much calm favours long notes */
let CHORD_ENERGY = 0, LN_CALM = 0, CHORD_CALM_ONLY = false;
let FIT_CHORDS_TO_KEYS = true, CHORD_BY_ENERGY = false, GRID_TARGETS_ON = false;
export function _setGridTargets(on: boolean) { GRID_TARGETS_ON = on; }
let PLACE_TRACE: { t: number; family: string }[] | null = null;
/** research: receives the pattern family behind each planned row of the last generated chart */
export function _setPlaceTrace(out: { t: number; family: string }[] | null) { PLACE_TRACE = out; }
const PRIOR: { db: ExampleMeasure[] | null; beta: number; k: number } = { db: null, beta: 0, k: 8 };
/** research: rhythm prior from ranked example measures (off without a database) */
export function _setRhythmPrior(db: ExampleMeasure[] | null, beta = 2, k = 8) { PRIOR.db = db; PRIOR.beta = beta; PRIOR.k = k; }
export function _setChordByEnergy(on: boolean) { CHORD_BY_ENERGY = on; }
export function _setFitChordsToKeys(on: boolean) { FIT_CHORDS_TO_KEYS = on; }
/** benchmarks only */
export function _setExpression(chordEnergy: number, lnCalm: number, calmOnly = false) { CHORD_ENERGY = chordEnergy; LN_CALM = lnCalm; CHORD_CALM_ONLY = calmOnly; }

/** auto style sizes chords through the ranked distribution (chordtargets.ts) */
let CHORD_TARGETS_ON = true;
const CHORD_TARGET_KEYS = [7];
/**
 * Key counts sized by their own ranked chord distribution (auto style). Held-out songs (set id % 3 == 0)
 * against borrowing 7K's / no table: 5K chord distance 0.197 -> 0.124, skill mix 0.377 -> 0.363, star
 * error 0.031 -> 0.026, rhythm F1 0.805 -> 0.794, dirt equal (26 songs). 8K-10K got closer chord sizes
 * too but lost rhythm F1 (0.02-0.04) and gained dirt, so they keep borrowing 7K's (docs/research/rules-engine.md).
 */
let CHORD_OWN_KEYS: number[] = [5];
export function _setOwnChordKeys(keys: number[]) { CHORD_OWN_KEYS = keys; }
export const ownChordKeys = (): readonly number[] => CHORD_OWN_KEYS;
let WIDE_CHORDS_FROM_7K = true, CHORDS_FROM_7K_AT = 8;
/** benchmarks only: the smallest key count that takes the 7K chord sizes */
export function _setChordsFrom7KAt(keys: number) { CHORDS_FROM_7K_AT = keys; }
/** benchmarks only */
export function _setWideChordsFrom7K(on: boolean) { WIDE_CHORDS_FROM_7K = on; }
/** benchmarks only */
export function _setChordTargets(on: boolean) { CHORD_TARGETS_ON = on; }

/** from this target, speed mode in 4K/5K may use 1/4-beat minijacks (6K and up: 7.5) */
let MINIJACK_STARS_LOW_KEYS = 7.5;
/** benchmarks only */
export function _setMinijackStarsLowKeys(v: number) { MINIJACK_STARS_LOW_KEYS = v; }

/** a measure: start and length in ms */
export interface Measure { t0: number; len: number }

/** the measures of a song with tempo changes: 4 beats each, laid out from every red line */
export function measuresOf(reds: { time: number; beatLength: number }[], durationMs: number): Measure[] {
  const out: Measure[] = [];
  reds.forEach((r, i) => {
    const end = i + 1 < reds.length ? reds[i + 1].time : durationMs;
    const len = r.beatLength * 4;
    for (let t = r.time; t < end - 1; t += len) out.push({ t0: t, len });
  });
  return out.length ? out : [{ t0: reds[0]?.time ?? 0, len: (reds[0]?.beatLength ?? 500) * 4 }];
}

export function autoStyles(a: Analysis, offset: number, beatLen: number, keys: number, stars: number, jackBias: number, durationMs: number, speedBias = 0, measures?: Measure[]): StyleDef[] {
  const ctx = songContext(a, detectOnsets(a, 0.5));
  // one measure per 4 beats: from `offset` at `beatLen`, or the given ones (songs with tempo changes)
  const ms: Measure[] = measures ?? Array.from({ length: Math.max(1, Math.ceil((durationMs - offset) / (beatLen * 4))) }, (_, m) => ({ t0: offset + m * beatLen * 4, len: beatLen * 4 }));
  const probs: number[][] = ms.map(({ t0, len }) => predictStyle(styleModelFor(keys), measureFeatures(ctx, t0, t0 + len, 4, 240000 / len, stars, keys)));
  const cj = STYLE_MODEL.classes.indexOf('chordjack');
  const js = STYLE_MODEL.classes.indexOf('jumpstream');
  const smoothed = probs.map((_, m) => {
    // smooth over -2..+2 measures
    const p = STYLE_MODEL.classes.map((_, c) => {
      let s = 0, w = 0;
      for (let d = -2; d <= 2; d++) { const q = probs[m + d]; if (!q) continue; const wt = d === 0 ? 3 : Math.abs(d) === 1 ? 2 : 1; s += q[c] * wt; w += wt; }
      return s / w;
    });
    if (jackBias > 0 && cj >= 0) {
      const { t0, len } = ms[m];
      const f0 = Math.floor(t0 / 1000 / a.frameDur), f1 = Math.floor((t0 + len) / 1000 / a.frameDur);
      let r = 0;
      for (let f = f0; f < f1 && f < a.rms.length; f++) r += a.rms[f];
      const loud = r / Math.max(1, f1 - f0) / Math.max(1e-6, ctx.rmsMean);
      if (loud > 0.9) p[cj] += jackBias * 0.6;
    }
    const st = STYLE_MODEL.classes.indexOf('stream');
    if (speedBias > 0) { if (js >= 0) p[js] += speedBias * 0.3; if (st >= 0) p[st] += speedBias * 0.3; const c = STYLE_MODEL.classes.indexOf('chordjack'); if (c >= 0) p[c] -= speedBias * 0.3; }
    return p;
  });
  // 4-bar phrase grammar coherence: nudge near-tied adjacent measures toward their 4-bar phrase consensus
  return smoothed.map((p, m) => {
    const p0 = Math.floor(m / 4) * 4;
    const p1 = Math.min(smoothed.length, p0 + 4);
    const merged = p.map((v, c) => {
      let phSum = 0;
      for (let j = p0; j < p1; j++) phSum += smoothed[j][c];
      return v + 0.14 * (phSum / Math.max(1, p1 - p0));
    });
    return STYLES[STYLE_MODEL.classes[merged.indexOf(Math.max(...merged))]];
  });
}

function streamFill(map: Beatmap, a: Analysis, grid: GridOnset[], beatLen: number, divisor: number, amountAt: number | ((t: number) => number), rand: () => number): GridOnset[] {
  const step = beatLen / divisor;
  const out: GridOnset[] = [...grid];
  for (let i = 0; i + 1 < grid.length; i++) {
    const g0 = grid[i], g1 = grid[i + 1];
    const gap = g1.snapped - g0.snapped;
    const amount = typeof amountAt === 'number' ? amountAt : amountAt(g0.snapped);
    if (amount <= 0) continue;
    if (gap < 2 * step - 2 || gap > beatLen * (1 + amount) + 2) continue;
    if (rand() > amount) continue;
    for (let t = g0.snapped + step; t < g1.snapped - step / 2; t += step) {
      const tt = snapTime(map, t, divisor);
      const f = Math.floor(tt / 1000 / a.frameDur);
      if ((a.rms[f] ?? 0) < 0.3 - 0.15 * amount) continue;
      const r = redLineAt(map, tt)!;
      const bi = Math.round(((tt - r.time) / r.beatLength) * divisor) / divisor;
      const beatIndex = Math.floor(bi + 1e-6);
      out.push({
        time: tt, frame: f, snapped: tt, beatIndex, beatFrac: Math.round((bi - beatIndex) * divisor) / divisor,
        strength: Math.min(g0.strength, g1.strength) * 0.5, centroid: (g0.centroid + g1.centroid) / 2,
      });
    }
  }
  return out.sort((x, y) => x.snapped - y.snapped);
}

function estimateTempoOffsetOnly(a: Analysis, bpm: number): number {
  return Math.round((beatPhase(a, bpm) * a.frameDur + ONSET_LATENCY(a)) * 1000);
}

export function addLongNotes(
  map: Beatmap, notes: Note[], a: Analysis, beatLen: number, divisor: number,
  lnRatio: number, rand: () => number,
): void {
  const keys = notes.reduce((m, n) => Math.max(m, n.column + 1), 1);
  const byCol: Note[][] = Array.from({ length: keys }, () => []);
  for (const n of sortNotes([...notes])) byCol[n.column].push(n);
  const step = beatLen / divisor;
  for (const col of byCol) {
    for (let i = 0; i < col.length; i++) {
      const n = col[i];
      const next = col[i + 1]?.time ?? n.time + beatLen * 4;
      const room = next - n.time - step; // leave one grid step before the next note
      if (room < beatLen * 0.5) continue;
      // how long does the loudness stay up after the onset?
      const f0 = Math.floor(n.time / 1000 / a.frameDur);
      const base = a.rms[f0] ?? 0;
      if (base < 0.15) continue;
      let f = f0;
      const maxF = Math.floor((n.time + room) / 1000 / a.frameDur);
      while (f < maxF && f < a.rms.length && a.rms[f] > base * 0.6 && a.flux[f] < 0.5 + (f === f0 ? 1 : 0)) f++;
      const sustain = f * a.frameDur * 1000 - n.time;
      if (sustain < beatLen * 0.5) continue;
      if (rand() > lnRatio * 2) continue; // lnRatio ~ share of eligible notes
      const end = snapTime(map, n.time + Math.min(sustain, room), divisor);
      if (end - n.time >= step) n.endTime = end;
    }
  }
}

/** Convenience: decode-agnostic entry point from raw mono samples. */
export function autoMap(samples: Float32Array, sampleRate: number, opts: AutoMapOptions): { map: Beatmap; analysis: Analysis } {
  const a = analyze(samples, sampleRate, (p) => opts.onProgress?.('analyze', p));
  return { map: generateFromAnalysis(a, opts), analysis: a };
}

export { PRESETS };

/** shape mix (what the player sees) -> pattern-engine family weights (what the engine chooses) */
export function shapeFamilyWeights(m: Partial<ShapeMix>): Partial<Record<Family, number>> {
  const v = (k: keyof ShapeMix) => Math.max(0, m[k] ?? 0);
  return {
    stream: v('stream'), jumpstream: v('chordstream'), roll: v('roll'), chordroll: v('chordroll'),
    trill: v('trill') * 0.6, minitrill: v('trill') * 0.4, jumptrill: v('jumptrill'), splittrill: v('splittrill'),
    bracket: v('bracket'), anchor: v('anchor'), chordjack: v('chordjack'),
  };
}

/**
 * 8K N+1: a 7K chart moved to columns 2-8, and a scratch lane in column 1 with its own sparse notes:
 * the strongest low-band hits (kicks, bass) on rows the chart already has, on a beat or half beat,
 * at least a beat apart. SpecialStyle 1 tells osu! the first column is the scratch.
 */
export function withScratch(a: Analysis, inner: Beatmap): Beatmap {
  const map = { ...inner, general: new Map(inner.general), difficulty: new Map(inner.difficulty), notes: inner.notes.map((n) => ({ ...n, column: n.column + 1 })) };
  map.difficulty.set('CircleSize', '8');
  map.general.set('SpecialStyle', '1');
  const times = [...new Set(inner.notes.map((n) => n.time))].sort((x, y) => x - y);
  const low = a.bands[0];
  const lowAt = (t: number) => { const f = Math.round(t / 1000 / a.frameDur); let m = 0; for (let j = f - 2; j <= f + 2; j++) if (j >= 0 && j < low.length && low[j] > m) m = low[j]; return m; };
  const strengths = times.map(lowAt);
  const sorted = [...strengths].sort((x, y) => x - y), thr = sorted[Math.floor(sorted.length * 0.85)] ?? Infinity;
  let last = -Infinity;
  times.forEach((t, i) => {
    const red = redLineAt(map, t), beat = red?.beatLength ?? 500;
    const b = red ? (t - red.time) / beat : 0, frac = b - Math.floor(b + 1e-6);
    const onHalf = Math.abs(frac * 2 - Math.round(frac * 2)) * beat / 2 < 3;
    if (strengths[i] >= thr && strengths[i] > 0 && onHalf && t - last >= beat - 2) { map.notes.push(makeNote(t, 0)); last = t; }
  });
  map.notes = sortNotes(map.notes);
  return map;
}

/** the shape model's shares per measure (4 beats from `offset`), smoothed over -1..+1 measures; null without a model */
export function measureShapeMix(a: Analysis, offset: number, beatLen: number, keys: number, stars: number, durationMs: number): number[][] | null {
  const ctx = songContext(a, detectOnsets(a, 0.5));
  const len = beatLen * 4, n = Math.max(1, Math.ceil((durationMs - offset) / len));
  const raw: (number[] | null)[] = Array.from({ length: n }, (_, m) => predictShapes(measureFeatures(ctx, offset + m * len, offset + (m + 1) * len, 4, 60000 / beatLen, stars, keys), keys));
  if (raw.some((r) => !r)) return null;
  const rows = raw as number[][];
  return rows.map((_, m) => MIX_SHAPES.map((__, c) => {
    let sum = 0, w = 0;
    for (let d = -1; d <= 1; d++) { const r = rows[m + d]; if (!r) continue; const wt = d === 0 ? 2 : 1; sum += r[c] * wt; w += wt; }
    return sum / w;
  }));
}

/** the song's average of per-measure shares, as a mix */
export function songShapeMixOf(rows: number[][]): Partial<ShapeMix> {
  return Object.fromEntries(MIX_SHAPES.map((k, i) => [k, rows.reduce((s, r) => s + r[i], 0) / Math.max(1, rows.length)])) as Partial<ShapeMix>;
}
