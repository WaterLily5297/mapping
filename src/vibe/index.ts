/**
 * Vibe Mapping v2 entry point:
 * Stage 1 (SourceInfo) -> Stage 2 (runEngine) -> Stage 3 (analyzeEvents) ->
 * Stage 4 (laneOf) -> Stage 5 (placeEvents + collisions) -> Stage 6 (writeOsu + verifyVibeExportRoundTrip).
 *
 * Completely independent of legacy automap/vibemapping.ts, attacks.ts, learnedlanes.ts, and AI models.
 */
import type { Beatmap } from '../core/beatmap';
import type { StopReason } from '../core/guard';
import { runEngine, isMonoSignal, classifyCenterKind } from './engine';
import type { FrameFeedFactory } from './pipeline';
import type { StemPlacement } from './stems';
import { buildTrace, HOLD_FROM_MS, verifyVibeExportRoundTrip } from './chart';
import type { Candidate, SoundEvent, SourceInfo, VibeSettings, VibeTrace } from './types';

export interface VibeInput {
  name: string;
  rate: number;
  left: Float32Array;
  right?: Float32Array | null;
  info?: Partial<SourceInfo>;
  /**
   * Mono stem only: its measured (stems.ts `measureStemPlacement`) or declared position in the
   * stereo mix. Every sound of the stem takes this position; stereo inputs ignore it.
   */
  placement?: StemPlacement;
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
export type { FrameFeedFactory, FrameFeed, PipelineParams } from './pipeline';
export { measureStemPlacement, stemInputs, panFromGains, type StemPlacement } from './stems';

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
  opts: { maxMs?: number; frameFeed?: FrameFeedFactory } = {},
): FoundSounds {
  const sources = inputs.map(sourceInfo);
  const events: SoundEvent[] = [];
  const candidates: Candidate[] = [];
  let guardStoppedBy: StopReason | null = null;

  inputs.forEach((x, i) => {
    const r = runEngine(
      { info: sources[i], left: x.left, right: x.right ?? null },
      { endDropDb, maxMs: opts.maxMs, frameFeed: opts.frameFeed },
    );
    const pl = x.placement;
    if (pl && sources[i].channels < 2) {
      const th = ((pl.pan + 1) * Math.PI) / 4;
      for (const ev of r.events) {
        ev.stereo = {
          left: +(Math.cos(th) ** 2).toFixed(3),
          right: +(Math.sin(th) ** 2).toFixed(3),
          pan: pl.pan,
          confidence: pl.confidence,
          method: pl.method,
          centerKind: classifyCenterKind(pl.pan, pl.confidence, false),
        };
      }
    }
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
  opts: { frameFeed?: FrameFeedFactory } = {},
): { trace: VibeTrace; map: Beatmap; osu: string } {
  return placeVibe(findSounds(inputs, s.endDropDb, { maxMs: s.maxMs, frameFeed: opts.frameFeed }), s);
}
