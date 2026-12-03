/**
 * Generation parameter resolution: one pure layer that every engine (V32, Quick rules,
 * Sound-driven) and every surface (Studio, Section panel, editor server, CLI) runs before
 * generating, so that settings which contradict each other are resolved by a fixed priority order
 * and reported, instead of silently cancelling each other further down the pipeline.
 *
 * Your settings are followed strictly: a value you set (Target ★, Min/Max NPS and chord, LN %,
 * fast jacks, asked-for tags, CFG and the other AI Advanced values) is never lowered, raised or
 * dropped by an automatic safeguard (the song ceiling, the adaptive CFG, a pattern preset's needs).
 * The safeguard reports what it would have done instead, as a warning. Only physical limits
 * (1..18 keys, a chord no wider than the keys, the input ranges) and a conflict between two of
 * your own settings change a value, and both are reported.
 *
 * Priority, highest first (a higher rule wins a conflict with a lower one):
 *   1. Physical limits: 1..18 keys, a chord never wider than the key count (1K: always 1),
 *      no negative densities, ratios in [0, 1].
 *   2. Break sections: always empty; any constraint on them is ignored.
 *   3. Strict per-section constraints the user typed (Min/Max NPS, Min/Max chord, LN %, fast
 *      jacks). A reference chart applied to a section counts as typed constraints. Within them,
 *      the Max side wins over the Min side.
 *   4. The song ceiling (when "Allow overmapping" is off): advice only. It shapes where notes go
 *      (quiet parts lighter) but never lowers your Target ★ or overrides typed constraints; going
 *      above it is reported.
 *   5. Pattern intent: Force my patterns > section pattern preset / Style card > reference chart
 *      shape mix > Pattern mix.
 *   6. Target ★ / MSD ± tolerance: the model's difficulty input is moved to what the constraints
 *      above leave reachable, so V32 is not asked for notes that are then thinned away.
 *   7. AI Advanced Settings model values (temperature, top_p, cfg_scale, timeshift_bias): kept
 *      as typed inside their input ranges (risky values are reported); only an automatic cfg_scale
 *      adapts to the positive / negative tags actually sent.
 *
 * Pure: no I/O, no DOM. Never imports src/analysis/feel* or src/vibe/*.
 */
import { createBeatmap, makeNote, type Beatmap, type Note } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import { getSectionPattern, type SectionConstraints, type SectionPatternId, type SectionSpec } from './sections';
import type { SongCeilingProfile } from '../automap/songceiling';

/** where in the pipeline a parameter acts */
export type ParamStage = 'pre-inference' | 'selection' | 'post-process';

export interface ParamIssue {
  /** stable machine id, e.g. 'min-gt-max-nps' */
  code: string;
  severity: 'info' | 'warn';
  stage: ParamStage;
  /** the settings involved, as the UI names them */
  params: string[];
  /** what conflicts, in one sentence */
  message: string;
  /** what was done about it, in one sentence */
  resolution: string;
  /** set when the issue belongs to one section */
  sectionId?: string;
  sectionName?: string;
}

export const STAGE_LABEL: Record<ParamStage, string> = {
  'pre-inference': 'before the model runs',
  selection: 'when picking the candidate',
  'post-process': 'after generation',
};

/** which pipeline stage each user-facing parameter acts in (for UI chips and tooltips) */
export const PARAM_STAGES: Record<string, ParamStage[]> = {
  'Target ★': ['pre-inference', 'selection', 'post-process'],
  Tolerance: ['post-process'],
  'Style tags': ['pre-inference'],
  'Style card': ['pre-inference', 'post-process'],
  'Pattern mix': ['pre-inference', 'post-process'],
  'Force my patterns': ['post-process'],
  'Song ceiling': ['pre-inference', 'post-process'],
  'Allow overmapping': ['pre-inference', 'post-process'],
  'Reference chart': ['pre-inference', 'post-process'],
  'Min NPS': ['post-process'],
  'Max NPS': ['post-process'],
  'Min chord': ['post-process'],
  'Max chord': ['post-process'],
  'LN %': ['pre-inference', 'post-process'],
  'Allow fast jacks': ['post-process'],
  Temperature: ['pre-inference'],
  'Top-p': ['pre-inference'],
  CFG: ['pre-inference'],
  'Timeshift bias': ['pre-inference'],
  'Best of': ['selection'],
  'Instrument priority': ['selection', 'post-process'],
  'Onset precision': ['pre-inference', 'selection', 'post-process'],
  'Break following': ['selection', 'post-process'],
  'Keystroke feel': ['pre-inference', 'selection', 'post-process'],
};

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

// ------------------------------------------------------------------ CFG (classifier-free guidance)

/** cfg_scale with no tags at all: V32's own, undistorted output */
export const CFG_NEUTRAL = 1;
/** cfg_scale when positive tags are asked for (Mapperatorinator's recommended style strength) */
export const CFG_POSITIVE = 1.5;
/**
 * Negative tags only: V32's classifier-free guidance then extrapolates away from the negative
 * prompt with nothing to pull towards, which at the positive-tag strength (1.5) pushes the
 * decoder out of distribution (empty measures, collapsed lanes). A gentle push keeps the
 * negatives meaningful without that.
 */
export const CFG_NEGATIVE_ONLY = 1.1;
export const CFG_NEGATIVE_ONLY_MAX = 1.2;
/** the automatic cfg_scale never goes above this */
export const CFG_MAX = 3;
/** the input range of a cfg_scale you type (AI Advanced Settings / --cfg): kept as typed inside it */
export const CFG_TYPED_MIN = 0;
export const CFG_TYPED_MAX = 5;
/** with many more negatives than positives the push away dominates: cap lower */
export const CFG_NEGATIVE_HEAVY_MAX = 2;

export interface CfgResolution { cfg: number; issues: ParamIssue[] }

/**
 * Adaptive cfg_scale from the tags actually sent to V32 (after every patch). `requested` is an
 * explicit user value (AI Advanced Settings / --cfg), undefined for automatic.
 */
export function resolveCfgScale(o: { positive?: readonly string[]; negative?: readonly string[]; requested?: number }): CfgResolution {
  const pos = new Set((o.positive ?? []).map((t) => t.trim()).filter(Boolean)).size;
  const neg = new Set((o.negative ?? []).map((t) => t.trim()).filter(Boolean)).size;
  const issues: ParamIssue[] = [];
  const issue = (code: string, severity: ParamIssue['severity'], message: string, resolution: string) =>
    issues.push({ code, severity, stage: 'pre-inference', params: ['CFG', 'Style tags'], message, resolution });
  // a value you typed is sent as typed (only the input range applies); the risks are reported
  if (fin(o.requested)) {
    const req = o.requested;
    const cfg = clamp(req, CFG_TYPED_MIN, CFG_TYPED_MAX);
    if (cfg !== req) issue('cfg-range', 'warn', `CFG ${req} is outside ${CFG_TYPED_MIN}–${CFG_TYPED_MAX}.`, `cfg_scale ${cfg} is sent.`);
    const kept = 'Kept as you set it.';
    if (!pos && !neg) {
      if (cfg !== CFG_NEUTRAL) issue('cfg-without-tags', 'info', `CFG ${cfg} has no style tags to act on.`, `${kept} V32 behaves as trained (cfg 1) only without it.`);
    } else if (!pos) {
      if (cfg > CFG_NEGATIVE_ONLY_MAX) issue('cfg-negative-only', 'warn', `CFG ${cfg} with only avoided tags pushes V32 away from them with nothing to aim for, which can collapse its output (empty measures, collapsed lanes).`, `${kept} The automatic value would be ${CFG_NEGATIVE_ONLY}.`);
      else if (cfg < CFG_NEUTRAL) issue('cfg-below-one', 'info', `CFG ${cfg} below 1 moves towards the avoided tags.`, kept);
    } else {
      const heavy = neg > pos * 2 + 1;
      const hi = heavy ? CFG_NEGATIVE_HEAVY_MAX : CFG_MAX;
      if (cfg < CFG_NEUTRAL) issue('cfg-below-one', 'info', `CFG ${cfg} below 1 weakens the tags you asked for and favours the avoided ones.`, kept);
      else if (cfg > hi) {
        issue(heavy ? 'cfg-negative-heavy' : 'cfg-too-high', 'warn',
          heavy ? `CFG ${cfg} with ${neg} avoided tags against ${pos} asked-for tags mostly pushes away from the avoided ones.` : `CFG ${cfg} is above the stable range of V32 (up to ${hi}).`,
          `${kept} Expect stray or missing notes; ${hi} or less is stable.`);
      }
    }
    return { cfg: +cfg.toFixed(3), issues };
  }
  // automatic: adapts to the tags actually sent
  if (!pos && !neg) return { cfg: CFG_NEUTRAL, issues };
  if (!pos) return { cfg: CFG_NEGATIVE_ONLY, issues };
  return { cfg: CFG_POSITIVE, issues };
}

// ------------------------------------------------------------------ tag hygiene

/** a tag both asked for and avoided: asking wins (it is the more specific wish) */
export function dedupeTags(tags: readonly string[], avoid: readonly string[]): { tags: string[]; avoid: string[]; issues: ParamIssue[] } {
  const t = [...new Set(tags.map((x) => x.trim()).filter(Boolean))];
  const both = new Set(t);
  const a: string[] = [];
  const issues: ParamIssue[] = [];
  for (const x of new Set(avoid.map((y) => y.trim()).filter(Boolean))) {
    if (both.has(x)) {
      issues.push({ code: 'tag-both-ways', severity: 'info', stage: 'pre-inference', params: ['Style tags'], message: `${x} is both asked for and avoided.`, resolution: 'Asked for; removed from the avoided tags.' });
    } else a.push(x);
  }
  return { tags: t, avoid: a, issues };
}

// ------------------------------------------------------------------ star estimates (from the rater itself)

const starCache = new Map<string, number>();

type RowFn = (i: number, K: number) => number[];
const PATTERN_ROWS: Record<'roll' | 'trill' | 'jumptrill' | 'split' | 'jack', RowFn> = {
  roll: (i, K) => [i % K],
  trill: (i, K) => [i % Math.min(2, K)],
  jumptrill: (i, K) => (K < 4 ? [i % K] : i % 2 ? [0, 1] : [2, 3]),
  split: (i, K) => (K < 4 ? [i % K] : i % 2 ? [0, K - 1] : [1, K - 2]),
  jack: () => [0],
};

/** stars of a clean synthetic 12 s chart of one shape at `nps` (this project's own rater) */
function shapeStars(shape: keyof typeof PATTERN_ROWS, nps: number, K: number): number {
  const key = `${shape}:${K}:${nps.toFixed(2)}`;
  const hit = starCache.get(key);
  if (hit !== undefined) return hit;
  const rows: number[][] = [];
  let notes = 0;
  const total = Math.max(1, Math.round(nps * 12));
  while (notes < total) { const r = PATTERN_ROWS[shape](rows.length, K); rows.push(r); notes += r.length; }
  const gap = 12000 / rows.length;
  const map = createBeatmap({ keys: K, bpm: 120 });
  const out: Note[] = [];
  rows.forEach((r, k) => { for (const c of new Set(r)) out.push(makeNote(1000 + k * gap, c)); });
  map.notes = out;
  const s = starRating(map).stars;
  starCache.set(key, s);
  return s;
}

/**
 * Bounds on the stars a chart at `nps` notes per second can have in `keys` keys, from clean
 * synthetic charts rated by this project's own rater: 'easiest' takes the easiest shape (rolls,
 * or jumptrills when chords are allowed), 'hardest' the hardest (one-hand trills; single-column
 * jacks when fast jacks are allowed). Used only to flag targets that the density bounds rule out.
 */
export function starsAtNps(nps: number, keys: number, bound: 'easiest' | 'hardest' = 'easiest', o: { chords?: boolean; jacks?: boolean } = {}): number {
  const K = clamp(Math.round(keys), 1, 18);
  const n = Math.max(0, nps);
  if (n <= 0) return 0;
  if (bound === 'easiest') {
    const shapes: (keyof typeof PATTERN_ROWS)[] = o.chords !== false && K >= 4 ? ['roll', 'jumptrill'] : ['roll'];
    return Math.min(...shapes.map((sh) => shapeStars(sh, n, K)));
  }
  const shapes: (keyof typeof PATTERN_ROWS)[] = ['roll', 'trill', 'split', ...(o.jacks ? ['jack' as const] : [])];
  return Math.max(...shapes.map((sh) => shapeStars(sh, n, K)));
}

// ------------------------------------------------------------------ sections

export interface ResolvedSection {
  id: string;
  /** the target the model / generator is asked for after the rules (XXY) */
  stars: number;
  /** what the user asked for */
  requestedStars: number;
  pattern: SectionPatternId;
  /** V32 descriptors: pattern preset + section tags + reference tags */
  tags: string[];
  avoid: string[];
  lnRatio: number;
  constraints: SectionConstraints | undefined;
  /** the section's natural NPS ceiling, when known */
  ceilingNps?: number;
  issues: ParamIssue[];
}

const LN_PATTERN_MIN: Partial<Record<SectionPatternId, number>> = { 'ln-full': 0.45, 'ln-inverse': 0.45, 'ln-hybrid': 0.12 };
const RICE_PATTERNS = new Set<SectionPatternId>(['stream', 'jumpstream', 'handstream', 'chordjack', 'stamina', 'bursts']);

/** the natural NPS ceiling of the song over [t0, t1) (time-weighted over the overlapping ceiling sections) */
export function ceilingNpsFor(ceiling: Pick<SongCeilingProfile, 'sections'> | null | undefined, t0: number, t1: number): number | undefined {
  if (!ceiling?.sections?.length || !(t1 > t0)) return undefined;
  let w = 0, s = 0;
  for (const c of ceiling.sections) {
    const ov = Math.min(t1, c.t1) - Math.max(t0, c.t0);
    if (ov > 0 && fin(c.maxNps)) { w += ov; s += ov * c.maxNps; }
  }
  return w > 0 ? +(s / w).toFixed(2) : undefined;
}

/**
 * Normalize one section's settings by the priority rules above. Pure; the input is not changed.
 */
export function resolveSection(sec: SectionSpec, ctx: {
  keys: number;
  /** song-level target when the section has none (XXY) */
  defaultStars: number;
  tolerance?: number;
  respectCeiling?: boolean;
  ceiling?: Pick<SongCeilingProfile, 'sections' | 'recommendedMaxSr'> | null;
  /** song-level asked-for / avoided tags (Style tags, CLI --tags) merged into every section */
  tags?: readonly string[];
  avoid?: readonly string[];
  /** Advanced: jack tolerance 0..1 (0.5 neutral) */
  jackTolerance?: number;
  forcePatterns?: boolean;
}): ResolvedSection {
  const K = clamp(Math.round(ctx.keys), 1, 18);
  const tol = clamp(fin(ctx.tolerance) ? ctx.tolerance : 0.15, 0.05, 1);
  const issues: ParamIssue[] = [];
  const add = (i: Omit<ParamIssue, 'sectionId' | 'sectionName'>) => issues.push({ ...i, sectionId: sec.id, sectionName: sec.name });
  const requestedStars = fin(sec.stars) && sec.stars > 0 ? sec.stars : ctx.defaultStars;
  const isBreak = sec.isBreak || sec.pattern === 'break';
  if (isBreak) {
    const c = sec.constraints;
    if (c && (fin(c.minNps) && c.minNps > 0 || fin(c.minChord) && c.minChord > 1 || fin(c.lnRatio) && c.lnRatio > 0)) {
      add({ code: 'break-constraints', severity: 'info', stage: 'post-process', params: ['Min NPS', 'Min chord', 'LN %'], message: 'A break section has note constraints.', resolution: 'Breaks always stay empty; the constraints are ignored.' });
    }
    return { id: sec.id, stars: 0, requestedStars: 0, pattern: 'break', tags: [], avoid: [], lnRatio: 0, constraints: { maxNps: 0, maxChord: 1 }, issues };
  }

  let pattern: SectionPatternId = sec.pattern;
  const preset = getSectionPattern(pattern);
  const c: SectionConstraints = { ...(sec.constraints ?? {}) };

  // 1. physical limits
  for (const k of ['minNps', 'maxNps'] as const) {
    if (c[k] !== undefined && !(fin(c[k]) && c[k]! > 0)) delete c[k];
  }
  for (const k of ['minChord', 'maxChord'] as const) {
    if (c[k] === undefined) continue;
    if (!fin(c[k])) { delete c[k]; continue; }
    const v = Math.round(c[k]!);
    const capped = clamp(v, 1, K);
    if (capped !== v) {
      add({ code: 'chord-over-keys', severity: 'warn', stage: 'post-process', params: [k === 'minChord' ? 'Min chord' : 'Max chord'], message: `${k === 'minChord' ? 'Min' : 'Max'} chord ${v} does not fit ${K}K.`, resolution: `Set to ${capped}.` });
    }
    c[k] = capped;
  }
  if (c.lnRatio !== undefined) {
    if (!fin(c.lnRatio)) delete c.lnRatio;
    else c.lnRatio = clamp(c.lnRatio, 0, 1);
  }

  // 3. strict constraints among themselves: Max wins over Min
  if (fin(c.minNps) && fin(c.maxNps) && c.minNps > c.maxNps) {
    add({ code: 'min-gt-max-nps', severity: 'warn', stage: 'post-process', params: ['Min NPS', 'Max NPS'], message: `Min NPS ${c.minNps} is above Max NPS ${c.maxNps}.`, resolution: `Max wins: Min NPS lowered to ${c.maxNps}.` });
    c.minNps = c.maxNps;
  }
  if (fin(c.minChord) && fin(c.maxChord) && c.minChord > c.maxChord) {
    add({ code: 'min-gt-max-chord', severity: 'warn', stage: 'post-process', params: ['Min chord', 'Max chord'], message: `Min chord ${c.minChord} is above Max chord ${c.maxChord}.`, resolution: `Max wins: Min chord lowered to ${c.maxChord}.` });
    c.minChord = c.maxChord;
  }

  // 5. pattern intent vs the strict constraints
  let tags = [...preset.aiTags, ...(sec.tags ?? []), ...(sec.reference?.detectedTags ?? []), ...(ctx.tags ?? [])];
  let avoid = [...preset.avoidTags, ...(sec.avoid ?? []), ...(ctx.avoid ?? [])];
  const chordTag = (t: string) => /chordjack|chordstream|handstream|jumpstream|quadstream/.test(t);
  const lnTag = (t: string) => /\bLN\b|hybrid/.test(t);
  if (fin(c.maxChord) && c.maxChord <= 1 && K >= 2 && (pattern === 'chordjack' || pattern === 'handstream' || pattern === 'jumpstream')) {
    add({ code: 'chord-pattern-single', severity: 'warn', stage: 'pre-inference', params: ['Pattern', 'Max chord'], message: `${preset.label} needs chords, but Max chord is 1.`, resolution: 'Max chord wins: the chord tags are not sent, so the model is not asked for chords that would be cut.' });
    tags = tags.filter((t) => !chordTag(t));
  }
  if (pattern === 'chordjack' && c.allowJacks === false) {
    add({ code: 'chordjack-jacks', severity: 'warn', stage: 'post-process', params: ['Pattern', 'Allow fast jacks'], message: 'Chordjack is made of repeated columns, but you turned fast jacks off.', resolution: 'Your setting wins: fast jacks stay off, so repeats that come too fast move to a neighbouring column. Turn fast jacks on for real chordjacks.' });
  }
  const lnMin = LN_PATTERN_MIN[pattern];
  if (lnMin !== undefined && fin(c.lnRatio) && c.lnRatio < lnMin) {
    add({ code: 'ln-pattern-low-ln', severity: 'warn', stage: 'post-process', params: ['Pattern', 'LN %'], message: `${preset.label} needs long notes, but LN % is ${Math.round(c.lnRatio * 100)}.`, resolution: `LN % wins: the section is generated as Auto with ${Math.round(c.lnRatio * 100)}% LN and no LN conversion.` });
    pattern = 'auto';
    tags = tags.filter((t) => !lnTag(t));
  }
  if (RICE_PATTERNS.has(pattern) && fin(c.lnRatio) && c.lnRatio >= 0.5) {
    add({ code: 'ln-on-rice-pattern', severity: 'info', stage: 'pre-inference', params: ['Pattern', 'LN %'], message: `${preset.label} is a rice pattern, but LN % is ${Math.round(c.lnRatio * 100)}.`, resolution: 'LN % wins: LN tags are no longer avoided in this section.' });
    avoid = avoid.filter((t) => !lnTag(t));
  }
  if (fin(c.lnRatio) && c.lnRatio === 0) avoid = avoid.filter((t) => t !== 'style/LN density');
  if (K === 1 && fin(c.minChord) && c.minChord > 1) c.minChord = 1;
  if (ctx.forcePatterns && sec.reference?.shapeMix) {
    add({ code: 'force-over-reference', severity: 'info', stage: 'post-process', params: ['Force my patterns', 'Reference chart'], message: 'Force my patterns and a reference chart both set the shapes.', resolution: "Force my patterns wins; the reference chart still sets stars, NPS, chords and LN %." });
  }
  if (fin(ctx.jackTolerance) && ctx.jackTolerance <= 0.25 && c.allowJacks === true) {
    add({ code: 'jacks-vs-tolerance', severity: 'info', stage: 'post-process', params: ['Allow fast jacks', 'Jack tolerance'], message: 'This section allows fast jacks, but Jack tolerance is low.', resolution: 'The section setting wins inside the section.' });
  }

  // 4. song ceiling (does not override typed constraints)
  const ceilingNps = ceilingNpsFor(ctx.ceiling, sec.t0, sec.t1);
  if (ctx.respectCeiling && fin(ceilingNps) && fin(c.minNps) && c.minNps > ceilingNps * 1.05) {
    add({ code: 'min-nps-over-ceiling', severity: 'warn', stage: 'post-process', params: ['Min NPS', 'Song ceiling'], message: `Min NPS ${c.minNps} is above this part's natural ceiling of ${ceilingNps.toFixed(1)} NPS.`, resolution: 'Your Min NPS wins (strict constraints rank above the ceiling); expect notes on weaker sounds. Lower it or turn on Allow overmapping to silence this.' });
  }
  let stars = clamp(requestedStars, 0.5, 12.5);
  if (ctx.respectCeiling && ctx.ceiling && fin(ctx.ceiling.recommendedMaxSr) && stars > ctx.ceiling.recommendedMaxSr + tol) {
    add({ code: 'stars-over-ceiling', severity: 'warn', stage: 'pre-inference', params: ['Target ★', 'Song ceiling'], message: `★${stars.toFixed(2)} is above the song's natural ceiling ★${ctx.ceiling.recommendedMaxSr.toFixed(2)}.`, resolution: `Your ★${stars.toFixed(2)} is kept (your settings win over the ceiling); expect notes on weaker sounds. Lower it to ★${ctx.ceiling.recommendedMaxSr.toFixed(2)} for a natural density.` });
  }

  // 6. target stars vs what the density bounds leave reachable
  const chordsOk = !(fin(c.maxChord) && c.maxChord <= 1);
  if (fin(c.maxNps)) {
    const hi = starsAtNps(c.maxNps, K, 'hardest', { jacks: c.allowJacks === true || pattern === 'chordjack' });
    if (hi + tol < stars) {
      add({ code: 'max-nps-caps-stars', severity: 'warn', stage: 'pre-inference', params: ['Max NPS', 'Target ★'], message: `Max NPS ${c.maxNps} allows at most about ★${hi.toFixed(1)} in ${K}K, below the target ★${stars.toFixed(2)}.`, resolution: `Max NPS wins: the model is asked for ★${hi.toFixed(2)} so its notes are not thinned away afterwards.` });
      stars = Math.max(0.5, +hi.toFixed(2));
    }
  }
  if (fin(c.minNps)) {
    const lo = starsAtNps(c.minNps, K, 'easiest', { chords: chordsOk });
    if (lo - tol > stars) {
      add({ code: 'min-nps-forces-stars', severity: 'warn', stage: 'pre-inference', params: ['Min NPS', 'Target ★'], message: `Min NPS ${c.minNps} already makes about ★${lo.toFixed(1)} in ${K}K, above the target ★${stars.toFixed(2)}.`, resolution: `Min NPS wins: the model is asked for ★${lo.toFixed(2)} so it writes that density itself instead of having notes added.` });
      stars = Math.min(12.5, +lo.toFixed(2));
    }
  }

  const lnRatio = fin(c.lnRatio) ? c.lnRatio : getSectionPattern(pattern).defaultLnRatio;
  const d = dedupeTags(tags, avoid);
  for (const i of d.issues) add(i);
  const constraints = Object.keys(c).length ? c : undefined;
  return { id: sec.id, stars: +stars.toFixed(2), requestedStars, pattern, tags: d.tags, avoid: d.avoid, lnRatio, constraints, ceilingNps, issues };
}

// ------------------------------------------------------------------ whole request

export interface GenerationParamsInput {
  engine: 'ai' | 'mug' | 'builtin' | 'sound';
  keys: number;
  /** target, XXY SR */
  stars: number;
  tolerance?: number;
  respectCeiling?: boolean;
  ceiling?: Pick<SongCeilingProfile, 'sections' | 'recommendedMaxSr' | 'genre'> | null;
  /** Style card */
  style?: string;
  lnRatio?: number;
  tags?: readonly string[];
  avoid?: readonly string[];
  shapeMix?: Record<string, number> | null;
  forcePatterns?: boolean;
  /** AI Advanced Settings (normalized or raw) */
  advanced?: { model?: { temperature?: number; topP?: number; cfgScale?: number; timeshiftBias?: number }; keystroke?: { jackTolerance?: number } } | null;
  sections?: readonly SectionSpec[];
  /** song-level tags also go into every section (CLI); the Studio keeps them per section */
  sectionsInheritTags?: boolean;
}

export interface ResolvedGenerationParams {
  keys: number;
  stars: number;
  requestedStars: number;
  tolerance: number;
  lnRatio?: number;
  tags: string[];
  avoid: string[];
  cfgScale: number;
  sections: ResolvedSection[];
  issues: ParamIssue[];
}

/**
 * resolveGenerationParams: the one place where Target ★ / MSD ± tolerance, sections, presets,
 * Style card, pattern mix, forced patterns, the song ceiling, reference charts and AI Advanced
 * Settings meet. Every engine runs it first; the issues go to the UI badges and the CLI log.
 */
export function resolveGenerationParams(i: GenerationParamsInput): ResolvedGenerationParams {
  const issues: ParamIssue[] = [];
  const K = clamp(Math.round(fin(i.keys) ? i.keys : 4), 1, 18);
  if (K !== i.keys) issues.push({ code: 'keys-range', severity: 'warn', stage: 'pre-inference', params: ['Keys'], message: `${i.keys} keys is outside 1K–18K.`, resolution: `Using ${K}K.` });
  const tolerance = clamp(fin(i.tolerance) ? i.tolerance : 0.1, 0.05, 1);
  const requestedStars = fin(i.stars) ? i.stars : 3.5;
  let stars = clamp(requestedStars, 0.5, 12.5);
  if (stars !== requestedStars) issues.push({ code: 'stars-range', severity: 'warn', stage: 'pre-inference', params: ['Target ★'], message: `★${requestedStars} is outside 0.5–12.5.`, resolution: `Using ★${stars}.` });
  const respect = i.respectCeiling !== false;
  if (i.ceiling && fin(i.ceiling.recommendedMaxSr) && stars > i.ceiling.recommendedMaxSr + tolerance) {
    if (respect) {
      issues.push({ code: 'stars-over-ceiling', severity: 'warn', stage: 'pre-inference', params: ['Target ★', 'Song ceiling'], message: `★${stars.toFixed(2)} is above the ${i.ceiling.genre ?? 'song'} ceiling ★${i.ceiling.recommendedMaxSr.toFixed(2)}.`, resolution: `Your ★${stars.toFixed(2)} is kept (your settings win over the ceiling); expect notes on weaker sounds. Lower it to ★${i.ceiling.recommendedMaxSr.toFixed(2)} for a natural density.` });
    } else {
      issues.push({ code: 'overmapping-on', severity: 'info', stage: 'pre-inference', params: ['Target ★', 'Allow overmapping'], message: `★${stars.toFixed(2)} is above the song ceiling ★${i.ceiling.recommendedMaxSr.toFixed(2)}.`, resolution: 'Allow overmapping is on: the target is kept and expect notes on weak sounds.' });
    }
  }
  let tags = [...(i.tags ?? [])];
  let avoid = [...(i.avoid ?? [])];
  if (respect && tags.includes('style/dump')) {
    issues.push({ code: 'dump-needs-overmap', severity: 'warn', stage: 'pre-inference', params: ['Style tags', 'Song ceiling'], message: 'style/dump asks for notes on nearly every sound, past the song ceiling.', resolution: 'Sent as you asked (your tags win over the ceiling); expect a dense chart.' });
  }
  const dd = dedupeTags(tags, avoid);
  tags = dd.tags; avoid = dd.avoid; issues.push(...dd.issues);
  if (i.forcePatterns && i.shapeMix && i.style && i.style !== 'auto' && i.style !== 'balanced') {
    issues.push({ code: 'force-style-and-mix', severity: 'info', stage: 'post-process', params: ['Force my patterns', 'Style card', 'Pattern mix'], message: 'Forced patterns use both the Style card and the Pattern mix.', resolution: 'The Pattern mix sets the shares; the Style card sets the chord sizes.' });
  }
  if (i.style === 'ln' && fin(i.lnRatio) && i.lnRatio < 0.15 && i.engine !== 'ai') {
    issues.push({ code: 'ln-style-low-ln', severity: 'info', stage: 'post-process', params: ['Style card', 'Long notes'], message: `The LN style with Long notes at ${Math.round(i.lnRatio * 100)}%.`, resolution: 'The Long notes slider wins for the share of holds.' });
  }
  const m = i.advanced?.model ?? {};
  if (fin(m.timeshiftBias) && m.timeshiftBias < 0 && (i.sections ?? []).some((s) => fin(s.constraints?.maxNps))) {
    issues.push({ code: 'timeshift-vs-max-nps', severity: 'info', stage: 'pre-inference', params: ['Timeshift bias', 'Max NPS'], message: 'A negative timeshift bias asks for denser notes while a section caps NPS.', resolution: 'Max NPS wins in those sections after generation.' });
  }
  if (fin(m.temperature) && m.temperature > 1.2) {
    issues.push({ code: 'temperature-high', severity: 'info', stage: 'pre-inference', params: ['Temperature'], message: `Temperature ${m.temperature} makes V32 sample far from its training data.`, resolution: 'Kept as set; expect stray notes. Best of 2–3 helps.' });
  }
  const cfg = i.engine === 'ai' ? resolveCfgScale({ positive: tags, negative: avoid, requested: m.cfgScale }) : { cfg: CFG_NEUTRAL, issues: [] };
  issues.push(...cfg.issues);
  const sections = (i.sections ?? []).map((s) => resolveSection(s, {
    keys: K, defaultStars: stars, tolerance, respectCeiling: respect, ceiling: i.ceiling,
    jackTolerance: i.advanced?.keystroke?.jackTolerance, forcePatterns: i.forcePatterns,
    ...(i.sectionsInheritTags ? { tags, avoid } : {}),
  }));
  for (const s of sections) issues.push(...s.issues);
  return { keys: K, stars: +stars.toFixed(2), requestedStars, tolerance, lnRatio: fin(i.lnRatio) ? clamp(i.lnRatio, 0, 1) : undefined, tags, avoid, cfgScale: cfg.cfg, sections, issues };
}

/** one log line per issue, for the CLI and the job log */
export function formatIssue(i: ParamIssue): string {
  return `${i.severity === 'warn' ? 'warning' : 'note'}: ${i.sectionName ? `[${i.sectionName}] ` : ''}${i.message} ${i.resolution} (${i.params.join(' + ')}; ${STAGE_LABEL[i.stage]})`;
}

// ------------------------------------------------------------------ section inference window

/**
 * V32 re-reads about 3.3 s of earlier notes (AI_WINDOW.lookback 0.2 of a 16.4 s window). A section
 * started cold at its own start has no such context, so its first seconds come out sparse or
 * unrelated to what came before. Starting the model earlier and keeping only [t0, t1) gives the
 * seam the same context as the middle of a song; a short post-roll keeps the end from being cut
 * mid-phrase.
 */
export const SECTION_PREROLL_MS = 3300;
export const SECTION_POSTROLL_MS = 1000;

export function sectionInferenceWindow(t0: number, t1: number, durationMs?: number, o: { prerollMs?: number; postrollMs?: number } = {}): { start: number; end: number; preroll: number; postroll: number } {
  const pre = Math.max(0, o.prerollMs ?? SECTION_PREROLL_MS);
  const post = Math.max(0, o.postrollMs ?? SECTION_POSTROLL_MS);
  const start = Math.max(0, Math.round(t0 - pre));
  const end = Math.round(fin(durationMs) && durationMs > 0 ? Math.min(durationMs, t1 + post) : t1 + post);
  return { start, end, preroll: Math.round(t0 - start), postroll: Math.round(end - t1) };
}

/** keep only the notes that start inside [t0, t1) (the pre-/post-roll was context only) */
export function keepRange(map: Beatmap, t0: number, t1: number): Beatmap {
  return { ...map, notes: map.notes.filter((n) => n.time >= t0 && n.time < t1) };
}
