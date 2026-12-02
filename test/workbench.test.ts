import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeSpectrogram, panColor, rowOfHz } from '../src/ui/spectrogram';
import { bandPass, concatClips, eventBand, eventClipRange, renderClip } from '../src/ui/audition';
import { forkPlayableDraft, playabilityIssues, type BlockedSound } from '../src/analysis/playabledraft';
import { parseOsu, type Note } from '../src/core/beatmap';
import { findSounds, placeVibe } from '../src/vibe';
import { vibeTestSong, SR } from '../scripts/bench/vibe-song';

const tone = (rate: number, ms: number, hz: number, gl: number, gr: number) => {
  const n = Math.round((rate * ms) / 1000), L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin((2 * Math.PI * hz * i) / rate); L[i] = v * gl; R[i] = v * gr; }
  return { L, R };
};
const rms = (x: Float32Array, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };
const note = (time: number, column: number, endTime?: number): Note => ({ time, column, hitSound: 0, hitSample: '0:0:0:0:', extraTypeBits: 0, ...(endTime !== undefined ? { endTime } : {}) });
const deepFreeze = <T>(x: T): T => { if (x && typeof x === 'object') { Object.values(x).forEach(deepFreeze); Object.freeze(x); } return x; };

describe('workbench spectrogram + stereo-pan overlay', () => {
  for (const rate of [22050, 44100, 48000]) {
    it(`puts a tone at its frequency and stereo side (${rate} Hz)`, () => {
      for (const [gl, gr, want] of [[1, 0, -1], [0, 1, 1], [1, 1, 0]] as const) {
        const { L, R } = tone(rate, 1000, 440, gl, gr);
        const s = computeSpectrogram(L, R, rate, 200, 800, 20, { rows: 120 });
        expect(s.cols).toBe(20);
        for (let c = 0; c < s.cols; c++) {
          let best = 0;
          for (let r = 1; r < s.rows; r++) if (s.db[c * s.rows + r] > s.db[c * s.rows + best]) best = r;
          expect(s.edgesHz[best]).toBeLessThanOrEqual(440 * 1.04);
          expect(s.edgesHz[best + 1]).toBeGreaterThanOrEqual(440 / 1.04);
          expect(s.pan[c * s.rows + best]).toBeCloseTo(want, 2);
        }
        expect(Math.round(rowOfHz(s, 440))).toBeGreaterThan(0);
        expect(rowOfHz(s, 5)).toBe(-1);
      }
    });
  }

  it('treats mono input as centred and resolves a 47 Hz sub-bass', () => {
    const { L } = tone(22050, 1000, 47.58, 1, 1);
    const s = computeSpectrogram(L, null, 22050, 100, 900, 8, { fftSize: 4096, rows: 160 });
    for (let c = 0; c < s.cols; c++) {
      let best = 0;
      for (let r = 1; r < s.rows; r++) if (s.db[c * s.rows + r] > s.db[c * s.rows + best]) best = r;
      expect(Math.sqrt(s.edgesHz[best] * s.edgesHz[best + 1])).toBeGreaterThan(40);
      expect(Math.sqrt(s.edgesHz[best] * s.edgesHz[best + 1])).toBeLessThan(56);
      expect(s.pan[c * s.rows + best]).toBe(0);
    }
  });

  it('colours left blue, right orange, centre neutral, silence black', () => {
    const [lr, , lb] = panColor(0, 0, -1, true), [rr, , rb] = panColor(0, 0, 1, true), [cr, cg, cb] = panColor(0, 0, 0, true);
    expect(lb).toBeGreaterThan(lr);
    expect(rr).toBeGreaterThan(rb);
    expect(cr).toBe(cg); expect(cg).toBe(cb);
    expect(panColor(-200, 0, 0, true)).toEqual([0, 0, 0]);
    expect(panColor(-200, 0, 0, false)).toEqual([0, 0, 0]);
  });
});

describe('collision auditioning clips', () => {
  it('band-pass keeps the band and removes the rest', () => {
    const rate = 22050, lo = tone(rate, 500, 100, 1, 1).L, hi = tone(rate, 500, 3000, 1, 1).L;
    const mix = lo.map((v, i) => v + hi[i]);
    const y = bandPass(mix, rate, 2000, 4500), yl = bandPass(lo, rate, 2000, 4500), yh = bandPass(hi, rate, 2000, 4500);
    const tail = [Math.round(rate * 0.1), y.length] as const;
    expect(rms(yh, ...tail) / rms(hi, ...tail)).toBeGreaterThan(0.7);
    expect(rms(yl, ...tail) / rms(lo, ...tail)).toBeLessThan(0.01);
    expect(rms(y, ...tail)).toBeGreaterThan(0);
  });

  it('cuts, fades and ticks a clip; concatenates with gaps', () => {
    const rate = 22050, { L, R } = tone(rate, 2000, 440, 1, 0.5);
    const c = renderClip(L, R, rate, { fromMs: 500, toMs: 1000, ticks: [{ ms: 600, hz: 1760 }] });
    expect(c.left.length).toBe(Math.round(rate * 0.5));
    expect(Math.abs(c.left[0])).toBeLessThan(1e-6);
    expect(Math.abs(c.left[c.left.length - 1])).toBeLessThan(1e-3);
    const quiet = renderClip(L, R, rate, { fromMs: 500, toMs: 1000 });
    const at = Math.round(rate * 0.1);
    expect(Math.abs(c.left[at + 10] - quiet.left[at + 10])).toBeGreaterThan(0.01);
    const isolated = renderClip(L, R, rate, { fromMs: 500, toMs: 1000, band: [300, 600] });
    expect(Math.max(...isolated.left.map(Math.abs))).toBeLessThanOrEqual(1);
    const both = concatClips([c, quiet], 250);
    expect(both.left.length).toBe(c.left.length * 2 + Math.round(rate * 0.25));
  });

  it('picks the band of the measured partials, or around the brightness', () => {
    const timbre = { brightnessHz: 1200 } as never;
    const [blo, bhi] = eventBand({ pitchHz: 47.6, partialsHz: [47.6, 95.2], timbre }, 22050);
    expect(blo).toBeCloseTo(38.08); expect(bhi).toBeCloseTo(119);
    const [lo, hi] = eventBand({ pitchHz: null, partialsHz: [], timbre }, 22050);
    expect(lo).toBeCloseTo(480); expect(hi).toBeCloseTo(3000);
    expect(eventClipRange({ startMs: 1000, endMs: 9000 })).toEqual({ fromMs: 920, toMs: 2750 });
  });
});

describe('Strict-to-Playable draft fork', () => {
  it('never mutates the Strict notes and is deterministic', () => {
    const strict = deepFreeze([note(0, 1), note(30, 1), note(100, 2, 400), note(420, 2), note(420, 3)]);
    const before = JSON.stringify(strict);
    const a = forkPlayableDraft(strict, 4), b = forkPlayableDraft(strict, 4);
    expect(JSON.stringify(strict)).toBe(before);
    expect(a).toEqual(b);
  });

  it('moves close jacks to a free neighbour, or leaves them out when none is free', () => {
    const r = forkPlayableDraft([note(0, 0), note(30, 0)], 4, { minJackMs: 70, maxLaneShift: 1 });
    expect(r.notes.map((n) => n.column)).toEqual([0, 1]);
    expect(r.changes[0].kind).toBe('jack-moved');
    const none = forkPlayableDraft([note(0, 0), note(30, 0)], 4, { minJackMs: 70, maxLaneShift: 0 });
    expect(none.notes).toHaveLength(1);
    expect(none.stats['jack-dropped']).toBe(1);
    const busy = forkPlayableDraft([note(0, 0), note(0, 1), note(30, 0)], 2, { minJackMs: 70 });
    expect(busy.notes).toHaveLength(2);
  });

  it('shortens holds that release too close to the next note, or makes them taps', () => {
    const r = forkPlayableDraft([note(0, 0, 500), note(510, 0)], 4, { minReleaseGapMs: 40, minHoldMs: 60 });
    expect(r.notes[0].endTime).toBe(470);
    expect(r.changes[0].kind).toBe('release-shortened');
    const t = forkPlayableDraft([note(0, 0, 500), note(90, 0)], 4, { minJackMs: 70, minReleaseGapMs: 40, minHoldMs: 60 });
    expect(t.notes[0].endTime).toBeUndefined();
    expect(t.notes[1].column).toBe(0);
    expect(t.changes[0].kind).toBe('hold-to-tap');
  });

  it('optionally places collided sounds in the nearest free lane, leaning to their side', () => {
    const blocked: BlockedSound[] = [{ id: 'e1', timeMs: 200, endMs: 220, lane: 1, pan: 0.4 }, { id: 'e2', timeMs: 200, endMs: 500, lane: 1, pan: -0.4 }];
    const strict = [note(0, 1, 600)];
    expect(forkPlayableDraft(strict, 4, {}, blocked).notes).toHaveLength(1);
    const r = forkPlayableDraft(strict, 4, { rehomeBlocked: true }, blocked, 100);
    expect(r.notes.map((n) => [n.time, n.column, n.endTime])).toEqual([[0, 1, 600], [200, 0, 500], [200, 2, undefined]]);
    expect(r.stats['blocked-rehomed']).toBe(2);
  });

  it('leaves no same-lane problems on the Strict v2 test song, with Strict v2 untouched', () => {
    const song = vibeTestSong();
    const found = findSounds([{ name: 'vibe-song.wav', rate: SR, left: song.L, right: song.R }], 10);
    for (const keys of [1, 4, 7, 10, 18]) {
      const want = placeVibe(found, { keys, holdFromMs: 100, range: { lo: 0, hi: (song.L.length / SR) * 1000 } });
      const strictJson = JSON.stringify(want.map.notes), traceJson = JSON.stringify(want.trace);
      const blocked = want.trace.events.filter((e) => e.status === 'blocked').map((e) => ({ id: e.id, timeMs: e.startMs, endMs: e.endMs, lane: e.lane, pan: e.stereo.pan }));
      for (const rehomeBlocked of [false, true]) {
        const opts = { minJackMs: 70, minReleaseGapMs: 40, maxLaneShift: 2, rehomeBlocked };
        const r = forkPlayableDraft(want.map.notes, keys, opts, blocked, 100);
        expect(JSON.stringify(want.map.notes)).toBe(strictJson);
        expect(JSON.stringify(want.trace)).toBe(traceJson);
        expect(playabilityIssues(r.notes, keys, 70, 40)).toEqual({ overlaps: 0, jacks: 0, tightReleases: 0 });
        expect(r.notes.length).toBe(want.map.notes.length - r.stats['jack-dropped'] + r.stats['blocked-rehomed']);
        // the Strict export still round-trips exactly
        expect(parseOsu(want.osu).notes.length).toBe(want.map.notes.length);
      }
    }
  });

  it('is not reachable from the Strict generator', () => {
    for (const f of ['engine.ts', 'chart.ts', 'analysis.ts', 'spectra.ts', 'index.ts', 'types.ts']) {
      const text = readFileSync(join(__dirname, '..', 'src', 'vibe', f), 'utf8');
      expect(text).not.toMatch(/playabledraft|workbench|audition|spectrogram/);
    }
  });
});
