/**
 * Vibe Mapping v2 entry point: samples in, sound events and an `.osu` chart out, with the trace
 * that ties every note to its sound and every sound to its detections (types.ts). Independent of
 * the other engines: its own detector and follower (engine.ts), its own lane map and collision
 * rule (chart.ts); shared only the FFT and the chart format.
 */
import { runEngine } from './engine';
import { buildTrace, HOLD_FROM_MS } from './chart';
import type { SourceInfo, VibeSettings, VibeTrace, SoundEvent, Candidate } from './types';
import type { Beatmap } from '../core/beatmap';

export interface VibeInput { name: string; rate: number; left: Float32Array; right?: Float32Array | null; info?: Partial<SourceInfo> }
export type { VibeTrace, SoundEvent, VibeSettings } from './types';
export { laneOf, HOLD_FROM_MS, CENTRE } from './chart';

export function sourceInfo(x: VibeInput): SourceInfo {
  return {
    name: x.name, sampleRate: x.rate, channels: x.right ? 2 : 1, frames: x.left.length, durationMs: (x.left.length / x.rate) * 1000,
    decode: 'unspecified', decodeDelayMs: 0, kind: 'mix', ...x.info,
  };
}

/** the sounds of each input (found once, then placed for any key count with placeVibe) */
export function findSounds(inputs: VibeInput[], endDropDb = 10): { sources: SourceInfo[]; events: SoundEvent[]; candidates: Candidate[] } {
  const sources = inputs.map(sourceInfo), events: SoundEvent[] = [], candidates: Candidate[] = [];
  inputs.forEach((x, i) => {
    const r = runEngine({ info: sources[i], left: x.left, right: x.right ?? null }, { endDropDb });
    events.push(...r.events); candidates.push(...r.candidates);
  });
  events.sort((a, b) => a.startMs - b.startMs);
  return { sources, events, candidates };
}

export function placeVibe(found: ReturnType<typeof findSounds>, s: Partial<VibeSettings> & { keys: number }): { trace: VibeTrace; map: Beatmap } {
  const settings: VibeSettings = { holdFromMs: HOLD_FROM_MS, endDropDb: 10, centreRule: 'odd-middle-even-left', ...s };
  const events = found.events.map((e) => ({ ...e, stereo: { ...e.stereo }, candidates: [...e.candidates], joinedBecause: [...e.joinedBecause] }));
  return buildTrace(found.sources, events, found.candidates, settings);
}

export function runVibe2(inputs: VibeInput[], s: Partial<VibeSettings> & { keys: number }): { trace: VibeTrace; map: Beatmap } {
  return placeVibe(findSounds(inputs, s.endDropDb), s);
}
