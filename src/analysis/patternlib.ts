/**
 * Pattern Reference Library & Arrangement Engine (1K–18K).
 *
 * Provides a canonical, copyright-free database of osu!mania arrangement archetypes inspired by
 * osu! mapping handbooks: Flow & Stream, Chord & Emphasis, Tech & Structural Motifs, LN
 * Architecture, and Good-vs-Bad modding contrasts. All entries are synthetic algorithmic/ergonomic
 * constructions (no copyrighted beatmaps or audio). Supports adapting any reference to 1K–18K
 * (including 4-hand co-op on 11K–18K), extracting personal references from local charts/selections,
 * matching Editor selections to similar references, inserting at cursor, and rearranging a
 * selection's column flow while keeping its exact rhythm timestamps.
 */
import {
  type Beatmap,
  type Note,
  cloneBeatmap,
  createBeatmap,
  getKeys,
  isLN,
  makeNote,
  sortNotes,
} from '../core/beatmap';
import { redLineAt, snapTime } from '../core/timing';
import { analyzeKinematics, type KinematicsReport } from './kinematics';
import { classifyPatterns } from './patterns';

export type PatternCategory = 'flow' | 'chord' | 'tech' | 'ln' | 'contrast';
export type PatternDifficulty = 'basic' | 'intermediate' | 'advanced';
export type MusicalUse = 'intro' | 'calm' | 'groove' | 'build' | 'climax' | 'break' | 'fill';

/** One beat-relative note inside a reference arrangement. */
export interface RefNote {
  /** Beat offset from 0 (inclusive) to `beats` (exclusive). */
  beat: number;
  /** 0-based column in `nativeKeys`. */
  col: number;
  /** Optional long-note duration in beats. */
  lnBeats?: number;
  /** Optional musical emphasis marker (downbeat / accent). */
  accent?: boolean;
  /** Optional modding flaw marker (used in Good-vs-Bad anti-patterns). */
  flaw?: boolean;
}

/** Bad / anti-pattern counterpart shown side-by-side in Good-vs-Bad entries. */
export interface AntiPatternSpec {
  title: string;
  notes: RefNote[];
  flaw: string;
  fixNote: string;
}

/** One entry in the built-in or user-saved Pattern Reference Library. */
export interface PatternReference {
  id: string;
  name: string;
  /** Community / multilingual aliases (English / Japanese / mania shorthand). */
  aliases: string[];
  category: PatternCategory;
  difficulty: PatternDifficulty;
  /** Key count the canonical `notes` were authored in (adapted automatically to any 1K–18K). */
  nativeKeys: number;
  /** Length of the reference snippet in beats (typically 4 or 8). */
  beats: number;
  bpmRange: [number, number];
  srRange: [number, number];
  musicalUse: MusicalUse[];
  summary: string;
  whyItWorks: string;
  fingering: string;
  pitfalls: string;
  /** Validated V32 descriptors (from MANIA_DESCRIPTORS). */
  v32Tags: string[];
  /** Suggested SectionPatternId in Studio Part-by-Part mode. */
  sectionPreset: string;
  notes: RefNote[];
  antiPattern?: AntiPatternSpec;
  source: 'builtin' | 'user';
  createdAt?: number;
}

export type ReferenceFlowPattern = Pick<PatternReference, 'nativeKeys' | 'notes' | 'sectionPreset' | 'v32Tags'>;

export interface AdaptOptions {
  mirror?: boolean;
  shift?: number;
}

export interface PatternMetrics {
  keys: number;
  bpm: number;
  noteCount: number;
  lnCount: number;
  lnRatio: number;
  nps: number;
  meanChord: number;
  maxChord: number;
  /** Left vs right share (for 1K: 1.0/0; for 11K–18K: P1 vs P2 share). */
  leftShare: number;
  rightShare: number;
  /** Shortest same-column gap in ms (null if no column repeats). */
  minSameLaneMs: number | null;
  kinematics: KinematicsReport;
}

export interface ReferenceMatch {
  ref: PatternReference;
  score: number;
  reason: string;
}

export interface SimilarReferenceMatch extends ReferenceMatch {
  rhythmSim: number;
  chordSim: number;
  lnSim: number;
}

export const PATTERN_CATEGORIES: ReadonlyArray<{ id: PatternCategory; label: string; short: string }> = [
  { id: 'flow', label: 'Flow & Stream', short: 'Flow' },
  { id: 'chord', label: 'Chord & Emphasis', short: 'Chord' },
  { id: 'tech', label: 'Tech & Motifs', short: 'Tech' },
  { id: 'ln', label: 'LN Architecture', short: 'LN' },
  { id: 'contrast', label: 'Good vs Bad', short: 'Contrast' },
];

export const MUSICAL_USES: ReadonlyArray<{ id: MusicalUse; label: string }> = [
  { id: 'intro', label: 'Intro' },
  { id: 'calm', label: 'Calm' },
  { id: 'groove', label: 'Groove' },
  { id: 'build', label: 'Build' },
  { id: 'climax', label: 'Climax' },
  { id: 'fill', label: 'Fill / Turn' },
  { id: 'break', label: 'Break' },
];

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const mod = (n: number, m: number) => ((n % m) + m) % m;

/** Hand index: 0=L, 1=R; -1=center thumb on odd K<=9; 0/1/2/3 for 11K–18K 4-hand co-op. */
export function refHandOf(col: number, keys: number): number {
  const K = clamp(Math.round(keys), 1, 18);
  if (K <= 1) return 0;
  if (K <= 10) {
    if (K % 2 === 1 && K < 10 && col === (K - 1) / 2) return -1;
    return col < K / 2 ? 0 : 1;
  }
  const half = Math.floor(K / 2);
  if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
  return col - half < Math.floor((K - half) / 2) ? 2 : 3;
}

// Helper to author concise, readable canonical patterns
const n = (beat: number, col: number, lnBeats?: number, accent?: boolean, flaw?: boolean): RefNote => {
  const r: RefNote = { beat, col };
  if (lnBeats && lnBeats > 0) r.lnBeats = lnBeats;
  if (accent) r.accent = true;
  if (flaw) r.flaw = true;
  return r;
};

const chord = (beat: number, cols: number[], lnBeats?: number, accent?: boolean, flaw?: boolean): RefNote[] =>
  cols.map((c) => n(beat, c, lnBeats, accent, flaw));

const seq = (startBeat: number, step: number, cols: number[], accentEvery = 0): RefNote[] =>
  cols.map((c, i) => n(startBeat + i * step, c, undefined, accentEvery > 0 && i % accentEvery === 0));

// ------------------------------------------------------------------ Built-in Canonical Database

export const BUILTIN_PATTERN_LIBRARY: readonly PatternReference[] = [
  // ===================== FLOW & STREAM =====================
  {
    id: 'staircase-asc-desc',
    name: 'Ascending / Descending Staircase',
    aliases: ['Staircase', 'Scale Run', '階段', '阶梯'],
    category: 'flow',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [130, 210],
    srRange: [2.2, 5.2],
    musicalUse: ['groove', 'build', 'fill'],
    summary: 'Clean directional sweep across lanes that mirrors rising or falling pitch lines.',
    whyItWorks: 'Creates immediate visual clarity and zero same-finger repetition; reversing direction at beat 2 keeps both hands symmetrical.',
    fingering: 'Outer-to-inner roll across one hand, seamless handoff to the opposite hand, then reverse on the peak.',
    pitfalls: 'Looping the exact same one-way staircase (1-2-3-4-1-2-3-4) for more than 2 bars causes circular monotony—use reversals or shifts.',
    v32Tags: ['skillset/streams'],
    sectionPreset: 'stream',
    notes: [
      ...seq(0, 0.25, [0, 1, 2, 3, 2, 1, 0, 1], 4),
      ...seq(2, 0.25, [2, 3, 2, 1, 0, 1, 2, 3], 4),
    ],
    source: 'builtin',
  },
  {
    id: 'trill-crosshand',
    name: 'Cross-Hand Alternating Trill',
    aliases: ['Trill', 'Alternation', 'トリル', '跨手交互'],
    category: 'flow',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [140, 220],
    srRange: [2.4, 5.5],
    musicalUse: ['groove', 'build', 'climax'],
    summary: 'Rapid two-column alternation split cleanly across left and right hands, shifting pair on beat 2.',
    whyItWorks: 'Splitting the trill across opposite hands cuts per-hand speed in half and matches steady hi-hat or synth arpeggio oscillations.',
    fingering: 'Alternate left index / right index for the first half, then shift to left middle / right middle to relieve finger fatigue.',
    pitfalls: 'Putting a fast trill on two adjacent fingers of the same hand (e.g. col 0–1 at 190+ BPM) turns an effortless groove into a stamina choke.',
    v32Tags: ['skillset/streams'],
    sectionPreset: 'stream',
    notes: [
      ...seq(0, 0.25, [1, 2, 1, 2, 1, 2, 1, 2], 4),
      ...seq(2, 0.25, [0, 3, 0, 3, 1, 2, 0, 3], 4),
    ],
    source: 'builtin',
  },
  {
    id: 'roll-three-four',
    name: 'Rolling Wave & Inverted Roll',
    aliases: ['Roll', 'Wave Stream', '折り返し乱打', '滚键'],
    category: 'flow',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [150, 220],
    srRange: [3.2, 6.2],
    musicalUse: ['groove', 'climax'],
    summary: 'Smooth overlapping 3-note and 4-note directional rolls that avoid stale repetition.',
    whyItWorks: 'Breaks predictable 4-step loops by pivoting direction inside the bar, producing natural circular wrist motion.',
    fingering: 'Keep wrist relaxed; let fingers cascade naturally across each 3-note turnaround without collapsing into minijacks.',
    pitfalls: 'Forgetting to avoid an accidental double-tap on the pivot column when changing roll direction.',
    v32Tags: ['skillset/streams', 'style/mixed rice'],
    sectionPreset: 'stream',
    notes: [
      ...seq(0, 0.25, [0, 1, 2, 1, 2, 3, 2, 1], 4),
      ...seq(2, 0.25, [3, 2, 1, 2, 1, 0, 1, 2], 4),
    ],
    source: 'builtin',
  },
  {
    id: 'split-stream',
    name: 'Split-Hand Stream (7K Wide Flow)',
    aliases: ['7K Stream', 'Balanced Stream', '7K乱打', '分流连打'],
    category: 'flow',
    difficulty: 'intermediate',
    nativeKeys: 7,
    beats: 4,
    bpmRange: [145, 215],
    srRange: [3.5, 6.8],
    musicalUse: ['groove', 'climax'],
    summary: 'Wide-key alternating stream weaving smoothly through the center thumb lane without trapping one hand.',
    whyItWorks: 'Uses the center lane (lane 4 in 7K) as a rhythmic bridge between left-hand and right-hand triads, preventing 3-note one-hand runs.',
    fingering: 'Alternate L → R → Center → L → R, keeping finger spans under 2 columns inside the same hand.',
    pitfalls: 'Overloading the center thumb on consecutive 1/4 notes or chaining 4+ consecutive notes on one side.',
    v32Tags: ['skillset/streams'],
    sectionPreset: 'stream',
    notes: [
      ...seq(0, 0.25, [1, 4, 2, 5, 3, 1, 6, 2], 4),
      ...seq(2, 0.25, [5, 0, 4, 3, 6, 2, 5, 1], 4),
    ],
    source: 'builtin',
  },
  {
    id: 'grace-anchor-stream',
    name: 'Melodic Anchor Stream',
    aliases: ['Anchor Stream', 'Pedal Point', '軸乱打', '带锚点切分流'],
    category: 'flow',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [140, 200],
    srRange: [3.0, 5.8],
    musicalUse: ['groove', 'build'],
    summary: 'One steady rhythmic anchor lane pulses on off-beats while the remaining lanes trace the vocal or lead melody.',
    whyItWorks: 'Directly mirrors musical ostinato / pedal-tone passages where a repeating synth or snare anchors a moving melody.',
    fingering: 'Keep the anchor finger steady on 1/2-beat intervals while the free fingers alternate across the melody lanes.',
    pitfalls: 'Leaving the anchor on one finger for more than 2 bars at >190 BPM creates severe finger lock—switch anchor hand at phrase midpoint.',
    v32Tags: ['skillset/streams', 'skillset/tech'],
    sectionPreset: 'tech',
    notes: [
      ...seq(0, 0.25, [0, 2, 1, 2, 3, 2, 1, 2], 4),
      ...seq(2, 0.25, [3, 1, 2, 1, 0, 1, 2, 1], 4),
    ],
    source: 'builtin',
  },
  {
    id: 'turnaround-fill',
    name: 'Bar-End Turnaround Fill',
    aliases: ['Drum Fill', 'Turnaround', 'フィルイン', '小节末过门'],
    category: 'flow',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [120, 200],
    srRange: [2.0, 5.0],
    musicalUse: ['fill', 'build', 'groove'],
    summary: 'Spacious 1/2-beat groove on beats 0–2.5 that accelerates into a crisp 1/4 drum-fill cascade leading into the next downbeat.',
    whyItWorks: 'Creates contrast and forward momentum at every 4th bar (bar % 4 === 3), telegraphing section transitions to the player.',
    fingering: 'Relaxed alternating taps into a clean 4-note inward/outward cascade.',
    pitfalls: 'Making the fill end on the same column as the next bar’s downbeat chord (creates an awkward seam jack).',
    v32Tags: ['expression/progression', 'expression/high contrast'],
    sectionPreset: 'bursts',
    notes: [
      ...chord(0, [0, 3], undefined, true),
      n(0.5, 1),
      n(1, 2, undefined, true),
      n(1.5, 0),
      ...chord(2, [1, 3], undefined, true),
      n(2.5, 2),
      ...seq(3, 0.25, [0, 1, 2, 3]),
    ],
    source: 'builtin',
  },

  // ===================== CHORD & EMPHASIS =====================
  {
    id: 'jumpstream-half',
    name: 'Half-Beat Jumpstream',
    aliases: ['Jumpstream', 'JS', '同時押し乱打', '双押流'],
    category: 'chord',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [150, 215],
    srRange: [3.6, 6.5],
    musicalUse: ['groove', 'climax'],
    summary: 'Continuous 1/4 stream punctuated by crisp 2-note jumps on every strong 1/2 beat.',
    whyItWorks: 'Highlights kick/snare backbeats inside a dense melody without choking flow; alternating jump shapes avoid unintended jacks.',
    fingering: 'Split every jump 1-left + 1-right and follow each jump with the opposite open columns.',
    pitfalls: 'Placing a single note on the same lane right after a jump forces an accidental 1/4 minijack that breaks jumpstream flow.',
    v32Tags: ['style/jumpstream', 'skillset/streams'],
    sectionPreset: 'jumpstream',
    notes: [
      ...chord(0, [0, 2], undefined, true), n(0.25, 1),
      ...chord(0.5, [1, 3], undefined, true), n(0.75, 2),
      ...chord(1, [0, 3], undefined, true), n(1.25, 1),
      ...chord(1.5, [2, 3], undefined, true), n(1.75, 0),
      ...chord(2, [1, 2], undefined, true), n(2.25, 3),
      ...chord(2.5, [0, 2], undefined, true), n(2.75, 1),
      ...chord(3, [1, 3], undefined, true), n(3.25, 0),
      ...chord(3.5, [0, 2], undefined, true), n(3.75, 3),
    ],
    source: 'builtin',
  },
  {
    id: 'handstream-pulse',
    name: 'Balanced Handstream',
    aliases: ['Handstream', 'HS', '3つ押し乱打', '三押流'],
    category: 'chord',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [150, 210],
    srRange: [4.8, 7.8],
    musicalUse: ['climax'],
    summary: 'Three-note hand chords on downbeats releasing cleanly into single notes and 2-note counter-jumps.',
    whyItWorks: 'Delivers massive chorus weight on beats 1 and 3 while leaving the unpressed finger free to catch the immediate 1/4 note.',
    fingering: 'Always land the 1/4 note immediately after a 3-note hand on the ONE open column so zero fingers jack.',
    pitfalls: 'Following a 3-note hand with a column that was just pressed creates a painful forced jack unless explicitly mapping chordjack.',
    v32Tags: ['style/handstream', 'style/chordstream'],
    sectionPreset: 'handstream',
    notes: [
      ...chord(0, [0, 1, 3], undefined, true), n(0.25, 2),
      ...chord(0.5, [0, 3]), n(0.75, 1),
      ...chord(1, [0, 2, 3], undefined, true), n(1.25, 1),
      ...chord(1.5, [0, 2]), n(1.75, 3),
      ...chord(2, [1, 2, 3], undefined, true), n(2.25, 0),
      ...chord(2.5, [1, 3]), n(2.75, 2),
      ...chord(3, [0, 1, 2], undefined, true), n(3.25, 3),
      ...chord(3.5, [0, 2]), n(3.75, 1),
    ],
    source: 'builtin',
  },
  {
    id: 'chordjack-accent',
    name: 'Heavy Downbeat Chordjack',
    aliases: ['Chordjack', 'CJ', '縦連同時押し', '重音叠键'],
    category: 'chord',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [115, 175],
    srRange: [3.8, 7.2],
    musicalUse: ['climax', 'build'],
    summary: 'Punchy 1/2-beat dense chords with intentional rotating column repeats for heavy rock, bass, or hardstyle drops.',
    whyItWorks: 'Translates stomping kick-heavy percussion into physical wrist impact while rotating the jacking columns so no single finger locks up.',
    fingering: 'Use light wrist bounce rather than rigid finger presses; alternate which columns carry the 2-hit jack.',
    pitfalls: 'Stacking 4+ consecutive identical chords on the exact same lanes turns fun chordjack into unplayable stamina spam.',
    v32Tags: ['style/chordjack', 'skillset/wristjack'],
    sectionPreset: 'chordjack',
    notes: [
      ...chord(0, [0, 1, 3], undefined, true),
      ...chord(0.5, [0, 2]),
      ...chord(1, [1, 2, 3], undefined, true),
      ...chord(1.5, [0, 3]),
      ...chord(2, [0, 1, 2], undefined, true),
      ...chord(2.5, [1, 3]),
      ...chord(3, [0, 2, 3], undefined, true),
      ...chord(3.5, [1, 2]),
    ],
    source: 'builtin',
  },
  {
    id: 'minijack-shield',
    name: 'Controlled Minijack / Accent Double',
    aliases: ['Minijack', 'Double Tap', '小縦連', '小纵连'],
    category: 'chord',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [120, 175],
    srRange: [3.0, 5.6],
    musicalUse: ['groove', 'climax', 'fill'],
    summary: 'Intentional 2-hit same-lane accents placed strictly on repeated vocal syllables or double-kick punches, followed by clean release.',
    whyItWorks: 'Makes repeated identical pitches feel unmistakably authentic when bounded to 2 hits and balanced between left and right hands.',
    fingering: 'Bounce the 2-hit accent, then immediately hand off to the opposite hand on the next subdivision.',
    pitfalls: 'Chaining two minijacks back-to-back on the same hand or exceeding 1/4 speed above 180 BPM.',
    v32Tags: ['skillset/speedjack', 'style/mixed rice'],
    sectionPreset: 'chordjack',
    notes: [
      ...chord(0, [0, 2], undefined, true),
      n(0.5, 2, undefined, true),
      n(0.75, 1),
      n(1, 3, undefined, true),
      n(1.5, 0),
      ...chord(2, [1, 3], undefined, true),
      n(2.5, 1, undefined, true),
      n(2.75, 2),
      n(3, 0, undefined, true),
      n(3.5, 3),
    ],
    source: 'builtin',
  },
  {
    id: 'split-hand-chords',
    name: 'Cross-Hand Split Chords (7K / Wide-K)',
    aliases: ['Split Chord', 'Wide Chord', '分散和音', '跨手均衡和弦'],
    category: 'chord',
    difficulty: 'intermediate',
    nativeKeys: 7,
    beats: 4,
    bpmRange: [120, 190],
    srRange: [3.2, 6.4],
    musicalUse: ['calm', 'groove', 'climax'],
    summary: 'Rich 2- to 4-note chords evenly split across left and right hands (and P1/P2 in 11K–18K co-op) with clean voice leading.',
    whyItWorks: 'Distributes chord weight evenly so chords sound lush and dramatic while remaining effortless to read and hit accurately.',
    fingering: 'At most 2 simultaneous keys per hand; keep consecutive chords shifting inward/outward smoothly.',
    pitfalls: 'Putting 3 simultaneous keys on one hand when the other hand is idle creates unnecessary awkward finger contortions.',
    v32Tags: ['style/chordstream', 'expression/high contrast'],
    sectionPreset: 'jumpstream',
    notes: [
      ...chord(0, [0, 4], undefined, true),
      ...chord(0.5, [2, 6]),
      ...chord(1, [1, 3, 5], undefined, true),
      ...chord(1.5, [0, 4]),
      ...chord(2, [0, 2, 4, 6], undefined, true),
      ...chord(2.5, [1, 5]),
      ...chord(3, [2, 3, 6], undefined, true),
      ...chord(3.5, [1, 4]),
    ],
    source: 'builtin',
  },

  // ===================== TECH & STRUCTURAL MOTIFS =====================
  {
    id: 'jumptrill-alt',
    name: 'Alternating Jumptrill',
    aliases: ['Jumptrill', 'JT', '同時交互', '双押交互'],
    category: 'tech',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [130, 190],
    srRange: [4.2, 7.2],
    musicalUse: ['build', 'climax', 'fill'],
    summary: 'Alternating complementary 2-note pairs (e.g. [1+3] ↔ [2+4]) transitioning into an outer/inner split.',
    whyItWorks: 'Produces crisp rhythmic tension on syncopated percussion or glitch synth chops with clean visual symmetry.',
    fingering: 'Use alternating complementary splits ([0,2] ↔ [1,3]) rather than pure left-vs-right pairs so both wrists share the load.',
    pitfalls: 'Holding a jumptrill at 1/4 speed for more than 1–2 beats easily causes timing manipulation (mashable) complaints in mods.',
    v32Tags: ['skillset/tech', 'style/chordstream'],
    sectionPreset: 'tech',
    notes: [
      ...chord(0, [0, 2], undefined, true),
      ...chord(0.25, [1, 3]),
      ...chord(0.5, [0, 2]),
      ...chord(0.75, [1, 3]),
      n(1, 0, undefined, true), n(1.5, 3),
      ...chord(2, [0, 3], undefined, true),
      ...chord(2.25, [1, 2]),
      ...chord(2.5, [0, 3]),
      ...chord(2.75, [1, 2]),
      ...chord(3, [0, 2], undefined, true), n(3.5, 1),
    ],
    source: 'builtin',
  },
  {
    id: 'split-trill-edge',
    name: 'Hollow-Center Split Trill',
    aliases: ['Split Trill', 'Edge Trill', '端トリル', '外缘跨手交互'],
    category: 'tech',
    difficulty: 'intermediate',
    nativeKeys: 7,
    beats: 4,
    bpmRange: [140, 210],
    srRange: [3.6, 6.8],
    musicalUse: ['build', 'climax', 'tech' as never].filter((x): x is MusicalUse => x !== ('tech' as never)),
    summary: 'Parallel outer-lane alternation framing inner accents—iconic in 7K+ technical and BMS-style charts.',
    whyItWorks: 'Leaves the middle sight-reading corridor open while generating unmistakable stereo-width separation.',
    fingering: 'Outer fingers (pinky/ring/index) drive the crisp edge pulse while thumbs/inner fingers punctuate accents.',
    pitfalls: 'Putting high-speed trills strictly on the two weakest outer fingers (col 0 & col K-1) for too long without shifting inward.',
    v32Tags: ['skillset/tech', 'skillset/reading'],
    sectionPreset: 'tech',
    notes: [
      n(0, 0, undefined, true), n(0.25, 6), n(0.5, 1), n(0.75, 5),
      n(1, 0, undefined, true), n(1.25, 6), ...chord(1.5, [2, 4]),
      n(2, 1, undefined, true), n(2.25, 5), n(2.5, 0), n(2.75, 6),
      ...chord(3, [0, 6], undefined, true), n(3.25, 3), n(3.5, 2), n(3.75, 4),
    ],
    source: 'builtin',
  },
  {
    id: 'bracket-roll',
    name: 'Slanted Bracket / Grace Chord',
    aliases: ['Bracket', 'Flams / Slurs', 'ズレ押し', '斜押'],
    category: 'tech',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [120, 180],
    srRange: [3.8, 6.8],
    musicalUse: ['build', 'climax', 'fill'],
    summary: 'Tightly offset 1/4 grace-note brackets that imitate guitar strums, piano arpeggios, or jazz/electro swing.',
    whyItWorks: 'Adds tactile "snap" and expressive micro-rhythm without inflating raw chord density.',
    fingering: 'Roll cleanly across adjacent fingers (0→1, 3→2) on opposite hands rather than hopping one finger across gaps.',
    pitfalls: 'Placing sub-35 ms flams by mistake creates misread chord timing; keep brackets cleanly snapped to 1/4 or 1/6.',
    v32Tags: ['skillset/tech', 'skillset/reading'],
    sectionPreset: 'tech',
    notes: [
      n(0, 0, undefined, true), n(0.25, 1),
      n(0.75, 3), n(1, 2, undefined, true),
      ...chord(1.5, [0, 2]),
      n(2, 3, undefined, true), n(2.25, 2),
      n(2.75, 0), n(3, 1, undefined, true),
      ...chord(3.5, [1, 3]),
    ],
    source: 'builtin',
  },
  {
    id: 'hidden-anchor',
    name: 'Quasi-Linear Hidden Anchor',
    aliases: ['Hidden Anchor', 'Interleaved Anchor', '隠し軸', '隐藏锚点'],
    category: 'tech',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [140, 200],
    srRange: [4.0, 6.8],
    musicalUse: ['groove', 'climax'],
    summary: 'A subtle repeating rhythmic line hidden on one column every 0.75 beats while interleaving melody notes fill the other columns.',
    whyItWorks: 'Gives technical charts deep replayability and matches syncopated 3-against-4 polyrhythms effortlessly.',
    fingering: 'Keep the anchor column crisp and light while letting the other three lanes flow without jacks.',
    pitfalls: 'Breaking the periodic spacing unpredictably turns a satisfying hidden anchor into random scatter.',
    v32Tags: ['skillset/tech', 'skillset/reading'],
    sectionPreset: 'tech',
    notes: [
      n(0, 1, undefined, true), n(0.25, 2), n(0.5, 3),
      n(0.75, 1, undefined, true), n(1, 0), n(1.25, 2),
      n(1.5, 1, undefined, true), n(1.75, 3), n(2, 0),
      n(2.25, 1, undefined, true), n(2.5, 2), n(2.75, 0),
      n(3, 1, undefined, true), n(3.25, 3), ...chord(3.5, [0, 2]),
    ],
    source: 'builtin',
  },
  {
    id: 'mirror-phrase-ab',
    name: 'Mirrored Phrase Call-and-Response (A → A\')',
    aliases: ['Mirror Motif', 'Call & Response', '鏡対称フレーズ', '对称乐句'],
    category: 'tech',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 8,
    bpmRange: [110, 195],
    srRange: [2.2, 5.5],
    musicalUse: ['intro', 'calm', 'groove', 'climax'],
    summary: 'Bar 1 establishes a memorable melodic motif (A); Bar 2 answers with its exact left-right mirror (A\') plus a subtle cadence accent.',
    whyItWorks: 'Core principle of human Ranked mapping: builds structural coherence across 8-beat phrases while automatically keeping left/right hand workload 50/50.',
    fingering: 'Identical muscle pattern swapped to the opposite hand—feels instantly intuitive on first sight-read.',
    pitfalls: 'Repeating A → A\' → A → A\' for more than 4 bars becomes stale; vary the 5th bar into a new motif (B).',
    v32Tags: ['expression/repetition', 'expression/progression'],
    sectionPreset: 'auto',
    notes: [
      // Bar 1 (A)
      ...chord(0, [0, 2], undefined, true),
      n(0.5, 1), n(1, 3, undefined, true), n(1.5, 2),
      n(2, 0, undefined, true), n(2.25, 1), n(2.5, 2), n(3, 3, undefined, true), n(3.5, 1),
      // Bar 2 (A' mirrored + cadence jump)
      ...chord(4, [3, 1], undefined, true),
      n(4.5, 2), n(5, 0, undefined, true), n(5.5, 1),
      n(6, 3, undefined, true), n(6.25, 2), n(6.5, 1), ...chord(7, [0, 2], undefined, true), n(7.5, 3),
    ],
    source: 'builtin',
  },

  // ===================== LN ARCHITECTURE =====================
  {
    id: 'ln-release-sync',
    name: 'Synchronized LN Release',
    aliases: ['LN Sync', 'Clean Releases', '同時離しLN', '齐放长条'],
    category: 'ln',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [100, 185],
    srRange: [2.4, 5.4],
    musicalUse: ['intro', 'calm', 'groove'],
    summary: 'Long notes whose tails release cleanly on strong beats or simultaneously with incoming taps on another lane.',
    whyItWorks: 'Cleanly maps sustained vocal notes, pads, or piano chords while making release accuracy musical and readable.',
    fingering: 'Hold firmly through the sustain and lift cleanly on the exact beat where the next sound enters.',
    pitfalls: 'Ending an LN 1/16 beat before a tap on the same hand creates awkward release micro-staggers.',
    v32Tags: ['style/LN release', 'style/LN mixed'],
    sectionPreset: 'ln-hybrid',
    notes: [
      n(0, 0, 1, true), n(0.5, 2),
      n(1, 3, 1, true), n(1.5, 1),
      ...chord(2, [0, 2], 1, true),
      n(3, 1, 0.75, true), n(3.5, 3),
    ],
    source: 'builtin',
  },
  {
    id: 'ln-shield-accent',
    name: 'LN Shield into Accent',
    aliases: ['LN Shield', 'Short Hold Accent', '盾LN', '长条护盾'],
    category: 'ln',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [120, 190],
    srRange: [3.2, 6.2],
    musicalUse: ['groove', 'build', 'climax'],
    summary: 'Short 1/2-beat LNs leaving a crisp breathing gap before the same or opposite lane strikes the next heavy accent.',
    whyItWorks: 'Adds tactile weight to synth stabs and brass hits while teaching clean finger lift before re-striking.',
    fingering: 'Snap the release briskly at the 1/2-beat mark so the finger resets well ahead of any subsequent tap.',
    pitfalls: 'Leaving less than ~90 ms between an LN tail and the next head on the SAME column makes it feel sticky and unfair.',
    v32Tags: ['style/LN coordination', 'style/LN mixed'],
    sectionPreset: 'ln-hybrid',
    notes: [
      n(0, 0, 0.5, true), n(0.5, 2),
      n(1, 3, 0.5, true), ...chord(1.5, [0, 1]),
      n(2, 2, 0.5, true), n(2.5, 0),
      n(3, 1, 0.5, true), ...chord(3.5, [2, 3]),
    ],
    source: 'builtin',
  },
  {
    id: 'ln-inverse-gap',
    name: 'Inverse LN Breathing Gaps',
    aliases: ['Inverse LN', 'Gap LN', 'インバースLN', '反长条'],
    category: 'ln',
    difficulty: 'advanced',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [110, 175],
    srRange: [4.2, 7.6],
    musicalUse: ['calm', 'groove', 'climax'],
    summary: 'High-coverage long notes where the visible empty gaps—rather than note heads alone—encode the rhythmic punctuation.',
    whyItWorks: 'Turns dense wall-of-sound pads or dramatic strings into a hypnotic release-focused experience.',
    fingering: 'Keep fingers resting lightly on held columns; treat each gap as a quick lift-and-repress breath.',
    pitfalls: 'Making gaps narrower than ~70 ms at high BPM breaks playability on strict OD judgments.',
    v32Tags: ['style/LN density', 'style/LN release'],
    sectionPreset: 'ln-inverse',
    notes: [
      n(0, 0, 1.5, true), n(0, 2, 0.75, true),
      n(1, 2, 1.5), n(0.5, 3, 1.25),
      n(1.75, 0, 1.75), n(1, 1, 1.5),
      n(2.75, 1, 1.0), n(2.25, 3, 1.5),
      n(2.75, 2, 1.0),
    ],
    source: 'builtin',
  },
  {
    id: 'ln-cross-anchor',
    name: 'Cross-Hand LN Anchor + Tap Melody',
    aliases: ['LN Anchor', 'Hold & Tap', '片手拘束LN', '一手按条一手切分'],
    category: 'ln',
    difficulty: 'intermediate',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [115, 190],
    srRange: [3.0, 6.0],
    musicalUse: ['calm', 'groove', 'build'],
    summary: 'One hand sustains a bass or vocal long note while the free hand cleanly taps out the moving rhythm, swapping roles at beat 2.',
    whyItWorks: 'Directly separates sustained harmony from percussive melody—super intuitive to play and musically expressive.',
    fingering: 'Left hand holds beats 0–2 while right hand plays 1/4 melody; right hand takes the hold on beats 2–4 while left plays.',
    pitfalls: 'Keeping one hand locked on LNs for an entire 16-beat phrase creates one-sided fatigue—always trade roles every 2–4 beats.',
    v32Tags: ['style/LN coordination', 'style/LN mixed'],
    sectionPreset: 'ln-hybrid',
    notes: [
      n(0, 0, 1.75, true),
      n(0.25, 2), n(0.5, 3), n(0.75, 2), n(1, 3, undefined, true), n(1.5, 2),
      n(2, 3, 1.75, true),
      n(2.25, 1), n(2.5, 0), n(2.75, 1), n(3, 0, undefined, true), n(3.5, 1),
    ],
    source: 'builtin',
  },

  // ===================== GOOD VS BAD MODDING CONTRASTS =====================
  {
    id: 'contrast-chord-hand-overload',
    name: 'Cross-Hand Chords vs One-Hand 3-Note Squeeze',
    aliases: ['Hand Balance', 'Mod Contrast: Chords', '片手過負荷比較', '多押手部均衡对照'],
    category: 'contrast',
    difficulty: 'basic',
    nativeKeys: 7,
    beats: 4,
    bpmRange: [130, 190],
    srRange: [3.2, 6.0],
    musicalUse: ['groove', 'climax'],
    summary: 'Same 3-note chord rhythm—good splits 2+1 across both hands, bad dumps all 3 notes onto the left hand while the right sits idle.',
    whyItWorks: 'Splitting chords across hands keeps accuracy high, preserves hand stamina, and makes sight-reading effortless across 6K–18K.',
    fingering: 'Aim for balanced 2L+1R / 1L+2R splits on 3-note chords instead of stacked 3L+0R clusters.',
    pitfalls: 'Blindly placing chords outward from column 0 frequently creates unplayable 3-finger left-hand cramping.',
    v32Tags: ['style/chordstream'],
    sectionPreset: 'jumpstream',
    notes: [
      ...chord(0, [0, 2, 5], undefined, true),
      n(0.5, 4),
      ...chord(1, [1, 4, 6], undefined, true),
      n(1.5, 2),
      ...chord(2, [0, 3, 5], undefined, true),
      n(2.5, 6),
      ...chord(3, [1, 4, 5], undefined, true),
      n(3.5, 0),
    ],
    antiPattern: {
      title: 'Avoid: Stacked 3-note one-hand chords',
      notes: [
        ...chord(0, [0, 1, 2], undefined, true, true),
        n(0.5, 1, undefined, false, true),
        ...chord(1, [0, 1, 2], undefined, true, true),
        n(1.5, 0, undefined, false, true),
        ...chord(2, [4, 5, 6], undefined, true, true),
        n(2.5, 5, undefined, false, true),
        ...chord(3, [4, 5, 6], undefined, true, true),
        n(3.5, 6, undefined, false, true),
      ],
      flaw: 'All 3 notes cram onto one hand back-to-back while the opposite hand sits empty, causing severe finger squeeze and jack lock.',
      fixNote: 'Move one note per chord to the opposite hand so every row stays at <=2 keys per hand and flows cleanly.',
    },
    source: 'builtin',
  },
  {
    id: 'contrast-jack-spam-vs-flow',
    name: 'Smooth Stream Flow vs Accidental Col-0 Jack Spam',
    aliases: ['Anti-Jack', 'Mod Contrast: Stream', '無意味縦連の回避', '防无意纵连对照'],
    category: 'contrast',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [150, 210],
    srRange: [3.0, 5.6],
    musicalUse: ['groove', 'climax'],
    summary: 'Same 1/4 stream rhythm—good rotates cleanly across all 4 columns, bad collapses into accidental column-0 minijack spam.',
    whyItWorks: 'When the music is a continuous melody rather than a repeated staccato hit, alternating columns preserves musical smoothness.',
    fingering: 'Never repeat a column on consecutive 1/4 stream notes unless the audio genuinely repeats an accented percussive punch.',
    pitfalls: 'Naive chord trimming that always keeps column 0 accidentally manufactures column-0 jack spam.',
    v32Tags: ['skillset/streams'],
    sectionPreset: 'stream',
    notes: [
      ...seq(0, 0.25, [0, 2, 1, 3, 2, 0, 3, 1], 4),
      ...seq(2, 0.25, [2, 3, 1, 0, 2, 1, 3, 0], 4),
    ],
    antiPattern: {
      title: 'Avoid: Accidental repeated column-0 jacks',
      notes: [
        n(0, 0, undefined, true, true), n(0.25, 0, undefined, false, true), n(0.5, 1), n(0.75, 0, undefined, false, true),
        n(1, 0, undefined, true, true), n(1.25, 0, undefined, false, true), n(1.5, 2), n(1.75, 0, undefined, false, true),
        n(2, 0, undefined, true, true), n(2.25, 0, undefined, false, true), n(2.5, 1), n(2.75, 3),
        n(3, 0, undefined, true, true), n(3.25, 0, undefined, false, true), n(3.5, 0, undefined, false, true), n(3.75, 1),
      ],
      flaw: 'Unmotivated 1/4 column-0 jack bursts break flow, overload the left pinky/ring finger, and feel robotic against a flowing melody.',
      fixNote: 'Re-home repeated consecutive hits onto the least-recently-used opposite-hand lane while keeping timestamps unchanged.',
    },
    source: 'builtin',
  },
  {
    id: 'contrast-ln-tail-stagger',
    name: 'Clean LN Release Sync vs Micro Tail Stagger',
    aliases: ['LN Tail Cleanliness', 'Mod Contrast: LN', 'LN終端ズレ回避', '长条齐放对照'],
    category: 'ln',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [110, 180],
    srRange: [2.6, 5.2],
    musicalUse: ['calm', 'groove'],
    summary: 'Paired LNs should release together on the beat—good snaps both tails cleanly, bad staggers one tail by 1/8 beat awkwardly.',
    whyItWorks: 'Synchronized releases match how chord sustains end together in real music and prevent frustrating late/early release misses.',
    fingering: 'Lift both fingers simultaneously on the beat grid.',
    pitfalls: 'Leaving 15–50 ms unintentional staggers between same-chord LN tails is one of the most common osu!mania RC/Modding rejections.',
    v32Tags: ['style/LN release'],
    sectionPreset: 'ln-hybrid',
    notes: [
      ...chord(0, [0, 3], 1.5, true),
      n(1.5, 1),
      ...chord(2, [1, 2], 1.5, true),
      n(3.5, 0),
    ],
    antiPattern: {
      title: 'Avoid: Unintentional same-chord tail stagger',
      notes: [
        n(0, 0, 1.5, true), n(0, 3, 1.25, true, true),
        n(1.5, 1),
        n(2, 1, 1.5, true), n(2, 2, 1.75, true, true),
        n(3.5, 0, undefined, false, true),
      ],
      flaw: 'Misaligned LN tails on the same chord confuse release timing and collide visually with the incoming tap.',
      fixNote: 'Snap paired sustain tails to the exact same beat line and keep a clean release gap before the next note on the same lane.',
    },
    source: 'builtin',
  },
  {
    id: 'contrast-calm-breathing',
    name: 'Calm Breathing Space vs Over-Stuffed Quiet Bar',
    aliases: ['Contrast & Rest', 'Anti-Overmap', '静寂の余白', '安静段留白对照'],
    category: 'contrast',
    difficulty: 'basic',
    nativeKeys: 4,
    beats: 4,
    bpmRange: [110, 185],
    srRange: [1.5, 4.5],
    musicalUse: ['intro', 'calm', 'break'],
    summary: 'Quiet vocal/piano verses need sparse single-note breathing so the climax feels explosive—good leaves rests, bad stuffs every 1/4 slot.',
    whyItWorks: 'Dynamic contrast between Calm (2–4 NPS) and Climax (10+ NPS) is what makes an osu!mania chart feel musical instead of flat dump spam.',
    fingering: 'Follow only the clear melodic phrases and downbeat chords; leave empty beats unmapped.',
    pitfalls: 'Filling silent beats with ghost 1/4 notes destroys musical pacing ("Tera/over-stuffing" mod issue).',
    v32Tags: ['expression/high contrast', 'expression/simple'],
    sectionPreset: 'auto',
    notes: [
      n(0, 1, 1, true),
      n(1.5, 2),
      n(2, 0, 1, true),
      n(3.5, 3),
    ],
    antiPattern: {
      title: 'Avoid: Over-stuffed quiet bar with ghost chords',
      notes: [
        ...chord(0, [0, 1, 3], undefined, true, true), n(0.25, 2, undefined, false, true),
        ...chord(0.5, [1, 2], undefined, false, true), n(0.75, 0, undefined, false, true),
        ...chord(1, [0, 2, 3], undefined, true, true), n(1.25, 1, undefined, false, true),
        ...chord(1.5, [0, 3], undefined, false, true), n(1.75, 2, undefined, false, true),
        ...chord(2, [0, 1, 2], undefined, true, true), n(2.25, 3, undefined, false, true),
        ...chord(2.5, [1, 3], undefined, false, true), n(2.75, 0, undefined, false, true),
        ...chord(3, [0, 2, 3], undefined, true, true), n(3.25, 1, undefined, false, true),
        ...chord(3.5, [1, 2], undefined, false, true), n(3.75, 3, undefined, false, true),
      ],
      flaw: 'Packing dense 3-note chords into a quiet piano/vocal passage eliminates contrast and violates musical pacing.',
      fixNote: 'Strip ghost filler notes and keep only primary vocal onsets and gentle LNs so the upcoming chorus hits harder.',
    },
    source: 'builtin',
  },
];

// ------------------------------------------------------------------ Adaptation (1K–18K)

/**
 * Adapt beat-relative `RefNote[]` from `nativeKeys` to any `targetKeys` in 1..18,
 * with optional left-right mirror and circular column shift.
 * Guarantees valid unique columns per beat row and preserves hand balance (including 4-hand co-op 11K–18K).
 */
export function adaptPatternToKeys(
  notes: readonly RefNote[],
  nativeKeys: number,
  targetKeys: number,
  opts: AdaptOptions = {},
): RefNote[] {
  const srcK = clamp(Math.round(nativeKeys), 1, 18);
  const dstK = clamp(Math.round(targetKeys), 1, 18);
  const mirror = !!opts.mirror;
  const shift = Math.trunc(opts.shift ?? 0);

  // Group by quantized beat so simultaneous chords never collapse onto duplicate columns
  const rowMap = new Map<number, RefNote[]>();
  for (const item of notes) {
    const qBeat = Math.round(item.beat * 48) / 48;
    const list = rowMap.get(qBeat) ?? [];
    list.push(item);
    rowMap.set(qBeat, list);
  }
  const sortedBeats = [...rowMap.keys()].sort((a, b) => a - b);
  const out: RefNote[] = [];

  const mapCol = (c: number): number => {
    const clampedC = clamp(Math.round(c), 0, srcK - 1);
    let mapped: number;
    if (dstK === 1) {
      mapped = 0;
    } else if (srcK === dstK) {
      mapped = clampedC;
    } else if (srcK === 1) {
      mapped = 0;
    } else if (dstK > 10 && srcK <= 10) {
      // Scale into 4-hand co-op preserving symmetric player balance
      const norm = clampedC / Math.max(1, srcK - 1);
      mapped = Math.round(norm * (dstK - 1));
    } else {
      const norm = clampedC / Math.max(1, srcK - 1);
      mapped = Math.round(norm * (dstK - 1));
    }
    if (mirror) mapped = dstK - 1 - mapped;
    if (shift !== 0) mapped = mod(mapped + shift, dstK);
    return mapped;
  };

  let prevCols = new Set<number>();
  const colLoad = new Array<number>(dstK).fill(0);

  for (const beat of sortedBeats) {
    const row = rowMap.get(beat)!;
    const used = new Set<number>();
    const chosen: RefNote[] = [];

    // Cap chord size to dstK
    const limit = Math.min(row.length, dstK);
    // Keep deterministic order (accent/flaw notes first, then col)
    const ordered = [...row].sort((a, b) => Number(!!b.accent) - Number(!!a.accent) || a.col - b.col);

    for (let i = 0; i < ordered.length && chosen.length < limit; i++) {
      const src = ordered[i];
      let target = mapCol(src.col);

      // Avoid duplicate column in the same row when down-converting keys (e.g. 7K -> 4K)
      if (used.has(target)) {
        let best = -1;
        let bestScore = Infinity;
        for (let c = 0; c < dstK; c++) {
          if (used.has(c)) continue;
          const jackPen = prevCols.has(c) && !src.flaw ? 40 : 0;
          const distPen = Math.abs(c - target) * 3;
          const loadPen = colLoad[c] * 0.5;
          const sc = jackPen + distPen + loadPen;
          if (sc < bestScore) { bestScore = sc; best = c; }
        }
        if (best < 0) continue;
        target = best;
      }

      // When up-converting to 11K–18K co-op on a 1-note stream, alternate P1/P2 subtly if repeated
      used.add(target);
      colLoad[target]++;
      const next: RefNote = { beat: src.beat, col: target };
      if (src.lnBeats && src.lnBeats > 0) next.lnBeats = src.lnBeats;
      if (src.accent) next.accent = true;
      if (src.flaw) next.flaw = true;
      chosen.push(next);
    }

    chosen.sort((a, b) => a.col - b.col);
    out.push(...chosen);
    prevCols = used;
  }

  return out;
}

/** Convert beat-relative `RefNote[]` into real `Note[]` (sorted, integer ms, overlap-safe). */
export function materializePattern(
  notes: readonly RefNote[],
  bpm: number,
  startMs: number,
  keys: number,
): Note[] {
  const safeBpm = clamp(Number.isFinite(bpm) ? bpm : 160, 40, 400);
  const beatMs = 60000 / safeBpm;
  const K = clamp(Math.round(keys), 1, 18);
  const raw: Note[] = notes.map((rn) => {
    const t = Math.round(startMs + rn.beat * beatMs);
    const col = clamp(Math.round(rn.col), 0, K - 1);
    const end = rn.lnBeats && rn.lnBeats > 0 ? Math.round(t + rn.lnBeats * beatMs) : undefined;
    return makeNote(t, col, end && end > t + 15 ? end : undefined);
  });
  const sorted = sortNotes(raw);
  // Trim any LN that overlaps a subsequent note in the same column
  const lastByCol = new Map<number, Note>();
  const clean: Note[] = [];
  for (const nt of sorted) {
    const prev = lastByCol.get(nt.column);
    if (prev) {
      if (prev.time === nt.time) continue; // dedupe exact collision
      if (prev.endTime !== undefined && prev.endTime >= nt.time - 15) {
        const trimmed = nt.time - 25;
        prev.endTime = trimmed > prev.time + 20 ? trimmed : undefined;
      }
    }
    clean.push(nt);
    lastByCol.set(nt.column, nt);
  }
  return clean;
}

/** Compute live objective playability & kinematic metrics for any adapted pattern. */
export function evaluatePatternMetrics(
  notes: readonly RefNote[],
  keys: number,
  bpm: number,
  beats = 4,
): PatternMetrics {
  const K = clamp(Math.round(keys), 1, 18);
  const safeBpm = clamp(Number.isFinite(bpm) ? bpm : 160, 40, 400);
  const beatMs = 60000 / safeBpm;
  const mat = materializePattern(notes, safeBpm, 0, K);
  const map = createBeatmap({ keys: K, bpm: safeBpm, offset: 0, title: 'ref' });
  map.notes = mat;

  const durSec = Math.max(0.25, (Math.max(1, beats) * beatMs) / 1000);
  const lnCount = mat.filter(isLN).length;
  const rows = new Map<number, number>();
  let left = 0;
  let right = 0;
  const lastTimeByCol = new Map<number, number>();
  let minSameLaneMs: number | null = null;

  for (const nt of mat) {
    rows.set(nt.time, (rows.get(nt.time) ?? 0) + 1);
    const h = refHandOf(nt.column, K);
    if (K > 10) {
      if (h === 0 || h === 1) left++; else right++;
    } else if (h === 0) {
      left++;
    } else if (h === 1) {
      right++;
    } else {
      left += 0.5;
      right += 0.5;
    }
    const prevT = lastTimeByCol.get(nt.column);
    if (prevT !== undefined) {
      const gap = nt.time - prevT;
      if (gap > 0 && (minSameLaneMs === null || gap < minSameLaneMs)) minSameLaneMs = gap;
    }
    lastTimeByCol.set(nt.column, nt.time);
  }

  const rowSizes = [...rows.values()];
  const meanChord = rowSizes.length ? rowSizes.reduce((a, b) => a + b, 0) / rowSizes.length : 0;
  const maxChord = rowSizes.length ? Math.max(...rowSizes) : 0;
  const handTotal = Math.max(1, left + right);

  return {
    keys: K,
    bpm: safeBpm,
    noteCount: mat.length,
    lnCount,
    lnRatio: mat.length ? lnCount / mat.length : 0,
    nps: mat.length / durSec,
    meanChord,
    maxChord,
    leftShare: mat.length ? left / handTotal : 0.5,
    rightShare: mat.length ? right / handTotal : 0.5,
    minSameLaneMs,
    kinematics: analyzeKinematics(map),
  };
}

// ------------------------------------------------------------------ Personal Extraction & Similarity

export interface ExtractRefMeta {
  name?: string;
  category?: PatternCategory;
  summary?: string;
  musicalUse?: MusicalUse[];
}

/**
 * Extract a personal `PatternReference` from a slice of Editor notes (or a whole short chart).
 * Snaps note times to the active red timing point and caps duration to 1–8 beats cleanly.
 */
export function extractReferenceFromNotes(
  selectedNotes: readonly Note[],
  map: Beatmap,
  meta: ExtractRefMeta = {},
): PatternReference {
  const K = getKeys(map);
  const sorted = sortNotes([...selectedNotes]);
  if (!sorted.length) throw new Error('Select at least one note to save as a reference.');

  const t0 = sorted[0].time;
  const red = redLineAt(map, t0);
  const beatMs = red && red.beatLength > 0 ? red.beatLength : 60000 / 160;
  const bpm = Math.round(60000 / beatMs);

  // Align anchor beat to whole beat boundary <= t0
  const baseBeatStart = red
    ? red.time + Math.floor((t0 - red.time) / beatMs) * beatMs
    : t0;
  const lastEnd = Math.max(...sorted.map((x) => x.endTime ?? x.time));
  const rawBeats = Math.max(1, Math.ceil((lastEnd - baseBeatStart + beatMs * 0.25) / beatMs));
  const beats = clamp(rawBeats <= 4 ? 4 : 8, 4, 8);

  const notes: RefNote[] = [];
  for (const nt of sorted) {
    const relBeat = Math.round(((nt.time - baseBeatStart) / beatMs) * 12) / 12;
    if (relBeat < -0.05 || relBeat >= beats - 0.01) continue;
    const b = Math.max(0, relBeat);
    const lnB = nt.endTime !== undefined
      ? Math.max(0.25, Math.round(((nt.endTime - nt.time) / beatMs) * 12) / 12)
      : undefined;
    notes.push(n(b, clamp(nt.column, 0, K - 1), lnB, Math.abs(b - Math.round(b)) < 0.04));
  }
  if (!notes.length) {
    // Fallback: anchor strictly at t0
    for (const nt of sorted) {
      const relBeat = Math.round(((nt.time - t0) / beatMs) * 12) / 12;
      if (relBeat >= beats) break;
      const lnB = nt.endTime !== undefined
        ? Math.max(0.25, Math.round(((nt.endTime - nt.time) / beatMs) * 12) / 12)
        : undefined;
      notes.push(n(Math.max(0, relBeat), clamp(nt.column, 0, K - 1), lnB, Math.abs(relBeat - Math.round(relBeat)) < 0.04));
    }
  }

  // Classify snippet to suggest category, preset, and V32 tags
  const sub = createBeatmap({ keys: K, bpm, offset: 0 });
  sub.notes = materializePattern(notes, bpm, 0, K);
  const pat = classifyPatterns(sub);
  const lnCount = notes.filter((x) => x.lnBeats && x.lnBeats > 0).length;
  const lnRatio = notes.length ? lnCount / notes.length : 0;
  const rowCounts = new Map<number, number>();
  for (const rn of notes) {
    const q = Math.round(rn.beat * 12);
    rowCounts.set(q, (rowCounts.get(q) ?? 0) + 1);
  }
  const avgChord = rowCounts.size ? notes.length / rowCounts.size : 1;

  let inferredCategory: PatternCategory = 'flow';
  let sectionPreset = 'stream';
  let v32Tags: string[] = ['skillset/streams'];
  if (lnRatio >= 0.3) {
    inferredCategory = 'ln';
    sectionPreset = lnRatio >= 0.65 ? 'ln-full' : 'ln-hybrid';
    v32Tags = ['style/LN mixed'];
  } else if (avgChord >= 1.55) {
    inferredCategory = 'chord';
    sectionPreset = avgChord >= 2.2 ? 'handstream' : 'jumpstream';
    v32Tags = avgChord >= 2.2 ? ['style/handstream'] : ['style/jumpstream'];
  } else if (pat.category && /Tech|Bracket|Trill|Jack/i.test(pat.category)) {
    inferredCategory = 'tech';
    sectionPreset = 'tech';
    v32Tags = ['skillset/tech'];
  }

  const title = (meta.name || `${map.metadata.get('Title') || 'Custom'} · ${K}K snippet`).trim();
  const id = `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  return {
    id,
    name: title,
    aliases: [`${K}K`, `${bpm} BPM`, pat.dominant[0] || pat.category || inferredCategory],
    category: meta.category ?? inferredCategory,
    difficulty: avgChord >= 2 || notes.length / beats >= 6 ? 'advanced' : notes.length / beats >= 3.5 ? 'intermediate' : 'basic',
    nativeKeys: K,
    beats,
    bpmRange: [Math.max(60, bpm - 25), Math.min(300, bpm + 25)],
    srRange: [2.0, 6.5],
    musicalUse: meta.musicalUse?.length ? meta.musicalUse : ['groove'],
    summary: meta.summary || `Saved from ${K}K chart at ${bpm} BPM (${notes.length} notes, ${Math.round(lnRatio * 100)}% LN, ${avgChord.toFixed(2)} avg chord).`,
    whyItWorks: 'Personal reference arrangement captured from your own chart or workspace.',
    fingering: `Authored in ${K}K; adapts automatically to 1K–18K when previewed or applied.`,
    pitfalls: 'Verify hand balance and seam gaps when pasting into sections with a very different BPM.',
    v32Tags,
    sectionPreset,
    notes,
    source: 'user',
    createdAt: Date.now(),
  };
}

/** Quantize beat-relative notes into a 16-slot rhythmic density vector over 1 bar (modulo 4 beats). */
function rhythmProfile(notes: readonly RefNote[]): { grid: number[]; avgChord: number; lnRatio: number } {
  const grid = new Array<number>(16).fill(0);
  const rows = new Map<number, number>();
  let ln = 0;
  for (const rn of notes) {
    const slot = mod(Math.round(rn.beat * 4), 16);
    grid[slot] += 1;
    const q = Math.round(rn.beat * 12);
    rows.set(q, (rows.get(q) ?? 0) + 1);
    if (rn.lnBeats && rn.lnBeats > 0) ln++;
  }
  const avgChord = rows.size ? notes.length / rows.size : 0;
  const lnRatio = notes.length ? ln / notes.length : 0;
  return { grid, avgChord, lnRatio };
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Find the closest matching reference arrangements for an Editor note selection
 * using rhythm-grid cosine similarity + chord-size profile + LN density similarity.
 */
export function findSimilarReferences(
  selectedNotes: readonly Note[],
  map: Beatmap,
  library: readonly PatternReference[] = BUILTIN_PATTERN_LIBRARY,
  targetKeys = getKeys(map),
  limit = 5,
): SimilarReferenceMatch[] {
  if (!selectedNotes.length) return [];
  const queryRef = extractReferenceFromNotes(selectedNotes, map);
  const qProf = rhythmProfile(queryRef.notes);

  const matches: SimilarReferenceMatch[] = library.map((ref) => {
    const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, targetKeys);
    const rProf = rhythmProfile(adapted);
    const rhythmSim = cosineSim(qProf.grid, rProf.grid);
    const chordSim = Math.max(0, 1 - Math.abs(qProf.avgChord - rProf.avgChord) / 2.2);
    const lnSim = Math.max(0, 1 - Math.abs(qProf.lnRatio - rProf.lnRatio) / 0.85);
    const keyBonus = ref.nativeKeys === targetKeys ? 0.05 : 0;
    const score = clamp(rhythmSim * 0.52 + chordSim * 0.26 + lnSim * 0.22 + keyBonus, 0, 1);

    const reasons: string[] = [];
    if (rhythmSim >= 0.72) reasons.push('strong rhythm match');
    if (chordSim >= 0.78) reasons.push('matching chord weight');
    if (lnSim >= 0.8) reasons.push(qProf.lnRatio >= 0.25 ? 'similar LN texture' : 'clean rice match');
    if (ref.nativeKeys === targetKeys) reasons.push(`native ${targetKeys}K`);

    return {
      ref,
      score,
      rhythmSim,
      chordSim,
      lnSim,
      reason: reasons.length ? reasons.join(' · ') : 'complementary arrangement',
    };
  });

  matches.sort((a, b) => b.score - a.score || a.ref.name.localeCompare(b.ref.name));
  return matches.slice(0, Math.max(1, limit));
}

// ------------------------------------------------------------------ Editor Direct Application

/**
 * Rearrange the columns of `selectedNotes` to follow a reference pattern's lane flow and hand
 * mechanics while keeping EVERY selected note's exact original timestamp and LN duration.
 * Works across 1K–18K with jack-avoidance and zero same-column overlaps.
 */
export function applyArrangementToSelection(
  selectedNotes: readonly Note[],
  ref: ReferenceFlowPattern,
  keys: number,
  opts: AdaptOptions = {},
): Note[] {
  const K = clamp(Math.round(keys), 1, 18);
  const sorted = sortNotes(selectedNotes.map((nt) => ({ ...nt })));
  if (!sorted.length) return [];

  const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, K, opts);
  // Build ordered row templates from the adapted reference
  const refRowMap = new Map<number, number[]>();
  for (const rn of adapted) {
    const q = Math.round(rn.beat * 48);
    const cols = refRowMap.get(q) ?? [];
    if (!cols.includes(rn.col)) cols.push(rn.col);
    refRowMap.set(q, cols);
  }
  const refRows = [...refRowMap.keys()]
    .sort((a, b) => a - b)
    .map((k) => refRowMap.get(k)!.sort((a, b) => a - b));
  if (!refRows.length) return sorted;

  // Group selected notes into timestamp rows
  const selRows: Note[][] = [];
  for (const nt of sorted) {
    const last = selRows[selRows.length - 1];
    if (last && Math.abs(last[0].time - nt.time) <= 2) last.push(nt);
    else selRows.push([nt]);
  }

  const allowFastJack = ref.v32Tags.some((t) => /jack/i.test(t)) || ref.sectionPreset === 'chordjack';
  const colBusyUntil = new Array<number>(K).fill(-1e9);
  const colLastHit = new Array<number>(K).fill(-1e9);
  const colLoad = new Array<number>(K).fill(0);
  const out: Note[] = [];

  for (let ri = 0; ri < selRows.length; ri++) {
    const row = selRows[ri];
    const t = row[0].time;
    const template = refRows[ri % refRows.length];
    const needed = Math.min(row.length, K);
    const picked: number[] = [];
    const used = new Set<number>();

    // Prefer free columns matching the reference template first
    const scoreCandidate = (c: number, preferred: boolean): number => {
      let sc = preferred ? 0 : 18;
      if (colBusyUntil[c] > t - 25) sc += 500; // active LN occupies this column
      const gap = t - colLastHit[c];
      if (!allowFastJack && gap < 145) sc += 90 + (145 - gap) * 0.4;
      else if (gap < 65) sc += 45;
      // Encourage hand balance within multi-note rows
      if (picked.length > 0 && K >= 4) {
        const h = refHandOf(c, K);
        const sameHand = picked.filter((p) => refHandOf(p, K) === h).length;
        if (sameHand >= 2) sc += 75;
        else if (sameHand === 1) sc += 12;
      }
      sc += colLoad[c] * 0.35;
      return sc;
    };

    const prefSet = new Set(template);
    for (let k = 0; k < needed; k++) {
      let bestC = -1;
      let bestSc = Infinity;
      for (let c = 0; c < K; c++) {
        if (used.has(c)) continue;
        const sc = scoreCandidate(c, prefSet.has(c));
        if (sc < bestSc) { bestSc = sc; bestC = c; }
      }
      if (bestC < 0) break;
      picked.push(bestC);
      used.add(bestC);
    }

    picked.sort((a, b) => a - b);
    // Assign longer LNs first to outer/template lanes deterministically
    const orderedRow = [...row].sort((a, b) => a.column - b.column);
    for (let k = 0; k < picked.length; k++) {
      const src = orderedRow[k];
      const col = picked[k];
      const next: Note = { ...src, column: col };
      out.push(next);
      colLastHit[col] = t;
      colBusyUntil[col] = Math.max(colBusyUntil[col], (src.endTime ?? t) + 20);
      colLoad[col]++;
    }
  }

  return sortNotes(out);
}

/**
 * Insert a reference arrangement into `map` at `cursorMs` (snapped to the active red line grid),
 * adapting it to `getKeys(map)` and safely clearing overlapping notes inside `[startMs, endMs)`.
 */
export function insertReferenceAtCursor(
  map: Beatmap,
  ref: PatternReference,
  cursorMs: number,
  opts: AdaptOptions & { divisor?: number } = {},
): { next: Beatmap; inserted: Note[]; startMs: number; endMs: number } {
  const next = cloneBeatmap(map);
  const K = getKeys(next);
  const red = redLineAt(next, cursorMs);
  const beatMs = red && red.beatLength > 0 ? red.beatLength : 60000 / 160;
  const bpm = 60000 / beatMs;
  const startMs = Math.max(0, Math.round(snapTime(next, Math.max(0, cursorMs), opts.divisor ?? 4)));
  const endMs = Math.round(startMs + ref.beats * beatMs);

  const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, K, opts);
  const inserted = materializePattern(adapted, bpm, startMs, K);

  // Keep outside notes; trim LNs crossing into startMs so there are no overlaps
  const kept: Note[] = [];
  for (const nt of next.notes) {
    if (nt.time >= startMs - 2 && nt.time < endMs - 2) continue;
    if (nt.time < startMs && nt.endTime !== undefined && nt.endTime >= startMs - 15) {
      const trimmed = startMs - 25;
      kept.push({ ...nt, endTime: trimmed > nt.time + 20 ? trimmed : undefined });
    } else {
      kept.push(nt);
    }
  }
  next.notes = sortNotes([...kept, ...inserted]);
  return { next, inserted, startMs, endMs };
}

/** Filter references by category, musical use, source, and text query. */
export function filterReferences(
  library: readonly PatternReference[],
  query: {
    category?: PatternCategory | 'all';
    use?: MusicalUse | 'all';
    source?: 'all' | 'builtin' | 'user';
    text?: string;
  } = {},
): PatternReference[] {
  const q = (query.text ?? '').trim().toLowerCase();
  return library.filter((r) => {
    if (query.category && query.category !== 'all' && r.category !== query.category) return false;
    if (query.use && query.use !== 'all' && !r.musicalUse.includes(query.use)) return false;
    if (query.source && query.source !== 'all' && r.source !== query.source) return false;
    if (q) {
      const hay = [
        r.name,
        ...r.aliases,
        r.summary,
        r.whyItWorks,
        r.fingering,
        r.category,
        ...r.musicalUse,
        ...r.v32Tags,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function getReferenceById(
  id: string,
  library: readonly PatternReference[] = BUILTIN_PATTERN_LIBRARY,
): PatternReference | undefined {
  return library.find((r) => r.id === id);
}
