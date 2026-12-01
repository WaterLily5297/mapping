/**
 * Vibe Mapping v2: the shared records of an independent sound-event pipeline.
 *
 * The pipeline is: source (samples, time base, provenance) → candidates (raw detections) → sound
 * events (one per independent sound: start, end, pitch, timbre, stereo position, each with its
 * evidence) → lanes (a fixed map from stereo position) → notes (`.osu` rows, collisions resolved by a
 * fixed order, nothing moved or shortened). Every record keeps the ids it came from, so a note can
 * be traced back to the sound and the detections behind it, and a sound that is not in the chart
 * says why.
 *
 * Times are milliseconds from the start of the decoded audio, kept as floats; only the written
 * note rounds to the millisecond `.osu` stores. Nothing here depends on a beat grid, a star target
 * or a trained chart model.
 */

/** where the samples came from and how they were decoded */
export interface SourceInfo {
  /** a short name for display (file name, stem name) */
  name: string;
  /** SHA-256 of the encoded file, when known (hex) */
  sha256?: string;
  sampleRate: number;
  /** channels in the file; analysis keeps left and right when there are two */
  channels: number;
  frames: number;
  durationMs: number;
  /** how it was decoded and resampled ("ffmpeg -ac 2 -ar 44100 f32le", "WebAudio OfflineAudioContext 22050") */
  decode: string;
  /** a known, measured delay the decoding adds, already subtracted from every time (ms) */
  decodeDelayMs: number;
  /** what the samples are: the mix, a recorded stem (from the original session), or a stem a separation model produced */
  kind: 'mix' | 'recorded-stem' | 'separated-stem' | 'synthetic';
}

/** one raw detection, before detections are joined into sounds */
export interface Candidate {
  id: string;
  /** which detector found it */
  detector: string;
  timeMs: number;
  /** frequency range it was found in (Hz) */
  hzLo: number;
  hzHi: number;
  /** detector-specific strength (dB over what was there) */
  strengthDb: number;
}

/** how the end of a sound was decided */
export type EndReason =
  /** its own partials fell `endDropDb` under their peak (acoustic decay or release) */
  | 'decay'
  /** the same pitch at the same place was struck again: the earlier sound ends at the new start */
  | 'restruck'
  /** a later sound took over its frequencies and the mix alone cannot tell them apart */
  | 'taken-over'
  /** the audio ended while it sounded */
  | 'audio-end';

export interface StereoEstimate {
  /** shares of the sound's own energy in the left and right channel (sum 1) */
  left: number;
  right: number;
  /** position -1 (left) … 1 (right), equal-power pan law inverted */
  pan: number;
  /** 0 … 1: how consistently the sound's own components agree on the position (1 for a clean single source) */
  confidence: number;
  /** 'components': from the sound's own spectral components; 'mono': no stereo information */
  method: 'components' | 'mono';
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
  /** peak level relative to the loudest moment of the source (dB) */
  levelDb: number;
}

export type EventStatus =
  /** written as a note */
  | 'written'
  /** found, but its lane was taken at that time (by `blockedBy`) */
  | 'blocked'
  /** found, but outside the requested range */
  | 'out-of-range';

export interface SoundEvent {
  /** stable id: the same audio and settings give the same id */
  id: string;
  source: string;
  /** detected start and end (ms, unrounded) */
  startMs: number;
  endMs: number;
  endReason: EndReason;
  /** the event that ended it ('restruck', 'taken-over') */
  endedBy?: string;
  /** fundamental (Hz) when pitched, null for unpitched sounds */
  pitchHz: number | null;
  /** how clearly pitched, 0 … 1 */
  pitchClarity: number;
  /** pitch over time when it moves (ms, Hz), sparse */
  pitchTrack?: [number, number][];
  /** the frequencies (Hz) of the components that make up the sound */
  partialsHz: number[];
  timbre: Timbre;
  /** a guess, with its confidence; never treated as known */
  instrument: { label: string; confidence: number };
  stereo: StereoEstimate;
  /** the candidates joined into this sound, and why they were joined */
  candidates: string[];
  joinedBecause: string[];
  /** lane from the stereo position (fixed map), and what happened to it */
  lane: number;
  status: EventStatus;
  /** the event whose note held the lane ('blocked') */
  blockedBy?: string;
  /** the note as written ('written'): start and end rounded to the millisecond */
  note?: { timeMs: number; endMs?: number; lane: number };
}

export interface VibeSettings {
  keys: number;
  /** a sound lasting at least this long is a hold (ms) */
  holdFromMs: number;
  /** a sound ends where its own partials fall this far under their peak (dB) */
  endDropDb: number;
  /** centred sounds with an even key count go to the lane left of the centre (fixed) */
  centreRule: 'odd-middle-even-left';
  range?: { lo: number; hi: number };
}

export interface VibeTrace {
  engine: 'vibe2';
  version: number;
  sources: SourceInfo[];
  settings: VibeSettings;
  candidates: Candidate[];
  events: SoundEvent[];
  summary: {
    events: number;
    written: number;
    holds: number;
    blocked: number;
    centred: number;
    mono: boolean;
    perLane: number[];
    endReasons: Record<EndReason, number>;
  };
}
