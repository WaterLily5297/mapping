import { describe, expect, it } from 'vitest';
import { CENTRE, placeVibe, type SoundEvent, type VibeSettings } from '../src/vibe';
import { measureVibePlacement, type VibePlacementMetrics } from '../scripts/bench/lib/vibe-metrics';

function sound(id: string, startMs: number, pan = 0, endMs = startMs + 20): SoundEvent {
  return {
    id, source: 'metrics-fixture', startMs, endMs, endReason: 'release',
    pitchHz: 440, pitchClarity: 1, partialsHz: [440],
    timbre: {
      brightnessHz: 440, noisiness: 0, harmonicity: 1, attackMs: 1,
      decayDbPerS: -10, levelDb: 0, relativeDynamicsDb: 0,
    },
    instrument: { label: 'melody', role: 'melody', confidence: 1 },
    stereo: {
      left: (1 - pan) / 2, right: (1 + pan) / 2, pan, confidence: 1,
      method: pan === 0 ? 'mono' : 'components', centerKind: pan === 0 ? 'mono' : 'off-center',
    },
    candidates: [id], joinedBecause: [], lane: 0, status: 'written',
  };
}

function placed(events: SoundEvent[], settings: Partial<VibeSettings> = {}) {
  const result = placeVibe({ sources: [], events, candidates: [], guardStoppedBy: null }, { keys: 7, ...settings });
  const metrics = measureVibePlacement(result.trace.events);
  // These are independently maintained engine counts, not the benchmark's mixed ratio.
  expect(metrics.events).toBe(result.trace.summary.events);
  expect(metrics.written).toBe(result.map.notes.length);
  expect(metrics.holds).toBe(result.trace.summary.holds);
  expect(metrics.collisions).toBe(result.trace.collisions.length);
  expect(metrics.outOfRange).toBe(result.trace.summary.outOfRange);
  expect(metrics.centredEvents).toBe(result.trace.summary.centred);
  expect(result.trace.exportVerification.ok).toBe(true);
  expectPercentages(metrics);
  return metrics;
}

function expectPercentages(metrics: VibePlacementMetrics) {
  for (const key of ['exportPct', 'eventCentredPct', 'writtenCentredPct', 'centredBlockedPct'] as const) {
    expect(Number.isFinite(metrics[key]), key).toBe(true);
    expect(metrics[key], key).toBeGreaterThanOrEqual(0);
    expect(metrics[key], key).toBeLessThanOrEqual(100);
  }
}

describe('real-audio benchmark metric populations', () => {
  it('reports mono-centred shares without inflating them when most events collide', () => {
    const metrics = placed([
      sound('hold', 0, 0, 1000),
      ...Array.from({ length: 9 }, (_, i) => sound(`blocked-${i}`, 50 + i * 100)),
    ]);
    expect(metrics).toMatchObject({
      events: 10, written: 1, holds: 1, collisions: 9, outOfRange: 0,
      centredEvents: 10, centredWritten: 1, centredBlocked: 9,
      exportPct: 10, eventCentredPct: 100, writtenCentredPct: 100, centredBlockedPct: 90,
    });
  });

  it('uses all events only for all-event shares when a requested range excludes a subset', () => {
    const metrics = placed([
      sound('early-centred', 50),
      sound('centred-hold', 100, 0, 300),
      sound('centred-blocked', 150),
      sound('right-written', 400, 0.8),
      sound('late-left', 550, -0.8),
    ], { range: { lo: 100, hi: 500 } });
    expect(metrics).toMatchObject({
      events: 5, written: 2, holds: 1, collisions: 1, outOfRange: 2,
      centredEvents: 3, centredWritten: 1, centredBlocked: 1,
      exportPct: 40, eventCentredPct: 60, writtenCentredPct: 50,
    });
    expect(metrics.centredBlockedPct).toBeCloseTo(100 / 3);
  });

  it('returns finite zero percentages for no detected events', () => {
    expect(placed([])).toEqual({
      events: 0, written: 0, holds: 0, collisions: 0, outOfRange: 0,
      centredEvents: 0, centredWritten: 0, centredBlocked: 0,
      exportPct: 0, eventCentredPct: 0, writtenCentredPct: 0, centredBlockedPct: 0,
    });
  });

  it('does not treat out-of-range events as written when no notes can be exported', () => {
    const metrics = placed([sound('centre-a', 0), sound('centre-b', 10), sound('right', 20, 0.8)], {
      range: { lo: 100, hi: 200 },
    });
    expect(metrics).toMatchObject({
      events: 3, written: 0, collisions: 0, outOfRange: 3,
      centredEvents: 2, centredWritten: 0, centredBlocked: 0,
      exportPct: 0, writtenCentredPct: 0, centredBlockedPct: 0,
    });
    expect(metrics.eventCentredPct).toBeCloseTo(200 / 3);
  });

  it('keeps off-centre collisions out of the centred blocked population', () => {
    const metrics = placed([
      sound('centre', 0), sound('right-hold', 50, 0.8, 350),
      sound('right-blocked-a', 100, 0.8), sound('right-blocked-b', 200, 0.8),
    ]);
    expect(metrics).toMatchObject({
      events: 4, written: 2, collisions: 2, centredEvents: 1, centredWritten: 1, centredBlocked: 0,
      exportPct: 50, eventCentredPct: 25, writtenCentredPct: 50, centredBlockedPct: 0,
    });
  });

  it('returns zero centred percentages when a nonempty trace has only off-centre collisions', () => {
    const metrics = placed([sound('right-hold', 0, 0.8, 300), sound('right-blocked', 100, 0.8)]);
    expect(metrics).toMatchObject({
      events: 2, written: 1, collisions: 1, centredEvents: 0, centredWritten: 0, centredBlocked: 0,
      exportPct: 50, eventCentredPct: 0, writtenCentredPct: 0, centredBlockedPct: 0,
    });
  });

  it('uses the engine pan threshold, not the assigned middle lane, to identify centred events', () => {
    const pans = [0, CENTRE / 2, -CENTRE / 2, CENTRE, -CENTRE, 0.8];
    const metrics = placed(pans.map((pan, i) => sound(`event-${i}`, i * 200, pan)), { keys: 1 });
    expect(metrics).toMatchObject({
      events: 6, written: 6, centredEvents: 3, centredWritten: 3, centredBlocked: 0,
      eventCentredPct: 50, writtenCentredPct: 50, centredBlockedPct: 0,
    });
  });
});
