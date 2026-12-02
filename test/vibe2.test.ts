import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CENTRE,
  COLLISION_RULE,
  findSounds,
  laneOf,
  placeVibe,
  runVibe2,
  verifyVibeExportRoundTrip,
} from '../src/vibe';
import { evaluateMatchedVibe2, synthExtendedAtRate, synthStandardAtRate } from '../scripts/bench/vibe-suite';
import { overlapTestSong, SR } from '../scripts/bench/vibe-song';

describe('Vibe Mapping v2 — independent strict pipeline', () => {
  it('hard independence: src/vibe never imports ranked models, AI, or legacy vibe/attack detectors', () => {
    const files = ['types.ts', 'spectra.ts', 'engine.ts', 'analysis.ts', 'chart.ts', 'index.ts'];
    const forbidden = [
      'learnedlanes',
      'lane-model',
      'vibemapping',
      'attacks',
      'sounddriven',
      'musicchart',
      'musicmap',
      'src/ai',
      '../ai/',
    ];
    for (const f of files) {
      const text = readFileSync(join(__dirname, '..', 'src', 'vibe', f), 'utf8');
      const importLines = text
        .split('\n')
        .filter((line) => /^\s*(?:import|export)\b.*\bfrom\b|\brequire\s*\(/.test(line));
      for (const line of importLines) {
        for (const bad of forbidden) {
          expect(line, `src/vibe/${f} must not import ${bad}`).not.toContain(bad);
        }
      }
    }
  });

  it('sample-rate consistency across 22.05, 44.1, and 48 kHz (1-to-1 matched analysis vs export)', () => {
    for (const rate of [22050, 44100, 48000]) {
      const s = synthStandardAtRate(rate);
      const { eval: ev } = evaluateMatchedVibe2(`std-${rate}`, s.L, s.R, rate, s.truth, 7, 100);
      expect(ev.missedCount, `${rate}Hz missed`).toBe(0);
      expect(ev.extraCount, `${rate}Hz extra`).toBe(0);
      expect(ev.f1).toBe(1);
      expect(ev.onsetAbsMs.median).toBeLessThanOrEqual(2.5);
      expect(ev.onsetAbsMs.max).toBeLessThanOrEqual(5);
      expect(ev.endSignedMs.maxAbs).toBeLessThanOrEqual(12);
      expect(ev.endSignedMs.earlyCut).toBe(0);
      expect(ev.endSignedMs.overExtend).toBe(0);
      expect(ev.panAbsErr.max).toBeLessThanOrEqual(0.01);
      expect(ev.laneMismatchCount, `${rate}Hz lane errors`).toBe(0);
      expect(ev.collisionCount).toBe(1);
      // Export error strictly zero
      expect(ev.exportError.ok, `${rate}Hz export round-trip`).toBe(true);
      expect(ev.exportError.maxStartDiffMs).toBe(0);
      expect(ev.exportError.maxEndDiffMs).toBe(0);
      expect(ev.exportError.laneMismatches).toBe(0);
      expect(ev.exportError.shortenedHolds).toBe(0);
    }
  });

  it('extended 12-regime synthetic suite across 22.05, 44.1, and 48 kHz: close hits, soft attacks, percussive bursts, reverb, overlaps, re-articulation', () => {
    for (const rate of [22050, 44100, 48000]) {
      const s = synthExtendedAtRate(rate);
      const { eval: ev, trace } = evaluateMatchedVibe2(`ext-${rate}`, s.L, s.R, rate, s.truth, 7, 100);
      expect(ev.f1, `${rate}Hz extended F1`).toBe(1);
      expect(ev.endSignedMs.earlyCut).toBe(0);
      expect(ev.endSignedMs.overExtend).toBe(0);
      expect(ev.panAbsErr.max).toBeLessThanOrEqual(0.01);
      expect(ev.laneMismatchCount).toBe(0);
      expect(ev.exportError.ok).toBe(true);
      // Verify re-articulation ended with explicit 'restruck' reason
      expect(trace.summary.endReasons.restruck).toBeGreaterThanOrEqual(1);
      // Verify Stage-3 musical analysis produced descriptive segments with explicit uncertainty
      expect(trace.musicalAnalysis.segments.length).toBeGreaterThan(0);
      for (const seg of trace.musicalAnalysis.segments) {
        expect(seg.uncertainty).toBeGreaterThan(0);
        expect(seg.uncertainty).toBeLessThanOrEqual(1);
        expect(seg.energy).toBeGreaterThanOrEqual(0);
        expect(seg.energy).toBeLessThanOrEqual(1);
      }
    }
  });

  it('all 7 same-band overlap cases including same-pitch different-pan and re-articulation', () => {
    const ov = overlapTestSong();
    const { trace } = runVibe2([{ name: 'overlap', rate: SR, left: ov.L, right: ov.R }], { keys: 7, holdFromMs: 100 });
    expect(trace.events.length).toBe(14);
    for (const c of ov.cases) {
      for (const [label, tr] of [['first', c.a], ['second', c.b]] as const) {
        const m = trace.events.find((e) => Math.abs(e.startMs - tr.t) <= 8 && Math.abs(e.stereo.pan - tr.pan) < 0.12);
        expect(m, `${c.what} ${label}`).toBeDefined();
        const wantEnd = label === 'first' && c.maskedA ? c.b.t : tr.t + tr.len;
        expect(Math.abs(m!.endMs - wantEnd), `${c.what} ${label} end`).toBeLessThanOrEqual(12);
        expect(Math.abs(m!.stereo.pan - tr.pan), `${c.what} ${label} pan`).toBeLessThanOrEqual(0.05);
      }
    }
    expect(trace.summary.endReasons.restruck).toBe(1);
    expect(trace.exportVerification.ok).toBe(true);
  });

  it('strict sound direction lane map, fixed even/odd centre rules, mono vs true-center, and 1K..18K lossless export', () => {
    expect(laneOf(0, 7)).toBe(3);
    expect(laneOf(0, 4, 'odd-middle-even-left')).toBe(1);
    expect(laneOf(0, 4, 'odd-middle-even-right')).toBe(2);
    expect(laneOf(0, 18, 'odd-middle-even-left')).toBe(8);
    expect(laneOf(CENTRE * 1.5, 4)).toBe(2);
    expect(laneOf(-CENTRE * 1.5, 4)).toBe(1);
    expect(laneOf(-1, 18)).toBe(0);
    expect(laneOf(1, 18)).toBe(17);

    const std = synthStandardAtRate(22050);
    const found = findSounds([{ name: 'std', rate: 22050, left: std.L, right: std.R }], 10);
    for (let keys = 1; keys <= 18; keys++) {
      const { trace, map, osu } = placeVibe(found, { keys, holdFromMs: 100 });
      expect(trace.exportVerification.ok, `${keys}K round-trip`).toBe(true);
      expect(verifyVibeExportRoundTrip(trace.events, map, osu).ok).toBe(true);
      for (const c of trace.collisions) {
        expect(c.selectionRule).toBe(COLLISION_RULE);
      }
    }

    // Mono input maps every sound to centre lane with method === 'mono' & centerKind === 'mono'
    const mono = std.L.map((x, i) => (x + std.R[i]) / 2);
    const rMono = runVibe2([{ name: 'mono', rate: 22050, left: mono, right: null }], { keys: 6, holdFromMs: 100 });
    expect(rMono.trace.summary.mono).toBe(true);
    expect(rMono.trace.summary.trueCentred).toBe(0);
    expect(rMono.trace.events.every((e) => e.stereo.centerKind === 'mono' && e.lane === 2)).toBe(true);
  });

  it('determinism: identical input and settings produce byte-identical .osu and event IDs', () => {
    const std = synthStandardAtRate(22050);
    const a = runVibe2([{ name: 'det', rate: 22050, left: std.L, right: std.R }], { keys: 7, holdFromMs: 100 });
    const b = runVibe2([{ name: 'det', rate: 22050, left: std.L, right: std.R }], { keys: 7, holdFromMs: 100 });
    expect(a.osu).toBe(b.osu);
    expect(a.trace.events.map((e) => e.id)).toEqual(b.trace.events.map((e) => e.id));
  });
});
