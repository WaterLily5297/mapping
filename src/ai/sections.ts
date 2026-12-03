/**
 * Part-by-Part (Section-by-Section) Chart Planning, Pattern Presets with Visual Examples,
 * Reference Chart Analysis, Strict Per-Section Constraints, and Clean Seam Stitching (1K–18K).
 *
 * Pure TypeScript (browser + Node). Never touches `src/vibe/*` and never imports `src/analysis/feel*`.
 */
import {
  type Beatmap, type Note, cloneBeatmap, createBeatmap, getKeys, isLN, makeNote, parseOsu, sortNotes,
} from '../core/beatmap';
import { redLineAt, snapTime } from '../core/timing';
import { rng } from '../core/rng';
import { fixOverlaps, breakFastJacks, lnConvert, fullLN, inverseLN } from '../tools/transforms';
import { dirt } from '../tools/cleanliness';
import { analyzeKinematics } from '../analysis/kinematics';
import { starRating } from '../analysis/difficulty';
import { computeMsd } from '../analysis/msd';
import { classifyPatterns } from '../analysis/patterns';
import { analyzeShapes, type ShapeMix } from '../analysis/shapes';
import {
  applyArrangementToSelection,
  getReferenceById,
  type PatternReference,
} from '../analysis/patternlib';
import { placeColumns, STYLES, type PlannedRow, type Style } from '../automap/patternize';
import type { StyleChoice } from '../automap/generate';
import type { AudioProfile } from '../automap/audiofeatures';
import { estimateSongCeiling, type SongCeilingProfile } from '../automap/songceiling';
import { limits } from '../automap/sounddriven';
import { alignLnReleases } from '../automap/phrasemotif';
import { MANIA_DESCRIPTORS } from './descriptors';
import { MAPPERS } from './mappers';
import type { AiAdvancedSettings } from './advanced';

export type SectionPatternId =
  | 'auto'
  | 'stream'
  | 'jumpstream'
  | 'handstream'
  | 'chordjack'
  | 'tech'
  | 'bursts'
  | 'ln-hybrid'
  | 'ln-full'
  | 'ln-inverse'
  | 'stamina'
  | 'break';

export interface SectionPatternPreset {
  id: SectionPatternId;
  label: string;
  shortLabel: string;
  /** Plain-English summary of how this pattern plays and feels. */
  summary: string;
  /** Validated Mapperatorinator V32 descriptors (checked against MANIA_DESCRIPTORS). */
  aiTags: string[];
  /** Validated negative descriptors used only when this specific pattern is requested. */
  avoidTags: string[];
  /** Matching QuickRules style. */
  quickStyle: StyleChoice;
  /** Suggested hold-note fraction (0..1). */
  defaultLnRatio: number;
  /** Suggested default chord cap for a key count (1K–18K). */
  defaultMaxChord: (keys: number) => number;
  /** Target shape mix (analysis/shapes.ts) for QuickRules & previews. */
  shapeMix?: Partial<ShapeMix>;
}

const cap = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(x)));

export const SECTION_PATTERNS: SectionPatternPreset[] = [
  {
    id: 'auto',
    label: 'Auto (Natural)',
    shortLabel: 'Auto',
    summary: 'Follows the music naturally without forcing a single pattern archetype.',
    aiTags: [],
    avoidTags: [],
    quickStyle: 'auto',
    defaultLnRatio: 0.10,
    defaultMaxChord: (k) => cap(k <= 4 ? Math.min(k, 3) : Math.ceil(k / 2), 1, k),
  },
  {
    id: 'stream',
    label: 'Clean Stream',
    shortLabel: 'Stream',
    summary: 'Continuous single-note rolls, stairs & trills; minimal chords, agile finger flow.',
    aiTags: ['skillset/streams'],
    avoidTags: ['style/chordjack', 'style/longjack'],
    quickStyle: 'stream',
    defaultLnRatio: 0.05,
    defaultMaxChord: (k) => (k <= 4 ? 1 : Math.min(2, k)),
    shapeMix: { roll: 0.44, trill: 0.28, stream: 0.22, anchor: 0.06 },
  },
  {
    id: 'jumpstream',
    label: 'Jumpstream',
    shortLabel: 'JS',
    summary: 'Steady streams anchored by 2-note jumps on beats and half-beats.',
    aiTags: ['style/jumpstream'],
    avoidTags: ['style/longjack'],
    quickStyle: 'jumpstream',
    defaultLnRatio: 0.05,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(3, Math.ceil(k * 0.45)), 1, k),
    shapeMix: { roll: 0.32, chordstream: 0.36, trill: 0.18, anchor: 0.14 },
  },
  {
    id: 'handstream',
    label: 'Handstream',
    shortLabel: 'HS',
    summary: 'Dense high-energy streams with 3-note hands (or wide multi-K chords) on accents.',
    aiTags: ['style/handstream'],
    avoidTags: ['style/longjack'],
    quickStyle: 'jumpstream',
    defaultLnRatio: 0.05,
    defaultMaxChord: (k) => cap(k <= 4 ? Math.min(k, 3) : Math.min(5, Math.ceil(k * 0.55)), 1, k),
    shapeMix: { chordstream: 0.42, chordroll: 0.24, roll: 0.20, bracket: 0.14 },
  },
  {
    id: 'chordjack',
    label: 'Chordjack',
    shortLabel: 'CJ',
    summary: 'Punchy repeated chords sharing columns; strong rhythmic impact and wrist drive.',
    aiTags: ['style/chordjack'],
    avoidTags: ['style/LN density'],
    quickStyle: 'chordjack',
    defaultLnRatio: 0.02,
    defaultMaxChord: (k) => cap(k <= 4 ? Math.min(k, 3) : Math.min(6, Math.ceil(k * 0.6)), 1, k),
    shapeMix: { chordjack: 0.56, chordstream: 0.28, anchor: 0.16 },
  },
  {
    id: 'tech',
    label: 'Tech / Splits & Snaps',
    shortLabel: 'Tech',
    summary: 'Split trills, brackets, anchors, triplets & irregular accent rhythms.',
    aiTags: ['skillset/tech', 'tech/complex snap'],
    avoidTags: ['style/longjack'],
    quickStyle: 'tech',
    defaultLnRatio: 0.15,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(4, Math.ceil(k * 0.45)), 1, k),
    shapeMix: { splittrill: 0.26, bracket: 0.22, anchor: 0.22, jumptrill: 0.16, roll: 0.14 },
  },
  {
    id: 'bursts',
    label: 'Bursts & Fills',
    shortLabel: 'Bursts',
    summary: 'Short crisp stream bursts & mini-jacks separated by clean breathing room.',
    aiTags: ['streams/bursts'],
    avoidTags: ['style/longjack'],
    quickStyle: 'balanced',
    defaultLnRatio: 0.10,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(3, Math.ceil(k * 0.4)), 1, k),
    shapeMix: { roll: 0.30, stream: 0.28, chordstream: 0.22, trill: 0.20 },
  },
  {
    id: 'ln-hybrid',
    label: 'LN Hybrid',
    shortLabel: 'Hybrid',
    summary: 'Balanced rice taps & sustained long notes with clean release coordination.',
    aiTags: ['style/LN mixed', 'style/generic hybrid'],
    avoidTags: ['style/chordjack'],
    quickStyle: 'ln',
    defaultLnRatio: 0.38,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(3, Math.ceil(k * 0.4)), 1, k),
    shapeMix: { stream: 0.30, roll: 0.26, chordstream: 0.24, anchor: 0.20 },
  },
  {
    id: 'ln-full',
    label: 'Full LN / Coordination',
    shortLabel: 'Full LN',
    summary: 'Dense overlapping long notes and release patterns testing finger independence.',
    aiTags: ['style/LN density', 'style/LN coordination', 'style/LN release'],
    avoidTags: ['style/chordjack'],
    quickStyle: 'ln',
    defaultLnRatio: 0.78,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(4, Math.ceil(k * 0.45)), 1, k),
  },
  {
    id: 'ln-inverse',
    label: 'Inverse LN',
    shortLabel: 'Inverse',
    summary: 'Holds fill the gaps between beats, releasing cleanly right before the next hit.',
    aiTags: ['gimmick/LN inverse', 'style/LN release'],
    avoidTags: ['style/chordjack'],
    quickStyle: 'ln',
    defaultLnRatio: 0.90,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(3, Math.ceil(k * 0.4)), 1, k),
  },
  {
    id: 'stamina',
    label: 'Stamina / Speed',
    shortLabel: 'Stamina',
    summary: 'Sustained fast streams and long endurance runs with clean hand alternation.',
    aiTags: ['streams/stamina', 'streams/speed', 'skillset/streams'],
    avoidTags: ['style/longjack'],
    quickStyle: 'stream',
    defaultLnRatio: 0.03,
    defaultMaxChord: (k) => cap(k <= 4 ? 2 : Math.min(3, Math.ceil(k * 0.35)), 1, k),
    shapeMix: { roll: 0.44, trill: 0.32, stream: 0.16, chordstream: 0.08 },
  },
  {
    id: 'break',
    label: 'Break / Rest (Empty)',
    shortLabel: 'Break',
    summary: 'Clean silence / musical rest — emits zero notes so the chart breathes where the music breaks.',
    aiTags: [],
    avoidTags: [],
    quickStyle: 'balanced',
    defaultLnRatio: 0,
    defaultMaxChord: () => 1,
  },
];

const PATTERN_BY_ID = new Map<SectionPatternId, SectionPatternPreset>(SECTION_PATTERNS.map((p) => [p.id, p]));
export const getSectionPattern = (id: SectionPatternId | string): SectionPatternPreset =>
  PATTERN_BY_ID.get(id as SectionPatternId) ?? SECTION_PATTERNS[0];

/**
 * Strict per-section generation constraints (all optional — omitted fields stay natural).
 */
export interface SectionConstraints {
  /** Guaranteed minimum average NPS inside the section (adds snapped, jack-safe notes if sparse). */
  minNps?: number;
  /** Hard maximum average NPS inside the section (thins weakest off-beat notes if exceeded). */
  maxNps?: number;
  /** Minimum chord size on strong downbeat accents (1..K). */
  minChord?: number;
  /** Hard maximum simultaneous chord size inside the section (1..K). */
  maxChord?: number;
  /** Target hold-note fraction in [0, 1]. */
  lnRatio?: number;
  /** Allow fast same-column jacks (< jackMs) inside this section (default follows pattern). */
  allowJacks?: boolean;
}

/**
 * Extracted musical/pattern profile of ANY user-loaded local reference chart (.osu / .osz).
 */
export interface ReferenceChartProfile {
  label: string;
  title: string;
  version: string;
  creator: string;
  keys: number;
  bpm: number;
  stars: number;
  msd: number;
  dominantSkillset: string;
  avgNps: number;
  peakNps: number;
  minActiveNps: number;
  lnRatio: number;
  maxChord: number;
  meanChord: number;
  shapeMix: ShapeMix;
  detectedTags: string[];
  suggestedPreset: SectionPatternId;
  matchedMapperId?: number;
}

/**
 * User-editable specification for one section of a song.
 */
export interface SectionSpec {
  id: string;
  name: string;
  t0: number;
  t1: number;
  mood: 'Calm' | 'Groove' | 'Build' | 'Climax' | 'Break';
  isBreak: boolean;
  enabled: boolean;
  /** Target difficulty in XXY SR (Star Rating Rebirth). */
  stars: number;
  pattern: SectionPatternId;
  /** Extra user-chosen V32 descriptors for this section. */
  tags?: string[];
  avoid?: string[];
  constraints?: SectionConstraints;
  /** Optional reference chart profile guiding this section. */
  reference?: ReferenceChartProfile;
  /** Optional Pattern Reference Library entry ID pinned to guide this section's arrangement. */
  referencePatternId?: string;
  /** Human-readable name of the pinned Pattern Reference Library entry. */
  referencePatternName?: string;
  /** Optional recurring-section cluster ID from Audio Intelligence (e.g. Chorus B1 & B2 share one clusterId). */
  clusterId?: number;
  /** 1-based occurrence number inside `clusterId` (1 = first time, 2 = repeat, ...). */
  occurrence?: number;
  /** Optional per-section AI Advanced Settings override. */
  advanced?: Partial<AiAdvancedSettings>;
  /** Optional deterministic seed for regenerating this section independently. */
  seed?: number;
}

export interface SeamFixReport {
  lnsTrimmed: number;
  overlapsRemoved: number;
  seamJacksMoved: number;
  /** note heads / LN tails within one beat of a seam pulled back onto the beat grid (a few ms off) */
  notesSnapped?: number;
}

const GRID_DIVISORS = [1, 2, 3, 4, 6, 8, 12, 16];

/**
 * The nearest beat-grid time (1/1 … 1/16, including triplets) when `t` is within `maxDevMs` of it;
 * otherwise `t` unchanged (a deliberately unsnapped note stays where it is).
 */
export function snapNearGrid(map: Beatmap, t: number, maxDevMs = 6): number {
  let best = t, bestD = Infinity;
  for (const d of GRID_DIVISORS) {
    const s = snapTime(map, t, d);
    const dd = Math.abs(s - t);
    if (dd < bestD) { bestD = dd; best = s; }
  }
  return bestD <= maxDevMs ? Math.round(best) : t;
}

export interface SectionConstraintReport {
  notesAddedForMinNps: number;
  notesTrimmedForMaxNps: number;
  chordNotesTrimmed: number;
  chordNotesAdded: number;
  lnsAdjusted: number;
  jacksMoved: number;
}

// ------------------------------------------------------------------ 1. Visual Pattern Examples (1K–18K)

/**
 * Build a crisp 8-beat deterministic example mini-chart for any `SectionPatternId` and key count `1K–18K`,
 * used by the Studio UI to render live visual pattern previews right inside the section picker.
 */
export function buildPatternExample(presetId: SectionPatternId, keys: number): Note[] {
  const K = cap(keys, 1, 18);
  if (presetId === 'break') return [];
  const beat = 400; // 150 BPM visual preview
  const rows: PlannedRow[] = [];
  const sizes: number[] = [];

  for (let i = 0; i < 32; i++) {
    const onBeat = i % 4 === 0;
    const onHalf = i % 2 === 0;
    let s = 1;
    if (presetId === 'stream' || presetId === 'stamina') {
      s = presetId === 'stamina' && onBeat && K >= 4 && i % 8 === 0 ? 2 : 1;
    } else if (presetId === 'jumpstream') {
      s = onBeat ? Math.min(K, 2) : onHalf && i % 8 === 2 && K >= 6 ? 2 : 1;
    } else if (presetId === 'handstream') {
      s = onBeat ? Math.min(K, K >= 7 ? 4 : 3) : onHalf ? Math.min(K, 2) : 1;
    } else if (presetId === 'chordjack') {
      s = onHalf ? Math.min(K, onBeat ? (K >= 7 ? 4 : 3) : 2) : 0;
    } else if (presetId === 'tech') {
      s = i % 6 === 0 ? Math.min(K, 2) : i % 4 === 3 ? 0 : 1;
    } else if (presetId === 'bursts') {
      // 4-note burst then 4 ticks breath
      s = (i % 8) < 4 ? (onBeat ? Math.min(K, 2) : 1) : 0;
    } else if (presetId === 'ln-hybrid') {
      s = onBeat ? Math.min(K, 2) : onHalf ? 1 : (i % 8 === 3 ? 1 : 0);
    } else if (presetId === 'ln-full' || presetId === 'ln-inverse') {
      s = onHalf ? Math.min(K, onBeat ? 2 : 1) : 0;
    } else {
      // auto / balanced
      s = onBeat ? Math.min(K, 2) : onHalf ? 1 : (i % 8 === 1 ? 1 : 0);
    }
    sizes.push(cap(s, 0, K));
  }

  const preset = getSectionPattern(presetId);
  const styleKey: Style = preset.quickStyle === 'auto' ? 'balanced' : preset.quickStyle;
  const def = STYLES[styleKey];
  sizes.forEach((size, i) => {
    if (!size) return;
    rows.push({
      t: 200 + i * (beat / 4),
      size,
      centroid: 0.5 + 0.36 * Math.sin(i / 4.2),
      beatFrac: (i % 4) / 4,
      beatIndex: Math.floor(i / 4),
    });
  });
  const cols = placeColumns(rows, {
    keys: K,
    beatLen: beat,
    style: def,
    pitchFollow: 0.35,
    rand: rng(K * 47 + presetId.length * 13),
  });
  const m = createBeatmap({ keys: K, bpm: 150, offset: 200 });
  m.notes = sortNotes(rows.flatMap((r, i) => cols[i].map((c) => makeNote(r.t, c))));
  if (presetId === 'ln-hybrid') m.notes = lnConvert(m, { preset: 'hybrid', seed: 5 }).notes;
  else if (presetId === 'ln-full') m.notes = fullLN(m, { gapBeats: 0.25 }).notes;
  else if (presetId === 'ln-inverse') m.notes = inverseLN(m, { gapBeats: 0.125 }).notes;
  return sortNotes(m.notes);
}

// ------------------------------------------------------------------ 2. Reference Chart Analyzer

const KNOWN_V32_TAGS = new Set(MANIA_DESCRIPTORS.map((d) => d.tag));

/**
 * Analyze ANY local `.osu` chart text into a reusable ReferenceChartProfile (zero feelmodel imports).
 */
export function analyzeReferenceChart(osuText: string): ReferenceChartProfile {
  const map = parseOsu(osuText);
  const keys = getKeys(map);
  const notes = sortNotes(map.notes);
  const red = map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const bpm = red ? +(60000 / red.beatLength).toFixed(2) : 140;
  const sr = starRating(map).stars;
  const msd = computeMsd(map);
  const cls = classifyPatterns(map);
  const shapes = analyzeShapes(map);

  // Measure active NPS envelope (2-second sliding bins, excluding silent breaks)
  const firstT = notes[0]?.time ?? 0;
  const lastT = notes[notes.length - 1]?.time ?? firstT + 1000;
  const spanSec = Math.max(1, (lastT - firstT) / 1000);
  const avgNps = +(notes.length / spanSec).toFixed(2);
  const binNps: number[] = [];
  for (let t = firstT; t < lastT; t += 2000) {
    const cnt = notes.filter((n) => n.time >= t && n.time < t + 2000).length;
    if (cnt > 0) binNps.push(cnt / 2);
  }
  binNps.sort((a, b) => a - b);
  const peakNps = +(binNps[binNps.length - 1] ?? avgNps).toFixed(2);
  const minActiveNps = +(binNps[Math.floor(binNps.length * 0.15)] ?? avgNps * 0.5).toFixed(2);

  // Chord stats & LN share
  const rows: Note[][] = [];
  for (const n of notes) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(n.time - r[0].time) <= 3) r.push(n);
    else rows.push([n]);
  }
  const maxChord = rows.reduce((mx, r) => Math.max(mx, r.length), 1);
  const meanChord = rows.length ? +(notes.length / rows.length).toFixed(2) : 1;
  const lnCount = notes.filter((n) => isLN(n)).length;
  const lnRatio = notes.length ? +(lnCount / notes.length).toFixed(3) : 0;

  const detectedTags = cls.suggestedTags
    .map((x) => x.tag.trim())
    .filter((t) => KNOWN_V32_TAGS.has(t))
    .slice(0, 4);

  // Map detected tags/LN share to closest SectionPatternId
  let suggestedPreset: SectionPatternId = 'auto';
  const tagSet = new Set(detectedTags);
  if (tagSet.has('gimmick/LN inverse')) suggestedPreset = 'ln-inverse';
  else if (lnRatio >= 0.62 || tagSet.has('style/LN density')) suggestedPreset = 'ln-full';
  else if (lnRatio >= 0.25 || tagSet.has('style/LN mixed') || tagSet.has('style/generic hybrid')) suggestedPreset = 'ln-hybrid';
  else if (tagSet.has('style/chordjack') || tagSet.has('style/longjack')) suggestedPreset = 'chordjack';
  else if (tagSet.has('style/handstream') || tagSet.has('style/quadstream')) suggestedPreset = 'handstream';
  else if (tagSet.has('style/jumpstream')) suggestedPreset = 'jumpstream';
  else if (tagSet.has('skillset/tech') || tagSet.has('tech/complex snap')) suggestedPreset = 'tech';
  else if (tagSet.has('streams/stamina')) suggestedPreset = 'stamina';
  else if (tagSet.has('streams/bursts')) suggestedPreset = 'bursts';
  else if (tagSet.has('skillset/streams')) suggestedPreset = 'stream';

  const creator = (map.metadata.get('Creator') ?? '').trim();
  const title = (map.metadata.get('Title') ?? 'Reference').trim();
  const version = (map.metadata.get('Version') ?? `${keys}K`).trim();
  const matched = creator
    ? MAPPERS.find((m) => m.name?.toLowerCase() === creator.toLowerCase())
    : undefined;

  return {
    label: `${title} [${version}] (${keys}K ★${sr.toFixed(2)})`,
    title,
    version,
    creator,
    keys,
    bpm,
    stars: +sr.toFixed(2),
    msd: +msd.overall.toFixed(1),
    dominantSkillset: msd.dominant,
    avgNps,
    peakNps,
    minActiveNps,
    lnRatio,
    maxChord,
    meanChord,
    shapeMix: shapes.share,
    detectedTags,
    suggestedPreset,
    matchedMapperId: matched?.id,
  };
}

/**
 * Convert a ReferenceChartProfile into concrete per-section parameters scaled cleanly to `targetKeys`.
 */
export function settingsFromReference(ref: ReferenceChartProfile, targetKeys: number): {
  stars: number;
  pattern: SectionPatternId;
  tags: string[];
  constraints: SectionConstraints;
  mapperId?: number;
} {
  const K = cap(targetKeys, 1, 18);
  const chordScale = ref.keys > 0 ? K / ref.keys : 1;
  const maxChord = cap(Math.round(ref.maxChord * Math.min(1.35, Math.max(0.65, chordScale))), 1, K);
  const minChord = ref.meanChord >= 2.1 && K >= 4 ? 2 : 1;
  return {
    stars: +Math.max(0.5, Math.min(12.5, ref.stars)).toFixed(2),
    pattern: ref.suggestedPreset,
    tags: [...ref.detectedTags],
    constraints: {
      minNps: +Math.max(0.8, ref.minActiveNps).toFixed(1),
      maxNps: +Math.max(2.0, ref.peakNps * 1.08).toFixed(1),
      minChord,
      maxChord,
      lnRatio: ref.lnRatio,
      allowJacks: ref.suggestedPreset === 'chordjack' || ref.detectedTags.some((t) => /jack/.test(t)),
    },
    mapperId: ref.matchedMapperId,
  };
}

// ------------------------------------------------------------------ 3. Auto-Section Planner & User Editing Helpers

export function fmtSectionTime(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
}

export function parseSectionTime(str: string): number | null {
  const t = str.trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  const m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(t);
  if (!m) return null;
  return Math.round((Number(m[1]) * 60 + Number(m[2])) * 1000);
}

/**
 * Plan editable sections from Audio Intelligence sections + detected breaks (`MusicCues.breaks`)
 * + `SongCeilingProfile` so the user gets an immediately musical starting layout that rests on breaks.
 */
export function planSections(opts: {
  durationMs: number;
  bpm: number;
  offset?: number;
  keys: number;
  baseStars: number;
  audioProfile?: AudioProfile | null;
  breaks?: readonly { t0: number; t1: number }[];
  ceiling?: SongCeilingProfile | null;
  respectCeiling?: boolean;
}): SectionSpec[] {
  const dur = Math.max(1000, Math.round(opts.durationMs));
  const beatMs = 60000 / Math.max(40, Math.min(300, opts.bpm || 140));
  const barMs = beatMs * 4;
  const off = opts.offset ?? 0;
  const snapBar = (t: number) => {
    const snapped = Math.round(off + Math.round((t - off) / barMs) * barMs);
    return Math.max(0, Math.min(dur, snapped));
  };

  const ceiling = opts.ceiling ?? (opts.audioProfile ? estimateSongCeiling(opts.audioProfile, opts.bpm, opts.keys) : null);
  const baseSections: { t0: number; t1: number; mood: SectionSpec['mood']; label: string; maxSr: number; maxNps: number; maxChord: number; clusterId?: number; occurrence?: number }[] =
    ceiling?.sections.length
      ? ceiling.sections.map((s) => ({
          t0: s.t0,
          t1: s.t1,
          mood: s.mood,
          label: s.label,
          maxSr: s.maxSr,
          maxNps: s.maxNps,
          maxChord: s.maxChordSize,
          clusterId: s.clusterId,
          occurrence: s.occurrence,
        }))
      : (() => {
          const step = Math.max(8000, Math.round(dur / Math.max(2, Math.min(6, Math.round(dur / 20000)))));
          const out = [];
          for (let t = 0, i = 1; t < dur - 500; t += step, i++) {
            out.push({
              t0: t,
              t1: Math.min(dur, t + step),
              mood: 'Groove' as const,
              label: `Part ${i}`,
              maxSr: opts.baseStars,
              maxNps: 14,
              maxChord: cap(opts.keys <= 4 ? 2 : 3, 1, opts.keys),
            });
          }
          return out;
        })();

  // Carve out clear musical breaks (>= max(2.5s, 4 beats)) so V32 actually rests where the music breaks
  const minBreakMs = Math.max(2200, beatMs * 4);
  const longBreaks = (opts.breaks ?? [])
    .filter((b) => b.t1 - b.t0 >= minBreakMs && b.t0 > 1500 && b.t1 < dur - 1000)
    .sort((a, b) => a.t0 - b.t0);

  const pieces: typeof baseSections = [];
  for (const sec of baseSections) {
    let cursor = sec.t0;
    for (const br of longBreaks) {
      if (br.t1 <= cursor || br.t0 >= sec.t1) continue;
      const b0 = Math.max(cursor, snapBar(br.t0));
      const b1 = Math.min(sec.t1, snapBar(br.t1));
      if (b1 - b0 < minBreakMs * 0.75) continue;
      if (b0 - cursor >= 2500) {
        pieces.push({ ...sec, t0: cursor, t1: b0 });
      }
      pieces.push({
        t0: b0,
        t1: b1,
        mood: 'Break',
        label: 'Break / Rest',
        maxSr: 0,
        maxNps: 0,
        maxChord: 1,
      });
      cursor = b1;
    }
    if (sec.t1 - cursor >= 1200 || pieces.length === 0) {
      pieces.push({ ...sec, t0: cursor, t1: sec.t1 });
    } else if (pieces.length) {
      pieces[pieces.length - 1].t1 = sec.t1;
    }
  }

  // Convert into rich editable SectionSpec[]
  const globalRatio = ceiling ? opts.baseStars / Math.max(0.8, ceiling.recommendedMaxSr) : 1;
  return pieces.map((p, idx) => {
    const isBreak = p.mood === 'Break';
    const rawSr = isBreak
      ? 0
      : opts.respectCeiling !== false
        ? Math.min(opts.baseStars, p.maxSr)
        : Math.max(1.0, Math.min(12.5, p.maxSr * Math.max(0.75, globalRatio)));
    const stars = isBreak ? 0 : +(Math.round(rawSr * 20) / 20).toFixed(2);
    const pattern: SectionPatternId = isBreak
      ? 'break'
      : p.mood === 'Calm'
        ? 'ln-hybrid'
        : p.mood === 'Climax'
          ? (opts.keys >= 7 ? 'handstream' : 'jumpstream')
          : 'auto';
    return {
      id: `sec-${idx + 1}`,
      name: p.label,
      t0: Math.round(p.t0),
      t1: Math.round(p.t1),
      mood: p.mood,
      isBreak,
      enabled: true,
      stars,
      pattern,
      clusterId: isBreak ? undefined : p.clusterId,
      occurrence: isBreak ? undefined : p.occurrence,
      constraints: isBreak
        ? { maxNps: 0, maxChord: 1 }
        : {
            maxNps: opts.respectCeiling !== false ? +p.maxNps.toFixed(1) : undefined,
            maxChord: opts.respectCeiling !== false ? p.maxChord : undefined,
            lnRatio: getSectionPattern(pattern).defaultLnRatio,
          },
    };
  });
}

/** Split section `id` at `splitMs`, returning a new sorted section list. */
export function splitSection(sections: readonly SectionSpec[], id: string, splitMs: number): SectionSpec[] {
  const idx = sections.findIndex((s) => s.id === id);
  if (idx < 0) return [...sections];
  const s = sections[idx];
  const cut = Math.round(splitMs);
  if (cut <= s.t0 + 1000 || cut >= s.t1 - 1000) return [...sections];
  const left: SectionSpec = { ...s, t1: cut, name: `${s.name} (a)` };
  const right: SectionSpec = {
    ...s,
    id: `sec-${Date.now().toString(36)}-${Math.floor(Math.random() * 999)}`,
    t0: cut,
    name: `${s.name} (b)`,
    constraints: s.constraints ? { ...s.constraints } : undefined,
    tags: s.tags ? [...s.tags] : undefined,
    avoid: s.avoid ? [...s.avoid] : undefined,
  };
  return [...sections.slice(0, idx), left, right, ...sections.slice(idx + 1)];
}

/** Merge section `id` with the immediately following section. */
export function mergeWithNext(sections: readonly SectionSpec[], id: string): SectionSpec[] {
  const idx = sections.findIndex((s) => s.id === id);
  if (idx < 0 || idx >= sections.length - 1) return [...sections];
  const a = sections[idx], b = sections[idx + 1];
  const merged: SectionSpec = {
    ...a,
    t1: b.t1,
    isBreak: a.isBreak && b.isBreak,
    pattern: a.isBreak && !b.isBreak ? b.pattern : a.pattern,
    stars: a.isBreak && !b.isBreak ? b.stars : a.stars,
  };
  return [...sections.slice(0, idx), merged, ...sections.slice(idx + 2)];
}

/** Update a section's manual `[t0, t1]` range while keeping adjacent boundaries cleanly aligned. */
export function updateSectionRange(
  sections: readonly SectionSpec[],
  id: string,
  t0: number,
  t1: number,
  durationMs: number,
): SectionSpec[] {
  const idx = sections.findIndex((s) => s.id === id);
  if (idx < 0) return [...sections];
  const out = sections.map((s) => ({ ...s }));
  const lo = Math.max(0, Math.min(durationMs - 500, Math.round(t0)));
  const hi = Math.max(lo + 500, Math.min(durationMs, Math.round(t1)));
  out[idx].t0 = lo;
  out[idx].t1 = hi;
  if (idx > 0 && out[idx - 1].t1 > lo) out[idx - 1].t1 = Math.max(out[idx - 1].t0 + 500, lo);
  if (idx < out.length - 1 && out[idx + 1].t0 < hi) out[idx + 1].t0 = Math.min(out[idx + 1].t1 - 500, hi);
  return out.sort((a, b) => a.t0 - b.t0);
}

/**
 * Move the boundary between section `leftIndex` and the next one to `t` (both sections follow, so
 * no gap or overlap appears). Each keeps at least `minLenMs`. Returns a new array.
 */
export function moveBoundary(sections: readonly SectionSpec[], leftIndex: number, t: number, minLenMs = 500): SectionSpec[] {
  const out = sections.map((s) => ({ ...s }));
  const a = out[leftIndex], b = out[leftIndex + 1];
  if (!a || !b) return out;
  const x = Math.round(Math.max(a.t0 + minLenMs, Math.min(b.t1 - minLenMs, t)));
  a.t1 = x;
  b.t0 = x;
  return out;
}

/** Add a custom manual section range `[t0, t1]` into the plan (clipping/splitting any overlapping sections). */
export function addManualSection(
  sections: readonly SectionSpec[],
  t0: number,
  t1: number,
  defaults: Partial<SectionSpec> = {},
): SectionSpec[] {
  const lo = Math.max(0, Math.round(t0));
  const hi = Math.max(lo + 1000, Math.round(t1));
  const next: SectionSpec[] = [];
  for (const s of sections) {
    if (s.t1 <= lo || s.t0 >= hi) {
      next.push({ ...s });
    } else {
      if (s.t0 < lo - 500) next.push({ ...s, t1: lo });
      if (s.t1 > hi + 500) next.push({ ...s, id: `${s.id}-r`, t0: hi });
    }
  }
  const created: SectionSpec = {
    id: `sec-${Date.now().toString(36)}-${Math.floor(Math.random() * 999)}`,
    name: defaults.name ?? `Custom ${fmtSectionTime(lo)}–${fmtSectionTime(hi)}`,
    t0: lo,
    t1: hi,
    mood: defaults.isBreak ? 'Break' : (defaults.mood ?? 'Groove'),
    isBreak: !!defaults.isBreak,
    enabled: true,
    stars: defaults.isBreak ? 0 : (defaults.stars ?? 4.0),
    pattern: defaults.pattern ?? (defaults.isBreak ? 'break' : 'auto'),
    constraints: defaults.constraints ? { ...defaults.constraints } : undefined,
    tags: defaults.tags ? [...defaults.tags] : undefined,
    avoid: defaults.avoid ? [...defaults.avoid] : undefined,
  };
  next.push(created);
  return next.sort((a, b) => a.t0 - b.t0);
}

/**
 * Parse CLI `--sections` spec string:
 * e.g. `"0:00-0:24@3.2:ln-hybrid,0:24-0:48@5.0:jumpstream,0:48-0:54:break"`
 */
export function parseSectionsArg(spec: string, defaultStars: number, durationMs: number): SectionSpec[] {
  const items = spec.split(',').map((x) => x.trim()).filter(Boolean);
  const out: SectionSpec[] = [];
  items.forEach((raw, idx) => {
    const m = /^([0-9:.]+)-([0-9:.]+)(?:@(\d+(?:\.\d+)?))?(?::([a-z0-9-]+))?$/i.exec(raw);
    if (!m) throw new Error(`Invalid section spec "${raw}". Expected e.g. 0:00-0:30@4.5:jumpstream or 0:30-0:38:break`);
    const t0 = parseSectionTime(m[1]);
    const t1 = parseSectionTime(m[2]);
    if (t0 === null || t1 === null || t1 <= t0) throw new Error(`Invalid time range in section "${raw}"`);
    const pat = (m[4]?.toLowerCase() ?? 'auto') as SectionPatternId;
    if (!PATTERN_BY_ID.has(pat)) {
      throw new Error(`Unknown pattern "${pat}". Known: ${SECTION_PATTERNS.map((p) => p.id).join(', ')}`);
    }
    const isBreak = pat === 'break';
    out.push({
      id: `sec-${idx + 1}`,
      name: isBreak ? `Break ${idx + 1}` : `Part ${idx + 1} (${getSectionPattern(pat).shortLabel})`,
      t0: Math.min(durationMs, t0),
      t1: Math.min(durationMs, t1),
      mood: isBreak ? 'Break' : 'Groove',
      isBreak,
      enabled: true,
      stars: isBreak ? 0 : (m[3] ? Number(m[3]) : defaultStars),
      pattern: pat,
      constraints: isBreak ? { maxNps: 0, maxChord: 1 } : { lnRatio: getSectionPattern(pat).defaultLnRatio },
    });
  });
  return out.sort((a, b) => a.t0 - b.t0);
}

// ------------------------------------------------------------------ 4. Strict Per-Section Constraints Enforcer (1K–18K)

function ergoHand(col: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return col < Math.floor(K / 2) ? 0 : 1;
  const half = Math.floor(K / 2);
  if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
  return (col - half) < Math.floor((K - half) / 2) ? 2 : 3;
}

/**
 * Enforce strict user constraints (`minNps`, `maxNps`, `minChord`, `maxChord`, `allowJacks`, `lnRatio`)
 * ONLY inside `[section.t0, section.t1)`, keeping notes outside untouched and preserving snap grid & playability.
 */
export function enforceSectionConstraints(
  source: Beatmap,
  section: { t0: number; t1: number; isBreak?: boolean; stars?: number; pattern?: SectionPatternId },
  constraints: SectionConstraints | undefined,
  opts: {
    /**
     * Musical accent strength 0..1 over time (accent.ts: Audio Intelligence and/or extracted
     * sounds). When given, thinning keeps the rows on the strongest sounds and filling puts new
     * notes on them instead of on the first free grid ticks.
     */
    accent?: (t: number) => number;
  } = {},
): { map: Beatmap; report: SectionConstraintReport } {
  const rep: SectionConstraintReport = {
    notesAddedForMinNps: 0,
    notesTrimmedForMaxNps: 0,
    chordNotesTrimmed: 0,
    chordNotesAdded: 0,
    lnsAdjusted: 0,
    jacksMoved: 0,
  };
  const next = cloneBeatmap(source);
  const K = getKeys(next);
  const { t0, t1 } = section;
  const outside = next.notes.filter((n) => n.time < t0 || n.time >= t1);
  let inside = sortNotes(next.notes.filter((n) => n.time >= t0 && n.time < t1));

  // Break section: cleanly clear notes inside [t0, t1)
  if (section.isBreak || section.pattern === 'break' || (constraints?.maxNps !== undefined && constraints.maxNps <= 0)) {
    rep.notesTrimmedForMaxNps = inside.length;
    next.notes = sortNotes(outside);
    return { map: next, report: rep };
  }
  if (!constraints) return { map: next, report: rep };
  // contradictory bounds: the Max side wins (resolve.ts reports this to the user)
  constraints = { ...constraints };
  if (constraints.minNps !== undefined && constraints.maxNps !== undefined && constraints.minNps > constraints.maxNps) constraints.minNps = constraints.maxNps;
  if (constraints.minChord !== undefined && constraints.maxChord !== undefined && constraints.minChord > constraints.maxChord) constraints.minChord = constraints.maxChord;
  const accent = opts.accent ?? (() => 0);
  const hasAccent = !!opts.accent;

  const durSec = Math.max(0.5, (t1 - t0) / 1000);
  const red0 = redLineAt(next, t0) ?? next.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const beatMs = red0?.beatLength ?? 500;
  const jackMs = limits(section.stars ?? 4, K).jackMs;
  const handCount = K > 10 ? 4 : K === 1 ? 1 : 2;
  const handLoad = new Array<number>(handCount).fill(0);
  for (const n of inside) handLoad[ergoHand(n.column, K)]++;

  const groupRows = (ns: Note[]) => {
    const out: { t: number; notes: Note[] }[] = [];
    for (const n of sortNotes(ns)) {
      const r = out[out.length - 1];
      if (r && Math.abs(n.time - r.t) <= 3) r.notes.push(n);
      else out.push({ t: n.time, notes: [n] });
    }
    return out;
  };

  const colFree = (ns: readonly Note[], col: number, t: number, end = t, gap = jackMs) =>
    !ns.some((n) => n.column === col && (n.endTime ?? n.time) >= t - gap && n.time <= end + gap);

  const pickBestCol = (ns: readonly Note[], t: number, usedCols: Set<number>, gap = jackMs): number => {
    const minL = Math.min(...handLoad);
    let best = -1, bestScore = -Infinity;
    for (let c = 0; c < K; c++) {
      if (usedCols.has(c)) continue;
      if (!colFree(ns, c, t, t, gap)) continue;
      const h = ergoHand(c, K);
      const sc = -(handLoad[h] - minL) * 0.4 - Math.abs(c - (K - 1) / 2) * 0.05;
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    return best;
  };

  // 1. Hard Max Chord Cap (jack-aware, hand-balanced & column-spread)
  if (constraints.maxChord !== undefined && constraints.maxChord >= 1 && constraints.maxChord < K) {
    const capC = cap(constraints.maxChord, 1, K);
    const rows = groupRows(inside);
    const colLoad = new Array<number>(K).fill(0);
    const rebuilt: Note[] = [];
    let prevChosenCols = new Set<number>();
    let prevChosenT = -Infinity;
    rows.forEach((r, ri) => {
      if (r.notes.length <= capC) {
        rebuilt.push(...r.notes);
        prevChosenCols = new Set(r.notes.map((n) => n.column));
        prevChosenT = r.t;
        for (const n of r.notes) colLoad[n.column]++;
        return;
      }
      const prevCols = r.t - prevChosenT <= 240 ? prevChosenCols : new Set<number>();
      const nextRow = ri + 1 < rows.length && rows[ri + 1].t - r.t <= 220 ? rows[ri + 1] : null;
      const nextCols = new Set(nextRow && nextRow.notes.length <= capC ? nextRow.notes.map((n) => n.column) : []);
      const pool = [...r.notes];
      const chosen: Note[] = [];
      const usedHands = new Set<number>();
      while (chosen.length < capC && pool.length) {
        let bi = 0, bs = -Infinity;
        const minCL = Math.min(...colLoad);
        for (let i = 0; i < pool.length; i++) {
          const n = pool[i], h = ergoHand(n.column, K);
          let sc = (isLN(n) ? 5 : 0) + (usedHands.has(h) ? 0 : 1.5);
          if (prevCols.has(n.column)) sc -= 4.0;
          if (nextCols.has(n.column)) sc -= 2.5;
          sc -= (colLoad[n.column] - minCL) * 0.35;
          if (sc > bs) { bs = sc; bi = i; }
        }
        const p = pool.splice(bi, 1)[0];
        chosen.push(p);
        usedHands.add(ergoHand(p.column, K));
        colLoad[p.column]++;
      }
      rep.chordNotesTrimmed += r.notes.length - chosen.length;
      rebuilt.push(...chosen);
      prevChosenCols = new Set(chosen.map((n) => n.column));
      prevChosenT = r.t;
    });
    inside = sortNotes(rebuilt);
  }

  // 2. Minimum Chord Size on Strong Downbeat Accents
  if (constraints.minChord !== undefined && constraints.minChord >= 2 && K >= 2) {
    const minC = cap(constraints.minChord, 2, constraints.maxChord ? Math.min(K, constraints.maxChord) : K);
    const rows = groupRows(inside);
    for (const r of rows) {
      const red = redLineAt(next, r.t) ?? red0;
      const bLen = red?.beatLength ?? beatMs;
      const ph = red ? (((r.t - red.time) % bLen) + bLen) % bLen : 0;
      const onBeat = Math.min(ph, bLen - ph) <= Math.max(18, bLen * 0.08);
      if (!onBeat || r.notes.length >= minC) continue;
      const used = new Set(r.notes.map((n) => n.column));
      while (r.notes.length < minC) {
        const col = pickBestCol(inside, r.t, used, constraints.allowJacks ? 35 : jackMs);
        if (col < 0) break;
        const added = makeNote(r.t, col);
        r.notes.push(added);
        inside.push(added);
        used.add(col);
        handLoad[ergoHand(col, K)]++;
        rep.chordNotesAdded++;
      }
    }
    inside = sortNotes(inside);
  }

  // 3. Hard Max NPS Cap: drop the weakest rows (off the beat, on no sound), never two neighbours
  //    in a row while others remain, and thin chords to one note per hand before whole rows go
  if (constraints.maxNps !== undefined && constraints.maxNps > 0) {
    const maxNotes = Math.max(1, Math.round(constraints.maxNps * durSec));
    if (inside.length > maxNotes) {
      const rows = groupRows(inside);
      const scored = rows.map((r, idx) => {
        const red = redLineAt(next, r.t) ?? red0;
        const bLen = red?.beatLength ?? beatMs;
        const ph = red ? (((r.t - red.time) % bLen) + bLen) % bLen : 0;
        const onBeat = Math.min(ph, bLen - ph) <= 18;
        const onHalf = Math.abs(ph - bLen * 0.5) <= 18;
        const hasLn = r.notes.some((n) => isLN(n));
        return { r, idx, score: (onBeat ? 3 : onHalf ? 1.8 : 0.4) + (hasLn ? 2.0 : 0) + (hasAccent ? 3.0 * accent(r.t) : 0) };
      });
      let curCount = inside.length;
      const dropRow = new Set<number>();
      const order = [...scored].sort((a, b) => a.score - b.score || a.idx - b.idx);
      // first: thin chords on the weakest rows, keeping one note per hand (LNs first)
      for (const item of order) {
        if (curCount <= maxNotes) break;
        if (item.r.notes.length <= 1) continue;
        const byHand = new Map<number, Note>();
        for (const n of [...item.r.notes].sort((a, b) => Number(isLN(b)) - Number(isLN(a)))) {
          const h = ergoHand(n.column, K);
          if (!byHand.has(h)) byHand.set(h, n);
        }
        const keepN = Math.max(1, Math.min(byHand.size, item.r.notes.length - (curCount - maxNotes)));
        const keep = [...byHand.values()].slice(0, keepN);
        const canDrop = item.r.notes.length - keep.length;
        if (canDrop <= 0) continue;
        item.r.notes = keep;
        curCount -= canDrop;
        rep.notesTrimmedForMaxNps += canDrop;
      }
      // then whole rows, weakest first, skipping neighbours of dropped rows on the first pass
      for (const pass of [0, 1]) {
        for (const item of order) {
          if (curCount <= maxNotes) break;
          if (dropRow.has(item.idx)) continue;
          if (pass === 0 && (dropRow.has(item.idx - 1) || dropRow.has(item.idx + 1))) continue;
          dropRow.add(item.idx);
          curCount -= item.r.notes.length;
          rep.notesTrimmedForMaxNps += item.r.notes.length;
        }
      }
      inside = sortNotes(rows.filter((_, i) => !dropRow.has(i)).flatMap((r) => r.notes));
    }
  }

  // 4. Guaranteed Minimum NPS Floor: new snapped, jack-safe, hand-balanced notes on the empty grid
  //    ticks with the strongest sounds (coarsest grid first), then clean jumps
  if (constraints.minNps !== undefined && constraints.minNps > 0) {
    const minNotes = Math.round(constraints.minNps * durSec);
    if (inside.length < minNotes) {
      const gap = constraints.allowJacks ? 45 : jackMs;
      const existingTimes = new Set(inside.map((n) => Math.round(n.time / 8)));
      const divs = [1, 2, 4, 8];
      for (const div of divs) {
        if (inside.length >= minNotes) break;
        const step = beatMs / div;
        if (step < Math.max(55, gap * 0.55)) continue;
        const startGrid = red0 ? red0.time + Math.ceil((t0 - red0.time) / step) * step : t0;
        const ticks: { t: number; w: number }[] = [];
        for (let t = startGrid; t < t1 - 20; t += step) {
          const snapped = Math.round(red0 ? snapTime(next, t, div) : t);
          if (snapped < t0 || snapped >= t1) continue;
          if (existingTimes.has(Math.round(snapped / 8))) continue;
          ticks.push({ t: snapped, w: hasAccent ? accent(snapped) : 0 });
        }
        // strongest sounds first; ties keep time order so the fill stays spread out
        if (hasAccent) ticks.sort((a, b) => b.w - a.w || a.t - b.t);
        for (const tk of ticks) {
          if (inside.length >= minNotes) break;
          if (existingTimes.has(Math.round(tk.t / 8))) continue;
          const col = pickBestCol(inside, tk.t, new Set(), gap);
          if (col < 0) continue;
          inside.push(makeNote(tk.t, col));
          existingTimes.add(Math.round(tk.t / 8));
          handLoad[ergoHand(col, K)]++;
          rep.notesAddedForMinNps++;
        }
      }
      // If grid slots are full and maxChord allows, cleanly upgrade single beat rows into 2-note jumps
      const maxC = cap(constraints.maxChord ?? Math.min(K, K <= 4 ? 2 : 3), 1, K);
      if (inside.length < minNotes && maxC >= 2) {
        const rows = groupRows(inside);
        if (hasAccent) rows.sort((a, b) => accent(b.t) - accent(a.t) || a.t - b.t);
        for (const r of rows) {
          if (inside.length >= minNotes) break;
          if (r.notes.length >= maxC) continue;
          const used = new Set(r.notes.map((n) => n.column));
          const col = pickBestCol(inside, r.t, used, gap);
          if (col < 0) continue;
          inside.push(makeNote(r.t, col));
          handLoad[ergoHand(col, K)]++;
          rep.notesAddedForMinNps++;
        }
      }
      inside = sortNotes(inside);
    }
  }

  // 5. Disallow unintentional fast jacks when explicitly requested
  if (constraints.allowJacks === false && K >= 4 && inside.length >= 4) {
    const tmp = cloneBeatmap(next);
    tmp.notes = inside;
    const bf = breakFastJacks(tmp, { maxRowSize: 2 });
    inside = sortNotes(bf.map.notes);
    rep.jacksMoved = bf.moved;
  }

  // 6. Apply Full LN / Inverse LN transforms if the user explicitly chose those presets and AI returned mostly rice
  if (section.pattern === 'ln-inverse' && inside.length >= 4) {
    const curLn = inside.filter((n) => isLN(n)).length / inside.length;
    if (curLn < 0.55) {
      const tmp = cloneBeatmap(next);
      tmp.notes = inside;
      const inv = inverseLN(tmp, { gapBeats: 0.125 });
      inside = sortNotes(inv.notes);
      rep.lnsAdjusted = inside.filter((n) => isLN(n)).length;
    }
  } else if (section.pattern === 'ln-full' && inside.length >= 4) {
    const curLn = inside.filter((n) => isLN(n)).length / inside.length;
    if (curLn < 0.55) {
      const tmp = cloneBeatmap(next);
      tmp.notes = inside;
      const fl = fullLN(tmp, { gapBeats: 0.25 });
      inside = sortNotes(fl.notes);
      rep.lnsAdjusted = inside.filter((n) => isLN(n)).length;
    }
  }

  // Trim any LN extending past t1 - releaseGap
  const relGap = Math.max(40, Math.round(beatMs / 8));
  for (const n of inside) {
    if (n.endTime !== undefined && n.endTime > t1 - relGap) {
      const trimmed = Math.round(t1 - relGap);
      if (trimmed - n.time >= 60) n.endTime = trimmed;
      else delete n.endTime;
    }
  }

  next.notes = sortNotes([...outside, ...inside]);
  return { map: fixOverlaps(next), report: rep };
}

// ------------------------------------------------------------------ 5. Clean Seam Stitcher (1K–18K)

/**
 * Stitch independently generated sections cleanly into a single Beatmap (or surgically replace
 * ONE regenerated section inside `baseMap` while preserving every other section verbatim).
 *
 * Guarantees at every boundary:
 *   1. No LN tail crosses into the next section's notes (trimmed cleanly with safe release gap).
 *   2. Zero overlapping notes at any seam.
 *   3. Zero unintentional cross-seam fast jacks (`< minJackGap`) across `[tBoundary - 350ms, tBoundary + 350ms]`
 *      unless the entering section explicitly allows jacks.
 *   4. All timestamps stay cleanly snapped to the shared timing grid.
 */
export function stitchSections(
  baseMap: Beatmap,
  sectionSlices: ReadonlyMap<string, Beatmap>,
  sections: readonly SectionSpec[],
  opts: { keepBaseOutsideSections?: boolean } = {},
): { map: Beatmap; seamFixes: SeamFixReport } {
  const out = cloneBeatmap(baseMap);
  const K = getKeys(out);
  const ordered = [...sections].sort((a, b) => a.t0 - b.t0);
  const seamFixes: SeamFixReport = { lnsTrimmed: 0, overlapsRemoved: 0, seamJacksMoved: 0, notesSnapped: 0 };

  const collected: { sec: SectionSpec; notes: Note[] }[] = [];

  for (const sec of ordered) {
    const red = redLineAt(out, sec.t0) ?? out.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const beatMs = red?.beatLength ?? 500;
    const relGap = Math.max(40, Math.round(beatMs / 8));
    let notes: Note[];

    if (sec.isBreak || sec.pattern === 'break') {
      notes = [];
    } else if (sectionSlices.has(sec.id)) {
      const sliceMap = sectionSlices.get(sec.id)!;
      notes = sliceMap.notes
        .filter((n) => n.time >= sec.t0 - 2 && n.time < sec.t1 - 2)
        .map((n) => ({ ...n, column: Math.max(0, Math.min(K - 1, n.column)) }));
    } else {
      // Keep existing notes from baseMap inside this untouched section
      notes = baseMap.notes
        .filter((n) => n.time >= sec.t0 && n.time < sec.t1)
        .map((n) => ({ ...n }));
    }

    // Clip any LN tails that cross sec.t1
    for (const n of notes) {
      if (n.endTime !== undefined && n.endTime > sec.t1 - relGap) {
        const trimmed = Math.round(sec.t1 - relGap);
        if (trimmed - n.time >= 60) {
          n.endTime = trimmed;
        } else {
          delete n.endTime;
        }
        seamFixes.lnsTrimmed++;
      }
    }
    collected.push({ sec, notes: sortNotes(notes) });
  }

  // Seam grid: sections generated apart can land a few ms off the shared grid right at their edges
  for (let i = 0; i < collected.length; i++) {
    const { sec, notes } = collected[i];
    if (!notes.length) continue;
    const beat = (redLineAt(out, sec.t0) ?? out.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0))?.beatLength ?? 500;
    for (const n of notes) {
      const nearSeam = n.time - sec.t0 <= beat || sec.t1 - n.time <= beat;
      if (!nearSeam) continue;
      const st = snapNearGrid(out, n.time);
      if (st !== n.time && st >= sec.t0 && st < sec.t1) { n.time = st; seamFixes.notesSnapped!++; }
      if (n.endTime !== undefined) {
        const se = snapNearGrid(out, n.endTime);
        if (se !== n.endTime && se - n.time >= 60) { n.endTime = se; seamFixes.notesSnapped!++; }
      }
    }
  }

  // Seam hygiene: resolve cross-seam fast jacks on entering section without shifting any note timestamp
  for (let i = 1; i < collected.length; i++) {
    const prev = collected[i - 1];
    const cur = collected[i];
    if (!prev.notes.length || !cur.notes.length) continue;
    if (cur.sec.constraints?.allowJacks || cur.sec.pattern === 'chordjack' || K <= 1) continue;

    const seamT = cur.sec.t0;
    const jackMs = limits(cur.sec.stars || 4, K).jackMs;
    const prevTail = prev.notes.filter((n) => (n.endTime ?? n.time) >= seamT - jackMs - 40);
    if (!prevTail.length) continue;

    const prevColEnd = new Map<number, number>();
    for (const n of prevTail) {
      const endT = n.endTime ?? n.time;
      prevColEnd.set(n.column, Math.max(prevColEnd.get(n.column) ?? -Infinity, endT));
    }

    const enterHead = cur.notes.filter((n) => n.time <= seamT + jackMs + 40);
    const enterRows: Note[][] = [];
    for (const n of enterHead) {
      const r = enterRows[enterRows.length - 1];
      if (r && Math.abs(n.time - r[0].time) <= 3) r.push(n);
      else enterRows.push([n]);
    }

    for (const row of enterRows) {
      const rowT = row[0].time;
      const usedCols = new Set(row.map((n) => n.column));
      for (const n of row) {
        const lastEnd = prevColEnd.get(n.column) ?? -Infinity;
        if (rowT - lastEnd >= jackMs) continue;
        // Find nearest free column that doesn't jack with prevTail or cur's next 180ms notes
        let bestCol = -1;
        let bestDist = Infinity;
        for (let c = 0; c < K; c++) {
          if (usedCols.has(c)) continue;
          if (rowT - (prevColEnd.get(c) ?? -Infinity) < jackMs) continue;
          const clash = cur.notes.some(
            (m) => m !== n && m.column === c && (m.endTime ?? m.time) >= rowT - jackMs && m.time <= (n.endTime ?? rowT) + jackMs,
          );
          if (clash) continue;
          const dist = Math.abs(c - n.column);
          if (dist < bestDist) { bestDist = dist; bestCol = c; }
        }
        if (bestCol >= 0) {
          usedCols.delete(n.column);
          n.column = bestCol;
          usedCols.add(bestCol);
          seamFixes.seamJacksMoved++;
        }
      }
    }
  }

  // Preserve notes outside all defined sections if requested (e.g., manual range regeneration)
  const extraOutside: Note[] = [];
  if (opts.keepBaseOutsideSections !== false) {
    for (const n of baseMap.notes) {
      if (!ordered.some((s) => n.time >= s.t0 && n.time < s.t1)) extraOutside.push({ ...n });
    }
  }

  const allNotes = sortNotes([...extraOutside, ...collected.flatMap((c) => c.notes)]);
  const beforeFix = allNotes.length;
  out.notes = allNotes;
  const fixed = fixOverlaps(out);
  seamFixes.overlapsRemoved = Math.max(0, beforeFix - fixed.notes.length);
  if (K >= 2) alignLnReleases(fixed.notes, K);
  fixed.notes = sortNotes(fixed.notes);
  return { map: fixed, seamFixes };
}

// ------------------------------------------------------------------ 6. Measured result per section (target vs actual)

export interface SectionActuals {
  notes: number;
  stars: number;
  nps: number;
  lnShare: number;
  maxChord: number;
}

/** what a generated section actually contains in [t0, t1): for "target vs actual" read-outs */
export function measureSection(map: Beatmap, t0: number, t1: number): SectionActuals {
  const inSlice = map.notes.filter((n) => n.time >= t0 - 2 && n.time < t1 - 2);
  const stars = inSlice.length >= 4 ? starRating({ ...cloneBeatmap(map), notes: inSlice }).stars : 0;
  const rows = new Map<number, number>();
  for (const n of inSlice) { const k = Math.round(n.time / 4); rows.set(k, (rows.get(k) ?? 0) + 1); }
  return {
    notes: inSlice.length,
    stars: +stars.toFixed(2),
    nps: +(inSlice.length / Math.max(0.5, (t1 - t0) / 1000)).toFixed(2),
    lnShare: inSlice.length ? +(inSlice.filter((n) => isLN(n)).length / inSlice.length).toFixed(3) : 0,
    maxChord: Math.max(0, ...rows.values()),
  };
}

/**
 * Configure a `SectionSpec` from a Pattern Reference Library entry: sets its pattern preset,
 * validated V32 tags, and pins `referencePatternId` / `referencePatternName`.
 */
export function applyReferencePatternToSection(sec: SectionSpec, ref: PatternReference): SectionSpec {
  const validPreset = SECTION_PATTERNS.some((p) => p.id === ref.sectionPreset)
    ? (ref.sectionPreset as SectionPatternId)
    : sec.pattern;
  const validSet = new Set(MANIA_DESCRIPTORS.map((d) => d.tag.trim()));
  const validTags = ref.v32Tags.filter((t) => validSet.has(t.trim()));
  return {
    ...sec,
    isBreak: false,
    pattern: validPreset,
    tags: validTags.length ? [...new Set(validTags)] : sec.tags,
    referencePatternId: ref.id,
    referencePatternName: ref.name,
  };
}

/**
 * Optionally apply a pinned Pattern Reference Library entry's column arrangement flow to notes
 * inside `[sec.t0, sec.t1)`, keeping exact timestamps and LN durations intact across 1K–18K.
 */
export function applySectionReferenceFlow(
  map: Beatmap,
  sec: SectionSpec,
  customRef?: PatternReference,
): Beatmap {
  if (!sec.referencePatternId && !customRef) return map;
  const ref = customRef ?? (sec.referencePatternId ? getReferenceById(sec.referencePatternId) : undefined);
  if (!ref) return map;
  const K = getKeys(map);
  const inside = map.notes.filter((n) => n.time >= sec.t0 - 2 && n.time < sec.t1 - 2);
  if (inside.length < 4) return map;
  const outside = map.notes.filter((n) => n.time < sec.t0 - 2 || n.time >= sec.t1 - 2).map((n) => ({ ...n }));
  const arranged = applyArrangementToSelection(inside, ref, K);
  const next = cloneBeatmap(map);
  next.notes = sortNotes([...outside, ...arranged]);
  return fixOverlaps(next);
}

export interface ContinuityReport {
  sectionsLinked: number;
  notesRehomed: number;
}

/**
 * Cross-section structural continuity for recurring musical clusters (e.g. Chorus B1 -> Chorus B2):
 * For the opening 2 bars of a repeat section sharing `clusterId` with an earlier section, transfers
 * the earlier section's opening lane motif (mirrored on even occurrences so hands stay balanced) onto
 * rows with identical timestamps relative to the section start and matching chord size, keeping every
 * timestamp and LN duration intact and reverting automatically if jacks, balance, or kinematics regress.
 */
export function harmonizeRecurringSections(
  map: Beatmap,
  sections: readonly SectionSpec[],
): { map: Beatmap; report: ContinuityReport } {
  const K = getKeys(map);
  if (K < 2 || sections.length < 2) return { map, report: { sectionsLinked: 0, notesRehomed: 0 } };
  const ordered = [...sections].filter((s) => !s.isBreak && s.clusterId !== undefined).sort((a, b) => a.t0 - b.t0);
  if (ordered.length < 2) return { map, report: { sectionsLinked: 0, notesRehomed: 0 } };

  const anchorByCluster = new Map<number, SectionSpec>();
  let cur = cloneBeatmap(map);
  const report: ContinuityReport = { sectionsLinked: 0, notesRehomed: 0 };

  const groupRows = (notes: Note[]) => {
    const rows: Note[][] = [];
    for (const n of sortNotes(notes)) {
      const last = rows[rows.length - 1];
      if (last && Math.abs(last[0].time - n.time) <= 4) last.push(n);
      else rows.push([n]);
    }
    return rows;
  };

  for (const sec of ordered) {
    const cid = sec.clusterId!;
    const anchor = anchorByCluster.get(cid);
    if (!anchor) {
      anchorByCluster.set(cid, sec);
      continue;
    }
    const red = redLineAt(cur, sec.t0) ?? cur.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const beatMs = red?.beatLength ?? 500;
    const windowMs = Math.min(beatMs * 8, sec.t1 - sec.t0, anchor.t1 - anchor.t0);
    if (windowMs < beatMs * 2) continue;

    const aNotes = cur.notes.filter((n) => n.time >= anchor.t0 && n.time < anchor.t0 + windowMs);
    const bNotes = cur.notes.filter((n) => n.time >= sec.t0 && n.time < sec.t0 + windowMs);
    if (aNotes.length < 4 || bNotes.length < 4) continue;

    const aRows = groupRows(aNotes);
    const bRows = groupRows(bNotes);
    const occ = sec.occurrence ?? 2;
    const shouldMirror = occ % 2 === 0;

    const cand = cloneBeatmap(cur);
    const candWindowNotes = cand.notes.filter((n) => n.time >= sec.t0 && n.time < sec.t0 + windowMs);
    const candRows = groupRows(candWindowNotes);

    let rehomed = 0;
    const limit = Math.min(aRows.length, candRows.length);
    for (let i = 0; i < limit; i++) {
      const ar = aRows[i];
      const br = candRows[i];
      if (ar.length !== br.length) continue;
      const aRel = ar[0].time - anchor.t0;
      const bRel = br[0].time - sec.t0;
      if (Math.abs(aRel - bRel) > 45) continue;
      const targetCols = ar.map((n) => (shouldMirror ? K - 1 - n.column : n.column)).sort((x, y) => x - y);
      const sortedBr = [...br].sort((x, y) => x.column - y.column);
      for (let j = 0; j < sortedBr.length; j++) {
        if (sortedBr[j].column !== targetCols[j]) {
          sortedBr[j].column = targetCols[j];
          rehomed++;
        }
      }
    }
    if (rehomed === 0) continue;

    cand.notes = sortNotes(cand.notes);
    const fixedCand = fixOverlaps(cand);
    if (fixedCand.notes.length !== cur.notes.length) continue;

    const dirtBefore = dirt(cur);
    const dirtAfter = dirt(fixedCand);
    const kinBefore = analyzeKinematics(cur).kinematicsScore;
    const kinAfter = analyzeKinematics(fixedCand).kinematicsScore;
    if (
      dirtAfter.fastJacks <= dirtBefore.fastJacks + 1 &&
      dirtAfter.handImbalance <= dirtBefore.handImbalance + 0.04 &&
      kinAfter >= kinBefore - 1.5
    ) {
      cur = fixedCand;
      report.sectionsLinked++;
      report.notesRehomed += rehomed;
    }
  }

  return { map: cur, report };
}
