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
});
