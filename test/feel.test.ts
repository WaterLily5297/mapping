import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, type Beatmap, type Note } from '../src/core/beatmap';
import {
  corruptChartForContrast,
  DEFAULT_FEEL_PARAMS,
  extractFeelFeatures,
  feelOf,
  keyTightnessOf,
  packFeelParams,
  scoreFeel,
  unpackFeelParams,
  type CorruptionKind,
} from '../src/analysis/feel';

function makeCleanChart(keys: number, bpm = 170, rows = 80, withLNs = false): Beatmap {
  const half = Math.floor(keys / 2);
  const left = Array.from({ length: Math.max(1, half) }, (_, i) => i);
  const right = Array.from({ length: Math.max(1, keys - half) }, (_, i) => half + i);
  const step = 60000 / bpm / 4;
  const notes: Note[] = [];
  let t = 500;
  for (let i = 0; i < rows; i++) {
    t += step;
    const time = Math.round(t);
    if (withLNs && i % 8 === 0) {
      const holdLeft = Math.floor(i / 8) % 2 === 0;
      const col = holdLeft ? left[0] : right[right.length - 1];
      notes.push(makeNote(time, col, Math.round(t + step * 5)));
    } else if (withLNs) {
      const holdLeft = Math.floor(i / 8) % 2 === 0;
      const tapPool = holdLeft ? right : left;
      notes.push(makeNote(time, tapPool[i % tapPool.length]));
    } else {
      const pool = i % 2 === 0 ? left : right;
      notes.push(makeNote(time, pool[Math.floor(i / 2) % pool.length]));
    }
  }
  const map = createBeatmap({ keys, bpm, offset: 500, title: `clean-${keys}k` });
  map.notes = sortNotes(notes);
  return map;
}

describe('Standalone Mathematical Feel-Scoring module', () => {
  it('runs cleanly standalone across 1K, 4K, 5K, 7K, 10K, and 18K with finite bounded scores', () => {
    for (const K of [1, 4, 5, 7, 10, 18]) {
      const map = makeCleanChart(K, 175, 64);
      const res = scoreFeel(map);
      expect(res.keys).toBe(K);
      expect(Number.isFinite(res.score)).toBe(true);
      expect(res.score).toBeGreaterThanOrEqual(0);
      expect(res.score).toBeLessThanOrEqual(100);
      expect(Number.isFinite(res.logit)).toBe(true);
      for (const v of Object.values(res.features)) expect(Number.isFinite(v)).toBe(true);
      for (const v of Object.values(res.subScores)) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
      // feelOf also exposes the mathematical feelScore seamlessly
      expect(feelOf(map).feelScore.score).toBe(res.score);
    }
  });

  it('4K vs Multi-K structural awareness: κ(4) > κ(7) > κ(10) and 4K micro-jack strain is sharper', () => {
    expect(keyTightnessOf(4)).toBeGreaterThan(0.7);
    expect(keyTightnessOf(7)).toBeLessThan(0.3);
    expect(keyTightnessOf(10)).toBeLessThan(0.05);
    expect(keyTightnessOf(4)).toBeGreaterThan(keyTightnessOf(7));
    expect(keyTightnessOf(7)).toBeGreaterThan(keyTightnessOf(10));

    // Identical jack sequence on col 0: 4K reports higher jackStrain & microJackRate than 7K
    const makeJack = (keys: number, gapMs: number) => {
      const m = createBeatmap({ keys, bpm: 180, offset: 0 });
      m.notes = Array.from({ length: 24 }, (_, i) => makeNote(500 + i * gapMs, i % 3 === 0 ? 1 : 0));
      return m;
    };
    const f4 = extractFeelFeatures(makeJack(4, 88)).features.named;
    const f7 = extractFeelFeatures(makeJack(7, 88)).features.named;
    expect(f4.jackStrain).toBeGreaterThan(f7.jackStrain);
    expect(f4.microJackRate).toBeGreaterThan(f7.microJackRate);
  });

  it('monotonicity: clean playable 4K and 7K/10K structures score strictly higher than synthetically corrupted ones', () => {
    const corruptions: CorruptionKind[] = [
      'column-shuffle',
      'micro-jack-inject',
      'broken-alternation',
      'staggered-ln',
      'awkward-stretch',
    ];
    for (const K of [4, 7, 10]) {
      const clean = makeCleanChart(K, 180, 96, false);
      const cleanScore = scoreFeel(clean).score;
      for (const kind of corruptions) {
        if (K === 4 && kind === 'awkward-stretch') continue; // 4K has only 2 fingers per hand (no non-adjacent skip)
        const bad = corruptChartForContrast(clean, kind, 123);
        const badScore = scoreFeel(bad).score;
        expect(cleanScore, `${K}K clean (${cleanScore}) > ${kind} (${badScore})`).toBeGreaterThan(badScore);
      }
    }
  });

  it('universal parameter vector serializes, packs, and unpacks cleanly', () => {
    expect(DEFAULT_FEEL_PARAMS.weights.length).toBe(12);
    expect(DEFAULT_FEEL_PARAMS.provenance.valPairwiseAccuracy).toBeGreaterThan(0.9);
    const packed = packFeelParams(DEFAULT_FEEL_PARAMS);
    const unpacked = unpackFeelParams(packed, DEFAULT_FEEL_PARAMS);
    expect(unpacked.weights).toEqual(DEFAULT_FEEL_PARAMS.weights);
    expect(unpacked.bias).toBe(DEFAULT_FEEL_PARAMS.bias);
  });

  it('edge cases: empty, single-note, duplicate 0-ms timestamps, full chords, extreme tempos produce no NaN/Inf', () => {
    const empty = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    expect(Number.isFinite(scoreFeel(empty).score)).toBe(true);

    const one = createBeatmap({ keys: 7, bpm: 120, offset: 0 });
    one.notes = [makeNote(1000, 3)];
    expect(Number.isFinite(scoreFeel(one).score)).toBe(true);

    const dup = createBeatmap({ keys: 4, bpm: 300, offset: 0 });
    dup.notes = [
      makeNote(1000, 0),
      makeNote(1000, 0),
      makeNote(1000, 1),
      makeNote(1000, 2),
      makeNote(1000, 3),
      makeNote(1001, 0, 1001),
    ];
    const rDup = scoreFeel(dup);
    expect(Number.isFinite(rDup.score)).toBe(true);
    expect(Number.isFinite(rDup.logit)).toBe(true);
    for (const v of Object.values(rDup.features)) expect(Number.isFinite(v)).toBe(true);
  });

  it('CLI `maniamap feel --json` runs standalone on an .osu fixture', () => {
    const root = join(__dirname, '..');
    const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const out = execFileSync(
      process.execPath,
      [tsxCli, 'src/cli.ts', 'feel', 'test/fixtures/ppy-diffcalc-test.osu', '--json'],
      { cwd: root, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].keys).toBe(4);
    expect(parsed[0].score).toBeGreaterThanOrEqual(0);
    expect(parsed[0].score).toBeLessThanOrEqual(100);
  });
  it('4K mini-jack spacing: strain is monotone in the same-finger gap (240 ms -> 55 ms) and the score falls with it', () => {
    const chart = (gap: number) => {
      const m = createBeatmap({ keys: 4, bpm: 180, offset: 0 });
      const n: Note[] = [];
      for (let i = 0; i < 48; i++) n.push(makeNote(500 + i * 120, i % 2 ? 2 : 1));
      for (let i = 0; i < 12; i++) n.push(makeNote(560 + i * 480, 0), makeNote(560 + i * 480 + gap, 0));
      m.notes = sortNotes(n);
      return m;
    };
    let prevStrain = -Infinity;
    let prevMicro = -Infinity;
    let prevScore = Infinity;
    for (const gap of [240, 180, 120, 90, 70, 55]) {
      const r = scoreFeel(chart(gap));
      expect(r.features.jackStrain, `strain @${gap}`).toBeGreaterThanOrEqual(prevStrain);
      expect(r.features.microJackRate, `micro @${gap}`).toBeGreaterThanOrEqual(prevMicro);
      expect(r.score, `score @${gap}`).toBeLessThanOrEqual(prevScore);
      prevStrain = r.features.jackStrain;
      prevMicro = r.features.microJackRate;
      prevScore = r.score;
    }
    // Below ~90 ms the micro-jack term must engage
    expect(scoreFeel(chart(55)).features.microJackRate).toBeGreaterThan(0.1);
  });

  it('4K anchors: a column taking every other note loads anchorLoad and costs score vs every 4th', () => {
    const chart = (every: number) => {
      const m = createBeatmap({ keys: 4, bpm: 180, offset: 0 });
      m.notes = sortNotes(Array.from({ length: 128 }, (_, i) => makeNote(500 + i * 90, i % every === 0 ? 0 : 1 + (i % 3))));
      return m;
    };
    const light = scoreFeel(chart(4));
    const heavy = scoreFeel(chart(2));
    expect(heavy.features.anchorLoad).toBeGreaterThan(light.features.anchorLoad);
    expect(heavy.score).toBeLessThan(light.score);
  });

  it('4K LN independence: holding a finger through same-hand taps raises interference; releasing before them does not', () => {
    const chart = (holdMs: number) => {
      const m = createBeatmap({ keys: 4, bpm: 180, offset: 0 });
      const n: Note[] = [];
      for (let i = 0, t = 500; i < 24; i++, t += 480) {
        n.push(makeNote(t, 0, t + holdMs), makeNote(t + 120, 1), makeNote(t + 240, 1), makeNote(t + 360, 3));
      }
      m.notes = sortNotes(n);
      return m;
    };
    const released = scoreFeel(chart(100));
    const held = scoreFeel(chart(300));
    expect(released.features.lnHoldInterference).toBe(0);
    expect(held.features.lnHoldInterference).toBeGreaterThan(0.3);
    expect(held.subScores.lnIndependence).toBeLessThan(released.subScores.lnIndependence);
  });

  it('4K burst -> LN section transition stays finite and bounded, with the transition surfaced in windows', () => {
    const m = createBeatmap({ keys: 4, bpm: 180, offset: 0 });
    const n: Note[] = [];
    let t = 500;
    for (let i = 0; i < 64; i++, t += 83) n.push(makeNote(t, [0, 2, 1, 3][i % 4]));
    for (let i = 0; i < 16; i++, t += 333) n.push(makeNote(t, i % 2 ? 0 : 3, t + 300), makeNote(t + 166, i % 2 ? 1 : 2));
    m.notes = sortNotes(n);
    const r = scoreFeel(m);
    expect(Number.isFinite(r.score)).toBe(true);
    expect(r.holds).toBe(16);
    expect(r.features.transitionSmoothness).toBeGreaterThanOrEqual(0);
    expect(r.windows.length).toBeGreaterThan(1);
    const dense = r.windows.reduce((a, w) => Math.max(a, w.nps), 0);
    const sparse = r.windows.reduce((a, w) => Math.min(a, w.nps), Infinity);
    expect(dense).toBeGreaterThan(sparse);
  });

  it('multi-key stress: 7K / 10K / 18K with 4,800 notes and 800 LNs score finite, bounded and fast', () => {
    for (const K of [7, 10, 18]) {
      const m = createBeatmap({ keys: K, bpm: 300, offset: 0 });
      const n: Note[] = [];
      for (let i = 0; i < 4000; i++) {
        const t = 500 + i * 25;
        n.push(makeNote(t, i % K));
        if (i % 5 === 0) n.push(makeNote(t, (i + 3) % K, t + 400));
      }
      m.notes = sortNotes(n);
      const t0 = Date.now();
      const r = scoreFeel(m);
      expect(Date.now() - t0, `${K}K runtime`).toBeLessThan(5000);
      expect(r.notes).toBe(4800);
      expect(r.holds).toBe(800);
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(100);
      for (const v of Object.values(r.features)) expect(Number.isFinite(v)).toBe(true);
    }
  });

  it('boundaries: note order does not change the score; zero-length LNs and a lone column stay finite', () => {
    const clean = makeCleanChart(7, 175, 64, true);
    const shuffled = createBeatmap({ keys: 7, bpm: 175, offset: 500 });
    shuffled.notes = [...clean.notes].reverse();
    expect(scoreFeel(shuffled).score).toBe(scoreFeel(clean).score);

    const zeroLn = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    zeroLn.notes = sortNotes(Array.from({ length: 16 }, (_, i) => makeNote(500 + i * 200, i % 4, 500 + i * 200)));
    const rz = scoreFeel(zeroLn);
    expect(Number.isFinite(rz.score)).toBe(true);

    const lone = createBeatmap({ keys: 10, bpm: 120, offset: 0 });
    lone.notes = sortNotes(Array.from({ length: 32 }, (_, i) => makeNote(500 + i * 150, 9)));
    const rl = scoreFeel(lone);
    expect(Number.isFinite(rl.score)).toBe(true);
    expect(rl.features.jackStrain).toBeGreaterThan(0);
  });

  it('1K..18K full coverage & 11K..18K 4-hand coop ergonomics: clean charts beat corrupted across all key bands', () => {
    // Low keys (1K, 2K, 3K), standard/mid (4K, 7K, 10K), and 2-player coop (11K, 12K, 14K, 18K)
    for (const K of [1, 2, 3, 4, 7, 10, 11, 12, 14, 18]) {
      // 1K at 90 BPM (~6 NPS playable single-key rhythm); 2K..18K at 175 BPM
      const clean = makeCleanChart(K, K === 1 ? 90 : 175, 96, false);
      const cleanRes = scoreFeel(clean);
      expect(Number.isFinite(cleanRes.score), `${K}K finite`).toBe(true);
      expect(cleanRes.keys).toBe(K);

      const micro = corruptChartForContrast(clean, 'micro-jack-inject', 77);
      const microRes = scoreFeel(micro);
      expect(cleanRes.score, `${K}K clean (${cleanRes.score}) > micro-jack (${microRes.score})`).toBeGreaterThan(microRes.score);

      if (K >= 2) {
        const broken = corruptChartForContrast(clean, 'broken-alternation', 77);
        const brokenRes = scoreFeel(broken);
        expect(cleanRes.score, `${K}K clean (${cleanRes.score}) > broken-alternation (${brokenRes.score})`).toBeGreaterThan(brokenRes.score);
      }
      if (K >= 11) {
        // 4-hand coop (11K..18K): balanced 2-player coop roll must keep handBalance high and beat stretch corruption
        expect(cleanRes.subScores.handBalance, `${K}K 4-hand coop balance`).toBeGreaterThanOrEqual(75);
        const stretch = corruptChartForContrast(clean, 'awkward-stretch', 77);
        expect(cleanRes.score, `${K}K clean > awkward-stretch`).toBeGreaterThan(scoreFeel(stretch).score);
      }
    }
  });
});
