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
import { synthArtifactsAtRate } from '../scripts/bench/vibe-artifacts';
import { isBeatNull, measureBeatNull } from '../src/vibe/engine';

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
  it('beat-null envelope measure: slow symmetric interference dip vs fresh strike after decay', () => {
    const env = (fn: (t: number) => number): [number, number][] => Array.from({ length: 160 }, (_, k) => [k * 5, fn(k * 5)]);
    // Two equal-ish partials 2.5 Hz apart: E = A^2 + B^2 + 2AB cos(2 pi df t)
    const beat = env((t) => 0.26 ** 2 + 0.17 ** 2 + 2 * 0.26 * 0.17 * Math.cos(2 * Math.PI * 2.5 * (t / 1000)));
    const mb = measureBeatNull(beat, 500, 700)!;
    expect(mb).not.toBeNull();
    expect(Math.abs(mb.nullMs - 600)).toBeLessThanOrEqual(5);
    expect(isBeatNull(mb)).toBe(true);
    // Exponential decay, then a new strike rising within one analysis window (~20 ms 10-90 %)
    const strike = env((t) => (t < 400 ? Math.exp(-t / 300) : 1 / (1 + Math.exp(-(t - 410) / 4))) + 1e-4);
    const ms = measureBeatNull(strike, 300, 500)!;
    expect(ms).not.toBeNull();
    expect(isBeatNull(ms)).toBe(false);
    // Staccato repeat: 20 ms release, short gap, 2 ms attack — both edges window-limited
    const stacc = env((t) => (t < 380 ? 1 : t < 420 ? 1e-3 + Math.max(0, 1 - (t - 380) / 25) : 1 - Math.exp(-(t - 420) / 6)));
    const mst = measureBeatNull(stacc, 300, 500);
    expect(mst === null || !isBeatNull(mst)).toBe(true);
  });

  it('acoustic-artifact regimes: beating sub-bass / inharmonic strike partials / modal tails stay one sound, true re-strikes stay two', () => {
    for (const rate of [22050, 44100, 48000]) {
      const s = synthArtifactsAtRate(rate);
      const { eval: ev, trace } = evaluateMatchedVibe2(`artifacts-${rate}`, s.L, s.R, rate, s.truth, 7, 100);
      const inRegime = (regime: string) => {
        const ts = s.truth.filter((t) => t.regime === regime);
        const t0 = Math.min(...ts.map((t) => t.t)) - 20;
        const t1 = Math.max(...ts.map((t) => t.t + t.len));
        return trace.events.filter((e) => e.startMs >= t0 && e.startMs < t1);
      };
      // 47.58 Hz sub-bass beating at 2.5 Hz and 6 Hz: exactly one sound each, held through every null
      const sub = inRegime('subbass-beat');
      expect(sub.length, `${rate}Hz sub-bass beat events`).toBe(2);
      expect(sub.filter((e) => e.endReason === 'restruck').length).toBe(0);
      for (const t of s.truth.filter((x) => x.regime === 'subbass-beat')) {
        const m = sub.find((e) => Math.abs(e.startMs - t.t) <= 14)!;
        expect(m, `${rate}Hz ${t.id}`).toBeDefined();
        expect(m.endMs - (t.t + t.len), `${rate}Hz ${t.id} end`).toBeGreaterThan(-150);
      }
      // A genuine sub-bass re-strike after decay is still two sounds, the first ended as 'restruck'
      const re = inRegime('subbass-restrike');
      expect(re.length, `${rate}Hz sub-bass restrike events`).toBe(2);
      expect(re[0].endReason).toBe('restruck');
      // Inharmonic hammer partials of one strike: one sound
      expect(inRegime('inharmonic-attack').length, `${rate}Hz inharmonic attack`).toBe(1);
      // Modal reverb tail: one sound
      expect(inRegime('modal-tail').length, `${rate}Hz modal tail`).toBe(1);
      // Detuned mid-range unison: far fewer splits than the 12-15 before beat-null bridging
      expect(inRegime('unison-beat').length, `${rate}Hz unison beat`).toBeLessThanOrEqual(4);
      expect(ev.laneMismatchCount).toBe(0);
      expect(ev.panAbsErr.max).toBeLessThanOrEqual(0.005);
      expect(ev.exportError.ok).toBe(true);
    }
  });
});
