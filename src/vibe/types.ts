/**
 * Vibe Mapping v2: shared records of the independent, strict sound-event pipeline.
 *
 * Responsibilities are cleanly separated into 7 stages:
 *   1. Audio loading & stereo timebase (SourceInfo with hash, sample rate, decode & offset metadata)
 *   2. Per-event onset detection & multi-note tracking (Candidate -> SoundEvent with full provenance)
 *   3. Extended musical analysis (MusicalAnalysis — strictly descriptive, never mutates notes/lanes)
 *   4. Per-event stereo panning -> absolute lane mapping (strict sound direction, fixed centre rule)
 *   5. Deterministic chart-format collision handling (VibeCollision log, never moves or shortens LNs)
 *   6. Lossless `.osu` export & round-trip verification (ExportVerification)
 *   7. Compose Workbench synced comparison & diagnostics
 *
 * Times are milliseconds from the start of the decoded audio, kept as sub-ms floats internally;
 * only the written `.osu` note rounds to integer milliseconds. Nothing here depends on beat grids,
 * star targets, pattern templates, or any pretrained/external model weights.
 */
import type { StopReason } from '../core/guard';

/** Stage 1: where the samples came from and how they were decoded */
export interface SourceInfo {
  /** a short name for display (file name, stem name) */
  name: string;
  /** SHA-256 of the encoded file or raw PCM buffer (hex), when computed */
  sha256?: string;
  /** analysis sample rate (Hz) */
  sampleRate: number;
  /** original encoded/decoded sample rate before any resampling (Hz) */
  originalSampleRate?: number;
  /** channels in the file; analysis preserves left and right when there are two */
  channels: number;
  frames: number;
  durationMs: number;
  /** how it was decoded and resampled (e.g. "ffmpeg -ac 2 -ar 44100 f32le", "WebAudio decodeAudioData") */
  decode: string;
  /** known measured decoder delay already subtracted from every time (ms) */
  decodeDelayMs: number;
  /** explicit user/chart offset applied (ms, default 0 in strict mode) */
  offsetMs: number;
  /** mix, recorded stem, separated stem, or synthetic test signal */
  kind: 'mix' | 'recorded-stem' | 'separated-stem' | 'synthetic';
}

export type CandidateDisposition = 'accepted' | 'merged' | 'dropped';

/** Stage 2: one raw detection before candidates are joined into SoundEvents */
export interface Candidate {
  id: string;
  /** which detector found it (e.g. "new-energy:harmonic", "new-energy:unpitched", "swell", "restrike") */
  detector: string;
  timeMs: number;
  /** frequency range it was found in (Hz) */
  hzLo: number;
  hzHi: number;
  /** detector-specific strength (dB over gate) */
  strengthDb: number;
  /** estimated stereo pan (-1 .. 1) of this raw candidate */
  pan: number;
  /** what happened to this candidate */
  disposition: CandidateDisposition;
  /** event id that absorbed this candidate ('accepted' or 'merged') */
  mergedInto?: string;
  /** reason when 'merged' or 'dropped' */
  reason?: string;
}

/**
 * How the end of a sound was decided:
 * - 'decay': natural continuous acoustic decay until `endDropDb` below peak
 * - 'release': rapid amplitude drop after a sustained plateau (explicit note-off / key release)
 * - 'reverb-tail': rapid drop followed by a slow exponential room tail (ended at the decay knee / threshold)
 * - 'restruck': the same pitch at the same place was re-articulated (earlier sound ends at new start)
 * - 'taken-over': a later sound at nearly the same place took over its spectral bins (>80% of energy)
 * - 'audio-end': the audio ended while the sound was still sustaining
 */
export type EndReason = 'decay' | 'release' | 'reverb-tail' | 'restruck' | 'taken-over' | 'audio-end';

export type CenterKind = 'mono' | 'true-center' | 'low-confidence' | 'off-center';

export interface StereoEstimate {
  /** shares of the sound's own energy in the left and right channel (sum 1) */
  left: number;
  right: number;
  /** position -1 (left) … 1 (right), equal-power pan law inverted */
  pan: number;
  /** 0 … 1: how consistently the sound's own components agree on the position */
  confidence: number;
  /**
   * 'components': from the sound's own spectral components; 'mono': no stereo information;
   * 'stem-mix': a mono stem's position MEASURED in the stereo mix (stems.ts);
   * 'stem-declared': a mono stem's position declared by the caller (their own session's pan)
   */
  method: 'components' | 'mono' | 'stem-mix' | 'stem-declared';
  /** distinguishes truly centered stereo from mono and from diffuse/low-confidence panning */
  centerKind: CenterKind;
}

export interface Timbre {
  /** spectral centroid of the sound's components (Hz) */
  brightnessHz: number;
  /** 0 tonal … 1 noise, over the sound's band */
  noisiness: number;
  /** energy at partials vs between them, 0 … 1 */
  harmonicity: number;
  /** time from start to peak (ms) */
  attackMs: number;
  /** decay rate after the peak (dB/s, negative is decaying) */
  decayDbPerS: number;
  /** peak level relative to the loudest moment of the source (dB, preserves quiet-vs-loud contrast) */
  levelDb: number;
  /** level relative to the local 4 s median event level (dB) */
  relativeDynamicsDb: number;
}

export type InstrumentLabel =
  | 'kick'
  | 'snare'
  | 'hat'
  | 'percussion'
  | 'bass'
  | 'melody'
  | 'harmony'
  | 'pad'
  | 'texture'
  | 'unknown';

export type MusicalRole = 'drums' | 'bass' | 'melody' | 'harmony' | 'texture' | 'unknown';

export interface InstrumentEstimate {
  label: InstrumentLabel;
  role: MusicalRole;
  /** 0 … 1 acoustic heuristic confidence; never treated as ground truth */
  confidence: number;
}

export type EventStatus =
  /** exported as a note in the `.osu` chart */
  | 'written'
  /** detected, but its lane was already occupied by an active LN or same-ms note (`blockedBy`) */
  | 'blocked'
  /** detected, but outside the requested scope range */
  | 'out-of-range'
  /** absorbed into another event during de-duplication */
  | 'merged'
  /** rejected by noise/energy gate */
  | 'dropped';

export interface SoundEvent {
  /** stable deterministic eventId: same audio and settings produce the same id */
  id: string;
  source: string;
  /** detected start and end (ms, unrounded sub-ms precision) */
  startMs: number;
  endMs: number;
  endReason: EndReason;
  /** event id that ended this sound ('restruck' or 'taken-over') */
  endedBy?: string;
  /** fundamental (Hz) when pitched, null for unpitched sounds */
  pitchHz: number | null;
  /** how clearly pitched, 0 … 1 */
  pitchClarity: number;
  /** pitch over time when it moves ([timeMs, hz]), sparse */
  pitchTrack?: [number, number][];
  /** frequencies (Hz) of the spectral components that make up the sound */
  partialsHz: number[];
  timbre: Timbre;
  /** acoustic heuristic instrument & role estimate with explicit confidence */
  instrument: InstrumentEstimate;
  stereo: StereoEstimate;
  /** pre-merge candidate ids joined into this sound, and human-readable reasons */
  candidates: string[];
  joinedBecause: string[];
  /** absolute column 0 .. (K-1) from strict stereo position mapping */
  lane: number;
  status: EventStatus;
  /** event id whose note held the lane when status === 'blocked' */
  blockedBy?: string;
  /** deterministic collision resolution rule applied */
  selectionRule?: string;
  /** note as written to `.osu` (only present when status === 'written') */
  note?: { timeMs: number; endMs?: number; lane: number };
}

/** Stage 5: explicit record of an unrepresentable / collided event */
export interface VibeCollision {
  eventId: string;
  blockedByEventId: string;
  timeMs: number;
  endMs: number;
  lane: number;
  pan: number;
  blockingStartMs: number;
  blockingEndMs?: number;
  selectionRule: string;
}

/** Stage 3: descriptive musical segment analysis (read-only; never mutates strict chart output) */
export type SegmentMood = 'sparse' | 'calm' | 'ambient' | 'building' | 'driving' | 'intense';

export interface MusicalSegment {
  t0Ms: number;
  t1Ms: number;
  /** mean event level in dB relative to song peak (preserves quiet vs loud contrast) */
  meanLevelDb: number;
  peakLevelDb: number;
  dynamicRangeDb: number;
  /** detected events per second in this segment */
  eventRateHz: number;
  /** rhythmic/percussive events per second */
  drumRateHz: number;
  /** mean MIDI pitch of pitched melodic events (null if none) */
  melodyMidiMean: number | null;
  bassPresent: boolean;
  /** pitch-class / register spread of simultaneous pitched events (0 .. 1) */
  harmonySpread: number;
  mood: SegmentMood;
  /** normalized relative energy 0 .. 1 preserving global song contrast */
  energy: number;
  /** explicit uncertainty 0 .. 1 (higher when sparse, low confidence, or mixed cues) */
  uncertainty: number;
}

export interface MusicalAnalysis {
  dynamicFloorDb: number;
  dynamicPeakDb: number;
  dynamicContrastDb: number;
  segments: MusicalSegment[];
  instrumentShare: Record<string, number>;
  roleShare: Record<string, number>;
  /** rough IOI-derived pulse estimate in BPM (descriptive only; never used for snapping) */
  estimatedPulseBpm: number | null;
}

export type CentreRule = 'odd-middle-even-left' | 'odd-middle-even-right';

export interface VibeSettings {
  keys: number;
  /** sounds lasting at least this long (ms) are exported as LNs to their measured end */
  holdFromMs: number;
  /** acoustic sustain drop threshold under peak (dB) */
  endDropDb: number;
  /** fixed documented centre rule for mono / centered sounds */
  centreRule: CentreRule;
  range?: { lo: number; hi: number };
  /** optional wall-clock safety cap for analysis (ms) */
  maxMs?: number;
  /** optional timing red lines (display/metadata only — NEVER used for snapping) */
  timing?: { time: number; beatLength: number; meter?: number }[];
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
}

/** Stage 6: lossless `.osu` export & round-trip verification report (strictly separate from analysis error) */
export interface ExportVerification {
  ok: boolean;
  expectedNotes: number;
  exportedNotes: number;
  roundTripNotes: number;
  maxStartDiffMs: number;
  maxEndDiffMs: number;
  laneMismatches: number;
  shortenedHolds: number;
  missingNotes: number;
  extraNotes: number;
  errors: string[];
}

export interface VibeTrace {
  engine: 'vibe2';
  version: 2;
  sources: SourceInfo[];
  settings: VibeSettings;
  candidates: Candidate[];
  events: SoundEvent[];
  collisions: VibeCollision[];
  musicalAnalysis: MusicalAnalysis;
  /** post-hoc Star Rating Rebirth readout only — NEVER targeted or used to alter notes */
  stars: number;
  exportVerification: ExportVerification;
  guardStoppedBy: StopReason | null;
  summary: {
    events: number;
    written: number;
    holds: number;
    blocked: number;
    outOfRange: number;
    centred: number;
    trueCentred: number;
    lowConfidencePan: number;
    mono: boolean;
    perLane: number[];
    endReasons: Record<EndReason, number>;
  };
}
