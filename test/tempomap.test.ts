import { describe, it, expect } from 'vitest';
import { analyze } from '../src/automap/analysis';
import { estimateTiming } from '../src/automap/tempomap';

const SR = 22050;
/** kick on beats, hat between; tempo `bpm1` until `change` seconds, then `bpm2` */
function track(seconds: number, bpm1: number, bpm2: number, change: number): Float32Array {
  const out = new Float32Array(seconds * SR);
  let t = 0.3, seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  while (t < seconds - 0.3) {
    const beat = 60 / (t < change ? bpm1 : bpm2), s0 = Math.floor(t * SR);
    for (let i = 0; i < 0.25 * SR && s0 + i < out.length; i++) out[s0 + i] += Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 25) * 0.8;
    const h = Math.floor((t + beat / 2) * SR);
    for (let i = 0; i < 0.04 * SR && h + i < out.length; i++) out[h + i] += noise() * 0.25 * Math.exp(-i / SR * 80);
    t += beat;
  }
  return out;
}

describe('tempo changes', () => {
  it('a steady song gets one red line', () => {
    expect(estimateTiming(analyze(track(90, 150, 150, 999), SR))).toHaveLength(1);
  });
  it('a short clip always gets one red line', () => {
    expect(estimateTiming(analyze(track(45, 127, 124, 6), SR))).toHaveLength(1);
  });
  it('a clear change in a long song becomes a second red line near the change', () => {
    const lines = estimateTiming(analyze(track(100, 140, 175, 50), SR));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const second = lines[1];
    expect(Math.abs(60000 / second.beatLength - 175)).toBeLessThan(2);
    expect(Math.abs(second.time - 50000)).toBeLessThan(4000);
  });
});

// ---- generating across a tempo change on the chart's own red lines (Editor "use the chart's timing")
import { createBeatmap, makeNote, getKeys, type Beatmap, type TimingPoint } from '../src/core/beatmap';
import { redLineAt } from '../src/core/timing';
import { generateFromAnalysis } from '../src/automap/generate';
import { generateForStars } from '../src/automap/target';
import { mergeRange, withRedLinesOf } from '../src/tools/timingedit';

/** the beat times track() plays: the first beat and the first beat of the second tempo */
function beatsOf(bpm1: number, change: number): { first: number; boundary: number } {
  let t = 0.3;
  while (t < change) t += 60 / bpm1;
  return { first: 300, boundary: Math.round(t * 1000) };
}
const BPM_A = 140, BPM_B = 175, CHANGE = 14;
const clip = analyze(track(30, BPM_A, BPM_B, CHANGE), SR);
const { boundary } = beatsOf(BPM_A, CHANGE);
const redAt = (time: number, bpm: number, meter = 4): TimingPoint =>
  ({ time, beatLength: 60000 / bpm, meter, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 });
/** a hand-timed 30 s clip (short clips get one detected BPM, so the second red line is manual) */
const REDS = [redAt(300, BPM_A, 3), redAt(boundary, BPM_B, 3)];
/** on a 1/d grid (d up to 16) of `red` within 1 ms */
const onGrid = (t: number, red: TimingPoint) => [1, 2, 3, 4, 6, 8, 12, 16].some((d) => {
  const k = (t - red.time) / (red.beatLength / d);
  return Math.abs(k - Math.round(k)) * (red.beatLength / d) <= 1;
});
function chartWith(keys: number): Beatmap {
  const m = createBeatmap({ keys, bpm: BPM_A, offset: 300 });
  m.timingPoints = [REDS[0], { ...REDS[0], time: 8000, beatLength: -100 / 1.4, uninherited: false }, REDS[1]].map((p) => ({ ...p }));
  m.notes = [makeNote(1157, 0), makeNote(2014, keys - 1, 3300), makeNote(27000, 0), makeNote(28000, keys - 1)];
  return m;
}
function checkGrids(notes: { time: number; endTime?: number }[], chart: Beatmap, whole = true) {
  const before = notes.filter((n) => n.time < boundary), after = notes.filter((n) => n.time >= boundary);
  expect(before.length).toBeGreaterThan(0);
  expect(after.length).toBeGreaterThan(0);
  for (const n of before) expect(onGrid(n.time, REDS[0])).toBe(true);
  for (const n of after) expect(onGrid(n.time, REDS[1])).toBe(true);
  // the grids are told apart: most notes after the change are off the first tempo's 1/4 grid
  const offA = after.filter((n) => { const k = (n.time - 300) / (60000 / BPM_A / 4); return Math.abs(k - Math.round(k)) * (60000 / BPM_A / 4) > 2; });
  if (whole) expect(offA.length / after.length).toBeGreaterThan(0.5);
  else expect(offA.length).toBeGreaterThan(0);
  // hold ends on the grid of the red line in force at the end
  for (const n of notes) if (n.endTime !== undefined) expect(onGrid(n.endTime, redLineAt(chart, n.endTime)!)).toBe(true);
}

describe('generating across a tempo change', () => {
  for (const keys of [1, 4, 18]) {
    it(`${keys}K presets follow both red lines, and a range merge stays local`, () => {
      const chart = chartWith(keys);
      const gen = generateFromAnalysis(clip, { keys, difficulty: 'hard', timingPoints: REDS.map((p) => ({ ...p })), seed: 3, lnRatio: 0.3 });
      expect(gen.timingPoints.filter((p) => p.uninherited).map((p) => [p.time, p.beatLength])).toEqual(REDS.map((p) => [p.time, p.beatLength]));
      checkGrids(gen.notes, chart);
      const lo = 9000, hi = 20000;
      const r = mergeRange(chart, gen, lo, hi);
      expect(getKeys(r.map)).toBe(keys);
      expect(r.map.timingPoints).toEqual(chart.timingPoints); // SV and both red lines intact
      for (const n of chart.notes) expect(r.map.notes).toContainEqual(n); // outside notes untouched
      checkGrids(r.map.notes.filter((n) => n.time >= lo && n.time <= hi), chart, false);
      expect(r.map.notes.filter((n) => n.time >= lo && n.time <= hi).every((n) => (n.endTime ?? n.time) <= hi)).toBe(true);
      // a range that ends in the middle of a generated hold after the change: the hold is cut on the second grid
      const step = 60000 / BPM_B / 4;
      const h = gen.notes.filter((n) => n.endTime !== undefined && n.time > boundary && n.time < 26000)
        .sort((x, y) => (y.endTime! - y.time) - (x.endTime! - x.time))[0];
      expect(h.endTime! - h.time).toBeGreaterThanOrEqual(2 * step - 1);
      const cut = Math.round((h.time + h.endTime!) / 2) + 7; // off-grid
      const r2 = mergeRange(chart, gen, lo, cut);
      expect(r2.shortened).toBeGreaterThan(0);
      const h2 = r2.map.notes.find((n) => n.time === h.time && n.column === h.column)!;
      expect(h2.endTime ?? h2.time).toBeLessThanOrEqual(cut);
      if (h2.endTime !== undefined) expect(onGrid(h2.endTime, REDS[1])).toBe(true);
      checkGrids(r2.map.notes.filter((n) => n.time >= lo && n.time <= cut), chart, false);
    });
  }
  it('the target-star search keeps both red lines too', () => {
    const chart = chartWith(4);
    const r = generateForStars(clip, { keys: 4, targetStars: 3, timingPoints: REDS.map((p) => ({ ...p })), bpm: BPM_A, offset: 300, seed: 5 });
    checkGrids(r.map.notes, chart);
    const m = mergeRange(chart, r.map, 9000, 20000);
    checkGrids(m.map.notes.filter((n) => n.time >= 9000 && n.time <= 20000), chart, false);
  });
  it('without the chart timing the generator finds one tempo, and a whole-song result keeps the SV', () => {
    const chart = chartWith(4);
    const gen = generateFromAnalysis(clip, { keys: 4, difficulty: 'hard', seed: 3 });
    const tp = withRedLinesOf(chart, gen);
    expect(tp.filter((p) => !p.uninherited)).toEqual(chart.timingPoints.filter((p) => !p.uninherited));
    expect(tp.filter((p) => p.uninherited)).toEqual(gen.timingPoints.filter((p) => p.uninherited));
  });
});
