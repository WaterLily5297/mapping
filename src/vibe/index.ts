/**
 * Vibe Mapping v2 entry point:
 * Stage 1 (SourceInfo) -> Stage 2 (runEngine) -> Stage 3 (analyzeEvents) ->
 * Stage 4 (laneOf) -> Stage 5 (placeEvents + collisions) -> Stage 6 (writeOsu + verifyVibeExportRoundTrip).
 *
 * Completely independent of legacy automap/vibemapping.ts, attacks.ts, learnedlanes.ts, and AI models.
 */
import type { Beatmap } from '../core/beatmap';
import type { StopReason } from '../core/guard';
import { runEngine, isMonoSignal } from './engine';
import { buildTrace, HOLD_FROM_MS, verifyVibeExportRoundTrip } from './chart';
import type { Candidate, SoundEvent, SourceInfo, VibeSettings, VibeTrace } from './types';

export interface VibeInput {
  name: string;
  rate: number;
  left: Float32Array;
  right?: Float32Array | null;
  info?: Partial<SourceInfo>;
}

export type {
  VibeTrace,
  SoundEvent,
  VibeSettings,
  SourceInfo,
  Candidate,
  VibeCollision,
  MusicalAnalysis,
  MusicalSegment,
  ExportVerification,
  CentreRule,
  EndReason,
  CenterKind,
} from './types';
export { laneOf, HOLD_FROM_MS, CENTRE, COLLISION_RULE, verifyVibeExportRoundTrip } from './chart';
export { isMonoSignal, classifyCenterKind, LOW_CONFIDENCE_PAN } from './engine';
export { analyzeEvents, classifyEventInstrument } from './analysis';

export function sourceInfo(x: VibeInput): SourceInfo {
  const mono = isMonoSignal(x.left, x.right ?? null);
  return {
    name: x.name,
    sampleRate: x.rate,
    originalSampleRate: x.rate,
    channels: mono ? 1 : 2,
    frames: x.left.length,
    durationMs: (x.left.length / x.rate) * 1000,
    decode: 'unspecified',
    decodeDelayMs: 0,
    offsetMs: 0,
    kind: 'mix',
    ...x.info,
  };
}

export interface FoundSounds {
  sources: SourceInfo[];
  events: SoundEvent[];
  candidates: Candidate[];
  guardStoppedBy: StopReason | null;
}

/** Stage 1–2: extract sound events once, then place onto any key count with `placeVibe`. */
export function findSounds(
  inputs: VibeInput[],
  endDropDb = 10,
  opts: { maxMs?: number } = {},
): FoundSounds {
  const sources = inputs.map(sourceInfo);
  const events: SoundEvent[] = [];
  const candidates: Candidate[] = [];
  let guardStoppedBy: StopReason | null = null;

  inputs.forEach((x, i) => {
    const r = runEngine(
      { info: sources[i], left: x.left, right: x.right ?? null },
      { endDropDb, maxMs: opts.maxMs },
    );
    events.push(...r.events);
    candidates.push(...r.candidates);
    if (r.guardStoppedBy && !guardStoppedBy) guardStoppedBy = r.guardStoppedBy;
  });

  events.sort((a, b) => a.startMs - b.startMs);
  return { sources, events, candidates, guardStoppedBy };
}

/** Stages 3–6: descriptive analysis, strict panning->lane mapping, collisions, and lossless export verification. */
export function placeVibe(
  found: FoundSounds,
  s: Partial<VibeSettings> & { keys: number },
): { trace: VibeTrace; map: Beatmap; osu: string } {
  const settings: VibeSettings = {
    holdFromMs: HOLD_FROM_MS,
    endDropDb: 10,
    centreRule: 'odd-middle-even-left',
    ...s,
  };
  const events = found.events.map((e) => ({
    ...e,
    stereo: { ...e.stereo },
    timbre: { ...e.timbre },
    instrument: { ...e.instrument },
    candidates: [...e.candidates],
    joinedBecause: [...e.joinedBecause],
  }));
  return buildTrace(found.sources, events, found.candidates, settings, found.guardStoppedBy);
}

/** Full end-to-end strict Vibe Mapping v2 pipeline. */
export function runVibe2(
  inputs: VibeInput[],
  s: Partial<VibeSettings> & { keys: number },
): { trace: VibeTrace; map: Beatmap; osu: string } {
  return placeVibe(findSounds(inputs, s.endDropDb, { maxMs: s.maxMs }), s);
}
