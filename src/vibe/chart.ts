/**
 * Stages 4–6 of Vibe Mapping v2:
 * - Stage 4: Strict per-event stereo panning -> absolute lane 0 .. (K-1) with fixed centre rule.
 *   Never overridden by pitch, hand ergonomics, or instrument role.
 * - Stage 5: Deterministic chart-format collision handling (`earliest-start-then-lane-then-pan-then-id`).
 *   Collided events are explicitly logged in `VibeCollision[]`; nothing is moved or shortened.
 * - Stage 6: Lossless `.osu` export & round-trip verification (separating analysis error from export error).
 * - Post-hoc star rating readout only (never targets or alters notes).
 */
import { type Beatmap, type Note, createBeatmap, parseOsu, sortNotes, writeOsu } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import type { StopReason } from '../core/guard';
import { analyzeEvents } from './analysis';
import { CENTRE_PAN_THRESHOLD } from './engine';
import type {
  Candidate,
  CentreRule,
  EndReason,
  ExportVerification,
  SoundEvent,
  SourceInfo,
  VibeCollision,
  VibeSettings,
  VibeTrace,
} from './types';

export const CENTRE = CENTRE_PAN_THRESHOLD;
/** Default minimum acoustic sustain duration (ms) exported as an LN. */
export const HOLD_FROM_MS = 100;
export const COLLISION_RULE = 'earliest-start-then-lane-then-pan-then-id';

/**
 * Fixed strict sound-direction lane map:
 * - Splits [-1, +1] evenly into K columns 0 .. (K-1).
 * - Centered sounds (|pan| < CENTRE) map to the middle lane for odd K, or fixed left/right-of-center
 *   lane for even K according to `centreRule` (default: 'odd-middle-even-left').
 * - Mono audio produces pan === 0, so every sound maps consistently to the centre lane.
 */
export function laneOf(pan: number, keys: number, centreRule: CentreRule = 'odd-middle-even-left'): number {
  const K = Math.max(1, Math.round(keys));
  if (K <= 1) return 0;
  if (Math.abs(pan) < CENTRE) {
    if (K % 2 === 1) return (K - 1) / 2;
    return centreRule === 'odd-middle-even-right' ? K / 2 : K / 2 - 1;
  }
  return Math.max(0, Math.min(K - 1, Math.floor(((pan + 1) / 2) * K)));
}

export function placeEvents(
  events: SoundEvent[],
  s: VibeSettings,
): { notes: Note[]; perLane: number[]; collisions: VibeCollision[] } {
  const K = Math.max(1, Math.round(s.keys));
  const order = [...events].sort(
    (a, b) =>
      a.startMs - b.startMs ||
      laneOf(a.stereo.pan, K, s.centreRule) - laneOf(b.stereo.pan, K, s.centreRule) ||
      a.stereo.pan - b.stereo.pan ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const last: (SoundEvent | null)[] = Array(K).fill(null);
  const notes: Note[] = [];
  const perLane: number[] = Array(K).fill(0);
  const collisions: VibeCollision[] = [];

  for (const ev of order) {
    ev.lane = laneOf(ev.stereo.pan, K, s.centreRule);
    delete ev.note;
    delete ev.blockedBy;
    delete ev.selectionRule;

    if (s.range && (ev.startMs < s.range.lo - 0.5 || ev.startMs > s.range.hi + 0.5)) {
      ev.status = 'out-of-range';
      continue;
    }

    const time = Math.round(ev.startMs);
    const end = Math.round(ev.endMs);
    const hold = ev.endMs - ev.startMs >= s.holdFromMs && end > time;
    const prev = last[ev.lane];

    if (prev?.note && time <= (prev.note.endMs ?? prev.note.timeMs)) {
      ev.status = 'blocked';
      ev.blockedBy = prev.id;
      ev.selectionRule = COLLISION_RULE;
      collisions.push({
        eventId: ev.id,
        blockedByEventId: prev.id,
        timeMs: ev.startMs,
        endMs: ev.endMs,
        lane: ev.lane,
        pan: ev.stereo.pan,
        blockingStartMs: prev.note.timeMs,
        blockingEndMs: prev.note.endMs,
        selectionRule: COLLISION_RULE,
      });
      continue;
    }

    ev.status = 'written';
    ev.note = hold ? { timeMs: time, endMs: end, lane: ev.lane } : { timeMs: time, lane: ev.lane };
    notes.push((hold ? { time, column: ev.lane, endTime: end } : { time, column: ev.lane }) as Note);
    last[ev.lane] = ev;
    perLane[ev.lane]++;
  }

  return { notes: sortNotes(notes), perLane, collisions };
}

/**
 * Stage 6: Verify lossless `.osu` serialization & round-trip parsing against detected written events.
 * Strictly separates export/formatting errors from acoustic analysis errors.
 */
export function verifyVibeExportRoundTrip(
  events: readonly SoundEvent[],
  map: Beatmap,
  osuText = writeOsu(map),
): ExportVerification {
  const written = events.filter((e) => e.status === 'written' && e.note);
  const parsed = parseOsu(osuText);
  const rt = sortNotes(parsed.notes);
  const expected = sortNotes(
    written.map((e) =>
      e.note!.endMs !== undefined
        ? ({ time: e.note!.timeMs, column: e.note!.lane, endTime: e.note!.endMs } as Note)
        : ({ time: e.note!.timeMs, column: e.note!.lane } as Note),
    ),
  );

  const errors: string[] = [];
  let maxStartDiffMs = 0;
  let maxEndDiffMs = 0;
  let laneMismatches = 0;
  let shortenedHolds = 0;

  const missingNotes = Math.max(0, expected.length - rt.length);
  const extraNotes = Math.max(0, rt.length - expected.length);
  if (expected.length !== rt.length) {
    errors.push(`note count mismatch: expected ${expected.length}, round-trip ${rt.length}`);
  }

  const len = Math.min(expected.length, rt.length);
  for (let i = 0; i < len; i++) {
    const a = expected[i];
    const b = rt[i];
    const dt = Math.abs(b.time - a.time);
    if (dt > maxStartDiffMs) maxStartDiffMs = dt;
    if (dt > 0) errors.push(`note ${i} start shifted: ${a.time} -> ${b.time}`);
    if (b.column !== a.column) {
      laneMismatches++;
      errors.push(`note ${i} lane changed: ${a.column} -> ${b.column}`);
    }
    if (a.endTime !== undefined || b.endTime !== undefined) {
      if (a.endTime === undefined || b.endTime === undefined) {
        shortenedHolds++;
        errors.push(`note ${i} hold type mismatch: ${a.endTime} -> ${b.endTime}`);
      } else {
        const de = Math.abs(b.endTime - a.endTime);
        if (de > maxEndDiffMs) maxEndDiffMs = de;
        if (b.endTime < a.endTime) shortenedHolds++;
        if (de > 0) errors.push(`note ${i} hold end shifted: ${a.endTime} -> ${b.endTime}`);
      }
    }
  }

  // Also check sub-ms rounding bound against source SoundEvent
  for (const e of written) {
    const dt = Math.abs(e.note!.timeMs - e.startMs);
    if (dt > 0.501) errors.push(`event ${e.id} rounded start error ${dt.toFixed(3)} ms > 0.5 ms`);
    if (e.note!.endMs !== undefined) {
      const de = Math.abs(e.note!.endMs - e.endMs);
      if (de > 0.501) errors.push(`event ${e.id} rounded end error ${de.toFixed(3)} ms > 0.5 ms`);
    }
  }

  return {
    ok: errors.length === 0,
    expectedNotes: expected.length,
    exportedNotes: map.notes.length,
    roundTripNotes: rt.length,
    maxStartDiffMs,
    maxEndDiffMs,
    laneMismatches,
    shortenedHolds,
    missingNotes,
    extraNotes,
    errors: errors.slice(0, 20),
  };
}

export function buildTrace(
  sources: SourceInfo[],
  events: SoundEvent[],
  candidates: Candidate[],
  s: VibeSettings,
  guardStoppedBy: StopReason | null = null,
): { trace: VibeTrace; map: Beatmap; osu: string } {
  const durationMs = sources.reduce((m, src) => Math.max(m, src.durationMs), 0);
  const musicalAnalysis = analyzeEvents(events, durationMs);
  const { notes, perLane, collisions } = placeEvents(events, s);

  const map = createBeatmap({ keys: s.keys, ...s.metadata, bpm: 120, offset: 0 });
  if (s.timing?.length) {
    map.timingPoints = s.timing.map((l) => ({
      time: Math.round(l.time),
      beatLength: l.beatLength,
      meter: l.meter ?? 4,
      sampleSet: 0,
      sampleIndex: 0,
      volume: 70,
      uninherited: true,
      effects: 0,
    }));
  }
  map.notes = notes;
  const osu = writeOsu(map);
  const exportVerification = verifyVibeExportRoundTrip(events, map, osu);
  const stars = notes.length ? +starRating(map).stars.toFixed(2) : 0;

  const endReasons: Record<EndReason, number> = {
    decay: 0,
    release: 0,
    'reverb-tail': 0,
    restruck: 0,
    'taken-over': 0,
    'audio-end': 0,
  };
  for (const e of events) endReasons[e.endReason]++;

  return {
    map,
    osu,
    trace: {
      engine: 'vibe2',
      version: 2,
      sources,
      settings: s,
      candidates,
      events,
      collisions,
      musicalAnalysis,
      stars,
      exportVerification,
      guardStoppedBy,
      summary: {
        events: events.length,
        written: events.filter((e) => e.status === 'written').length,
        holds: notes.filter((n) => n.endTime !== undefined).length,
        blocked: collisions.length,
        outOfRange: events.filter((e) => e.status === 'out-of-range').length,
        centred: events.filter((e) => Math.abs(e.stereo.pan) < CENTRE).length,
        trueCentred: events.filter((e) => e.stereo.centerKind === 'true-center').length,
        lowConfidencePan: events.filter((e) => e.stereo.centerKind === 'low-confidence').length,
        mono: events.length ? events.every((e) => e.stereo.method === 'mono') : sources.every((x) => x.channels < 2),
        perLane,
        endReasons,
      },
    },
  };
}
