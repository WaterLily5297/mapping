import { CENTRE, type SoundEvent } from '../../../src/vibe';

/** Schema 1 mixed all-event centred counts with a written-note denominator. */
export const VIBE_METRICS_SCHEMA_VERSION = 2;

/** Included in benchmark JSON so downstream readers do not have to infer populations. */
export const VIBE_METRIC_DEFINITIONS = {
  centred: `An event with abs(stereo.pan) < ${CENTRE}; includes mono events and is not a lane count.`,
  exportPct: '100 * written / events; events includes out-of-range events.',
  eventCentredPct: '100 * centredEvents / events; both populations include out-of-range events.',
  writtenCentredPct: '100 * centredWritten / written; both populations have status written.',
  centredBlockedPct: '100 * centredBlocked / centredEvents; the denominator includes out-of-range centred events.',
  emptyPopulationPct: 0,
  legacyCentredPct: 'Schema 1 centredPct mixed populations and must not be compared with schema 2 percentages.',
} as const;

export interface VibePlacementMetrics {
  events: number;
  written: number;
  holds: number;
  collisions: number;
  outOfRange: number;
  centredEvents: number;
  centredWritten: number;
  centredBlocked: number;
  exportPct: number;
  /** Centred share of all detected events, including events outside a requested range. */
  eventCentredPct: number;
  /** Centred share of written events only. */
  writtenCentredPct: number;
  /** Blocked share of all centred events, including events outside a requested range. */
  centredBlockedPct: number;
}

/** Counts come from the same event population as each percentage's denominator. */
export function measureVibePlacement(events: readonly SoundEvent[]): VibePlacementMetrics {
  let written = 0;
  let holds = 0;
  let collisions = 0;
  let outOfRange = 0;
  let centredEvents = 0;
  let centredWritten = 0;
  let centredBlocked = 0;
  for (const event of events) {
    const centred = Math.abs(event.stereo.pan) < CENTRE;
    if (centred) centredEvents++;
    if (event.status === 'written') {
      written++;
      if (event.note?.endMs !== undefined) holds++;
      if (centred) centredWritten++;
    } else if (event.status === 'blocked') {
      collisions++;
      if (centred) centredBlocked++;
    } else if (event.status === 'out-of-range') {
      outOfRange++;
    }
  }

  // Every numerator above is a subset of its denominator; no clipping can hide a bad count.
  const pct = (count: number, population: number) => population ? (100 * count) / population : 0;
  return {
    events: events.length, written, holds, collisions, outOfRange,
    centredEvents, centredWritten, centredBlocked,
    exportPct: pct(written, events.length),
    eventCentredPct: pct(centredEvents, events.length),
    writtenCentredPct: pct(centredWritten, written),
    centredBlockedPct: pct(centredBlocked, centredEvents),
  };
}
