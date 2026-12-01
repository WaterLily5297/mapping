/**
 * From sound events to an `.osu` chart, changing nothing about the sounds.
 *
 * - Lane: the keyboard splits the stereo range −1 … 1 into equal parts. Fixed centre rule: a
 *   sound within ±CENTRE of the middle is centred; an odd key count puts it in the middle lane, an
 *   even one (no middle lane) in the lane just left of the centre. Mono audio centres every sound.
 * - Note: the start rounded to the millisecond; a sound lasting at least `holdFromMs` is a hold to
 *   its end, also rounded. Shorter sounds are taps (their measured length stays in the trace).
 * - Collisions: sounds are taken in a fixed order (start, lane, position, id). A sound whose lane is
 *   still held, or already has a note at that millisecond, cannot be written in a valid `.osu`: it
 *   is kept in the trace as 'blocked' with the event that held the lane. Nothing is moved,
 *   shortened or dropped silently.
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import type { EndReason, SoundEvent, SourceInfo, VibeSettings, VibeTrace, Candidate } from './types';

export const CENTRE = 0.05;
/**
 * Below this a hold's head and tail draw almost on top of each other at common scroll speeds and it
 * plays as a tap: a limit of the output, not of the sound (the measured length stays in the trace).
 */
export const HOLD_FROM_MS = 80;

export function laneOf(pan: number, keys: number): number {
  if (keys <= 1) return 0;
  if (Math.abs(pan) < CENTRE) return keys % 2 ? (keys - 1) / 2 : keys / 2 - 1;
  return Math.max(0, Math.min(keys - 1, Math.floor(((pan + 1) / 2) * keys)));
}

export function placeEvents(events: SoundEvent[], s: VibeSettings): { notes: Note[]; perLane: number[] } {
  const order = [...events].sort((a, b) => a.startMs - b.startMs || laneOf(a.stereo.pan, s.keys) - laneOf(b.stereo.pan, s.keys) || a.stereo.pan - b.stereo.pan || (a.id < b.id ? -1 : 1));
  const last: (SoundEvent | null)[] = Array(s.keys).fill(null), notes: Note[] = [], perLane = Array(s.keys).fill(0);
  for (const ev of order) {
    ev.lane = laneOf(ev.stereo.pan, s.keys);
    delete ev.note; delete ev.blockedBy;
    if (s.range && (ev.startMs < s.range.lo || ev.startMs > s.range.hi)) { ev.status = 'out-of-range'; continue; }
    const time = Math.round(ev.startMs), end = Math.round(ev.endMs);
    const hold = ev.endMs - ev.startMs >= s.holdFromMs && end > time;
    const prev = last[ev.lane];
    if (prev?.note && time <= (prev.note.endMs ?? prev.note.timeMs)) { ev.status = 'blocked'; ev.blockedBy = prev.id; continue; }
    ev.status = 'written';
    ev.note = hold ? { timeMs: time, endMs: end, lane: ev.lane } : { timeMs: time, lane: ev.lane };
    notes.push((hold ? { time, column: ev.lane, endTime: end } : { time, column: ev.lane }) as Note);
    last[ev.lane] = ev;
    perLane[ev.lane]++;
  }
  return { notes: sortNotes(notes), perLane };
}

export function buildTrace(sources: SourceInfo[], events: SoundEvent[], candidates: Candidate[], s: VibeSettings): { trace: VibeTrace; map: Beatmap } {
  const { notes, perLane } = placeEvents(events, s);
  const map = createBeatmap({ keys: s.keys, bpm: 120, offset: 0 });
  map.notes = notes;
  const endReasons = { decay: 0, restruck: 0, 'taken-over': 0, 'audio-end': 0 } as Record<EndReason, number>;
  for (const e of events) endReasons[e.endReason]++;
  return {
    map,
    trace: {
      engine: 'vibe2', version: 1, sources, settings: s, candidates, events,
      summary: {
        events: events.length, written: events.filter((e) => e.status === 'written').length, holds: notes.filter((n) => n.endTime !== undefined).length,
        blocked: events.filter((e) => e.status === 'blocked').length, centred: events.filter((e) => Math.abs(e.stereo.pan) < CENTRE).length,
        mono: sources.every((x) => x.channels < 2), perLane, endReasons,
      },
    },
  };
}
