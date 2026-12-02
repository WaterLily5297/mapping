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
import { synthStemsAtRate } from '../scripts/bench/vibe-stems';
import { measureStemPlacement, stemInputs } from '../src/vibe/stems';
import { fftComplex, fftPlan } from '../src/vibe/fft';
import { analyzer } from '../src/vibe/spectra';
import { fineEnvelope, fineWindowMs, preciseFrequency, PRECISE_WIN_MS, strongestStep } from '../src/vibe/envelope';
import { isBeatNull, measureBeatNull, runEngine } from '../src/vibe/engine';
import { PipelineError, type FrameFeedFactory } from '../src/vibe/pipeline';
import { execFileSync } from 'node:child_process';

describe('Vibe Mapping v2 — independent strict pipeline', () => {
  it('hard independence: src/vibe never imports ranked models, AI, or legacy vibe/attack detectors', () => {
    const files = ['types.ts', 'spectra.ts', 'engine.ts', 'analysis.ts', 'chart.ts', 'index.ts', 'fft.ts', 'frames.ts', 'envelope.ts', 'stems.ts', 'detect.ts', 'pipeline.ts', 'pipeline-node.ts', 'pipeline-worker.ts'];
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
      // Detuned mid-range unison (fundamentals AND 2nd harmonics beating): exactly one sound
      expect(inRegime('unison-beat').length, `${rate}Hz unison beat`).toBe(1);
      // Re-struck while the detuned unison was swelling back out of a null: two sounds, the
      // second found by the fine-envelope step test
      const ur = inRegime('unison-restrike');
      expect(ur.length, `${rate}Hz unison restrike events`).toBe(2);
      expect(ur[0].endReason).toBe('restruck');
      expect(Math.abs(ur[1].startMs - 17600), `${rate}Hz unison restrike onset`).toBeLessThanOrEqual(8);
      expect(ev.f1, `${rate}Hz artifacts F1`).toBe(1);
      expect(ev.laneMismatchCount).toBe(0);
      expect(ev.panAbsErr.max).toBeLessThanOrEqual(0.005);
      expect(ev.exportError.ok).toBe(true);
    }
  });

  it('multi-stem input: mono stems take their position MEASURED in the stereo mix; without a mix they stay centred', () => {
    for (const rate of [22050, 44100, 48000]) {
      const s = synthStemsAtRate(rate);
      const stems = s.stems.map((x) => ({ name: x.name, samples: x.samples }));
      const placed = measureStemPlacement(stems, s.mixL, s.mixR);
      placed.forEach((p, i) => {
        expect(Math.abs(p.pan - s.stems[i].pan), `${rate}Hz ${p.name} placement`).toBeLessThanOrEqual(0.005);
        expect(p.method).toBe('stem-mix');
      });
      expect(placed[0].confidence).toBeGreaterThan(0.99);
      const { eval: ev, trace } = evaluateMatchedVibe2(`stems-${rate}`, s.mixL, s.mixR, rate, s.truth, 7, 100, {
        inputs: stemInputs(stems, rate, { placements: placed }),
      });
      expect(ev.f1, `${rate}Hz stems F1`).toBe(1);
      expect(ev.laneMismatchCount).toBe(0);
      expect(ev.panAbsErr.max).toBeLessThanOrEqual(0.005);
      expect(ev.exportError.ok).toBe(true);
      expect(trace.events.every((e) => e.stereo.method === 'stem-mix')).toBe(true);
      expect(trace.summary.mono).toBe(false);
      // Without the mix there is no position to measure: every sound is centred, nothing is invented
      const bare = runVibe2(stemInputs(stems, rate), { keys: 7 });
      expect(bare.trace.events.every((e) => e.stereo.pan === 0 && e.stereo.method === 'mono')).toBe(true);
    }
  });

  it('packed stereo FFT matches a direct DFT and the frame cache is exact', () => {
    for (const n of [64, 1024, 2048]) {
      const re = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.37) + 0.3 * Math.cos(i * 1.91));
      const im = Float64Array.from({ length: n }, (_, i) => 0.5 * Math.cos(i * 0.11) - 0.2 * Math.sin(i * 2.3));
      const r2 = re.slice(), i2 = im.slice();
      fftComplex(fftPlan(n), r2, i2);
      let err = 0, mag = 0;
      for (let k = 0; k < n; k += Math.max(1, n >> 5)) {
        let sr = 0, si = 0;
        for (let j = 0; j < n; j++) {
          const a = (-2 * Math.PI * k * j) / n;
          sr += re[j] * Math.cos(a) - im[j] * Math.sin(a);
          si += re[j] * Math.sin(a) + im[j] * Math.cos(a);
        }
        err = Math.max(err, Math.hypot(sr - r2[k], si - i2[k]));
        mag = Math.max(mag, Math.hypot(sr, si));
      }
      expect(err / mag, `FFT ${n}`).toBeLessThan(1e-11);
    }
    // powerStereo == two independent power() calls
    const rate = 44100;
    const an = analyzer(rate);
    const L = Float32Array.from({ length: 6000 }, (_, i) => Math.sin(i * 0.05) + 0.1 * Math.sin(i * 0.9));
    const R = Float32Array.from({ length: 6000 }, (_, i) => 0.4 * Math.sin(i * 0.21));
    const pl = new Float32Array(an.bins), pr = new Float32Array(an.bins);
    an.powerStereo(L, R, 1000, pl, pr);
    const ql = an.power(L, 1000).slice(), qr = an.power(R, 1000).slice();
    const peak = Math.max(...ql, ...qr);
    for (let k = 0; k < an.bins; k++) {
      expect(Math.abs(pl[k] - ql[k])).toBeLessThanOrEqual(1e-9 * peak);
      expect(Math.abs(pr[k] - qr[k])).toBeLessThanOrEqual(1e-9 * peak);
    }
  });

  it('pitch-adaptive fine envelope: a strike on a beating unison is a step, the beat itself is not', () => {
    const rate = 22050;
    const s = synthArtifactsAtRate(rate);
    const th = ((-0.2 + 1) * Math.PI) / 4;
    const W = fineWindowMs(330);
    expect(W).toBeCloseTo(9.09, 1);
    expect(fineWindowMs(47.58)).toBeGreaterThan(60);
    const env = fineEnvelope(s.L, s.R, rate, [330, 660], Math.cos(th) ** 2, Math.sin(th) ** 2, W, 17250, 17950, 1);
    const strike = strongestStep(env, 17560, 17640)!;
    expect(strike.jump).toBeGreaterThan(0.2);
    expect(strike.sharpness).toBeGreaterThan(4.5);
    for (const [a, b] of [[17400, 17520], [17800, 17900]]) {
      const st = strongestStep(env, a, b);
      expect(st === null || st.jump < 0.2 || st.sharpness < 4.5).toBe(true);
    }
    // phase-vocoder frequency: a fifth (450 : 650) is not mistaken for harmonics 2 : 3 of 216.7 Hz
    const x = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * 450 * i) / rate) + Math.sin((2 * Math.PI * 650 * i) / rate));
    expect(preciseFrequency(x, rate, 441, 100, PRECISE_WIN_MS)).toBeCloseTo(450, 0);
    expect(preciseFrequency(x, rate, 660, 100, PRECISE_WIN_MS)).toBeCloseTo(650, 0);
  });

  it('staggered harmonic fundamental merged into a brief upper partial keeps full sustain tracked', () => {
    const rate = 22050;
    const len = rate * 3;
    const L = new Float32Array(len);
    const R = new Float32Array(len);
    // Brief 4th harmonic (200 Hz, 55 ms) arrives 8 ms before a sustained 50 Hz fundamental (1000 ms) at center pan
    const sHi = Math.round(0.5 * rate);
    const nHi = Math.round(0.055 * rate);
    for (let i = 0; i < nHi; i++) {
      const env = Math.min(1, i / (0.002 * rate), (nHi - i) / (0.01 * rate));
      const v = 0.35 * env * Math.sin((2 * Math.PI * 200 * i) / rate);
      L[sHi + i] += v;
      R[sHi + i] += v;
    }
    const sLo = Math.round(0.508 * rate);
    const nLo = Math.round(1.0 * rate);
    for (let i = 0; i < nLo; i++) {
      const env = Math.min(1, i / (0.004 * rate), (nLo - i) / (0.02 * rate));
      const v = 0.45 * env * Math.sin((2 * Math.PI * 50 * i) / rate);
      L[sLo + i] += v;
      R[sLo + i] += v;
    }
    const res = runVibe2([{ name: 'staggered-f0', rate, left: L, right: R }], { keys: 7, holdFromMs: 100 });
    expect(res.trace.events.length).toBe(1);
    const ev = res.trace.events[0];
    expect(ev.pitchHz).toBeLessThan(80);
    // Must sustain ~1000 ms instead of cutting off after the 55 ms upper partial
    expect(ev.endMs - ev.startMs).toBeGreaterThan(950);
    expect(res.trace.exportVerification.ok).toBe(true);
  });
  it('parallel frame pipeline: worker threads give byte-identical events and candidates', () => {
    // Worker threads cannot load TypeScript inside the test runner, so the check runs in tsx.
    const root = join(__dirname, '..');
    // tsx's own entry run by this Node (the .bin shim is a .cmd file on Windows)
    const out = execFileSync(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/bench/vibe-parallel.ts', '--quick'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    const summary = lines[lines.length - 1];
    expect(summary.workersStarted).toBe(true);
    expect(summary.allIdentical).toBe(true);
    for (const row of lines.slice(0, -1)) {
      expect(row.identical, row.song).toBe(true);
      expect(row.parallelInputs, row.song).toBe('1/1');
    }
  }, 150_000);

  it('parallel frame pipeline: a failing feed falls back to the single-thread path with the same result', () => {
    const o = overlapTestSong();
    const src = { info: findSounds([{ name: 'o', rate: SR, left: o.L, right: o.R }]).sources[0], left: o.L, right: o.R };
    const plain = runEngine(src, {});
    let closed = 0;
    const broken: FrameFeedFactory = () => ({
      frame: () => { throw new PipelineError('test: worker failed'); },
      slot: () => { throw new Error('unreachable'); },
      peaks: () => [],
      fineEnvelope,
      spectra: () => [],
      close: () => { closed++; },
    });
    const viaFallback = runEngine(src, { frameFeed: broken });
    expect(closed).toBeGreaterThan(0);
    expect(JSON.stringify(viaFallback.events)).toBe(JSON.stringify(plain.events));
    expect(JSON.stringify(viaFallback.candidates)).toBe(JSON.stringify(plain.candidates));
  });

  it('browser safety: the engine and its public entry never import Node-only modules', () => {
    for (const f of ['index.ts', 'engine.ts', 'pipeline.ts', 'detect.ts', 'frames.ts', 'spectra.ts', 'envelope.ts', 'fft.ts', 'stems.ts', 'chart.ts', 'analysis.ts', 'types.ts']) {
      const text = readFileSync(join(__dirname, '..', 'src', 'vibe', f), 'utf8');
      const imports = text.split('\n').filter((line) => /^\s*(?:import|export)\b.*\bfrom\b/.test(line));
      for (const line of imports) {
        expect(line, `src/vibe/${f}`).not.toMatch(/['"]node:|pipeline-node|pipeline-worker/);
      }
    }
  });
});

