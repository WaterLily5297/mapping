import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, getKeys, parseOsu, writeOsu, type Beatmap, type TimingPoint } from '../src/core/beatmap';
import { gridTicks, snapTime } from '../src/core/timing';
import { fixOverlaps } from '../src/tools/transforms';
import { diffTiming, applyTimingProposal, mergeRange, chartRedLines, floorToGrid } from '../src/tools/timingedit';

const red = (time: number, bpm: number, meter = 4, effects = 0): TimingPoint =>
  ({ time, beatLength: 60000 / bpm, meter, sampleSet: 1, sampleIndex: 2, volume: 60, uninherited: true, effects });
const sv = (time: number, x: number): TimingPoint =>
  ({ time, beatLength: -100 / x, meter: 4, sampleSet: 0, sampleIndex: 0, volume: 60, uninherited: false, effects: 0 });

/** a chart with two red lines (120 BPM in 3/4 from 0, 150 BPM from 10000), an SV point and notes */
function twoTempoChart(keys = 4): Beatmap {
  const m = createBeatmap({ keys, bpm: 120, offset: 0 });
  m.timingPoints = [red(0, 120, 3, 1), sv(5000, 1.5), red(10000, 150, 3, 1)];
  m.notes = [makeNote(500, 0), makeNote(1000, keys - 1, 2000), makeNote(10400, 0), makeNote(12000, Math.min(1, keys - 1))];
  return m;
}
const notesOf = (m: Beatmap) => m.notes.map((n) => [n.time, n.column, n.endTime ?? null]);

describe('timing proposal', () => {
  it('diffs proposed lines against the chart: same, changed, added, removed', () => {
    const m = twoTempoChart();
    const rows = diffTiming(m, [{ time: 0, beatLength: 500 }, { time: 10010, beatLength: 60000 / 152 }, { time: 20000, beatLength: 400 }]);
    expect(rows.map((r) => r.kind)).toEqual(['keep', 'replace', 'add']);
    const one = diffTiming(m, [{ time: 3, beatLength: 60000 / 121 }]);
    expect(one.map((r) => r.kind)).toEqual(['replace', 'remove']);
  });

  it('applies red lines only: SV, notes, meter, samples and kiai stay', () => {
    const m = twoTempoChart();
    const before = notesOf(m);
    const next = applyTimingProposal(m, [{ time: 0, beatLength: 500 }, { time: 10010, beatLength: 60000 / 152 }, { time: 20000, beatLength: 400 }]);
    expect(notesOf(next)).toEqual(before);
    expect(next.timingPoints.filter((p) => !p.uninherited)).toEqual([sv(5000, 1.5)]);
    const reds = chartRedLines(next);
    expect(reds.map((r) => r.time)).toEqual([0, 10010, 20000]);
    // the imported 3/4 is kept on changed and added lines, and so are samples and kiai
    expect(reds.map((r) => r.meter)).toEqual([3, 3, 3]);
    expect(reds.every((r) => r.sampleSet === 1 && r.sampleIndex === 2 && r.volume === 60 && r.effects === 1)).toBe(true);
    // the input chart is not modified
    expect(chartRedLines(m).map((r) => r.time)).toEqual([0, 10000]);
  });

  it('sets the detector meter only when asked', () => {
    const next = applyTimingProposal(twoTempoChart(), [{ time: 0, beatLength: 500 }], { meter: 4 });
    expect(chartRedLines(next).map((r) => [r.time, r.meter])).toEqual([[0, 4]]);
    expect(next.timingPoints.some((p) => !p.uninherited)).toBe(true);
  });

  it('works on a chart without red lines and on a one-line result', () => {
    const m = createBeatmap({ keys: 1, bpm: 100, offset: 0 });
    m.timingPoints = [sv(2000, 0.8)];
    const next = applyTimingProposal(m, [{ time: 250, beatLength: 400 }]);
    expect(chartRedLines(next).map((r) => [r.time, r.beatLength, r.meter])).toEqual([[250, 400, 4]]);
    expect(next.timingPoints).toHaveLength(2);
  });

  it('the grid follows the accepted lines', () => {
    const next = applyTimingProposal(twoTempoChart(), [{ time: 0, beatLength: 500 }, { time: 10000, beatLength: 400 }]);
    expect(snapTime(next, 10390, 1)).toBe(10400);
    expect(snapTime(next, 9700, 1)).toBe(9500);
    expect(snapTime(next, 9760, 1)).toBe(10000); // never past the next red line
    const ticks = gridTicks(next, 9000, 11000, 1).map((t) => Math.round(t.time));
    expect(ticks).toEqual([9000, 9500, 10000, 10400, 10800]);
  });
});

describe('range merge', () => {
  /** generated chart: every column at every 1/4 beat of the chart's grid from 4000 to 16000, plus holds */
  function generated(base: Beatmap, holds: [number, number, number][] = []): Beatmap {
    const g = createBeatmap({ keys: getKeys(base), bpm: 120, offset: 0 });
    g.timingPoints = base.timingPoints.filter((p) => p.uninherited).map((p) => ({ ...p }));
    for (const t of gridTicks(base, 4000, 16000, 4)) for (let c = 0; c < getKeys(base); c++) g.notes.push(makeNote(t.time, c));
    for (const [t, c, e] of holds) {
      g.notes = g.notes.filter((n) => !(n.column === c && n.time >= t && n.time <= e));
      g.notes.push(makeNote(t, c, e));
    }
    return g;
  }

  it('keeps notes outside the range and holds crossing either edge; new notes do not collide with them', () => {
    const m = twoTempoChart(4);
    const lo = 8000, hi = 11000;
    m.notes.push(makeNote(7500, 2, 8600)); // carry-in hold
    m.notes.push(makeNote(10800, 3, 11800)); // carry-out hold
    m.notes.push(makeNote(9000, 1)); // inside: replaced
    const outside = m.notes.filter((n) => n.time < lo || n.time > hi).map((n) => ({ ...n }));
    const r = mergeRange(m, generated(m), lo, hi);
    for (const n of outside) expect(r.map.notes).toContainEqual(n);
    expect(r.map.notes).toContainEqual(makeNote(7500, 2, 8600));
    expect(r.map.notes).toContainEqual(makeNote(10800, 3, 11800));
    // nothing new under the carry-in hold or the carry-out hold
    expect(r.map.notes.filter((n) => n.column === 2 && n.time > 7500 && n.time <= 8600)).toHaveLength(0);
    expect(r.map.notes.filter((n) => n.column === 3 && n.time >= 10800 && n.time <= 11800 && n.time !== 10800)).toHaveLength(0);
    expect(r.removed).toBe(2); // the 9000 note and the 10400 note
    expect(r.added).toBeGreaterThan(0);
    expect(r.dropped).toBeGreaterThan(0);
    // generated notes only between lo and hi; the chart outside is note-for-note the same
    const added = r.map.notes.filter((n) => !m.notes.some((o) => o.time === n.time && o.column === n.column));
    expect(added.every((n) => n.time >= lo && n.time <= hi)).toBe(true);
    expect(r.map.timingPoints).toEqual(m.timingPoints);
    // the exact tempo boundary (10000) is on both grids and gets notes
    expect(r.map.notes.some((n) => n.time === 10000)).toBe(true);
  });

  it('cuts a generated hold back to the grid at the range end and before a note that stays', () => {
    const m = twoTempoChart(4);
    m.notes = [makeNote(10600, 1)];
    // holds in col 0 and col 2 run past hi (col 2 also towards the staying 11400 note); col 3 fits
    m.notes.push(makeNote(11400, 2)); // stays (outside)
    const lo = 9000, hi = 10950; // off the 150 BPM 1/4 grid (10900, 11000)
    const g = generated(m, [[10000, 0, 12000], [9500, 2, 11600], [9250, 3, 9500]]);
    const r = mergeRange(m, g, lo, hi);
    const h0 = r.map.notes.find((n) => n.column === 0 && n.time === 10000)!;
    expect(h0.endTime).toBe(floorToGrid(m, 4)(hi)); // 10900: the last 1/4 tick of 150 BPM before 10950
    expect(h0.endTime).toBe(10900);
    const h2 = r.map.notes.find((n) => n.column === 2 && n.time === 9500)!;
    expect(h2.endTime).toBe(10900);
    expect(r.map.notes.find((n) => n.column === 3 && n.time === 9250)!.endTime).toBe(9500);
    expect(r.shortened).toBe(2);
    // the hold that starts in the 120 BPM part and is cut in the 150 BPM part ends on the 150 BPM grid
    expect(((h0.endTime! - 10000) / 100) % 1).toBe(0);
  });

  it('runs no chart-wide cleanup: unrelated (even overlapping) notes outside the range stay', () => {
    const m = twoTempoChart(4);
    // an imported overlap far from the range: a note inside a hold in the same column
    m.notes.push(makeNote(20000, 0, 21000), makeNote(20500, 0));
    const r = mergeRange(m, generated(m), 8000, 11000);
    expect(r.map.notes).toContainEqual(makeNote(20500, 0));
    expect(r.map.notes).toContainEqual(makeNote(20000, 0, 21000));
    // what the old range apply did (fixOverlaps over the whole chart) deletes it
    expect(fixOverlaps(r.map).notes).not.toContainEqual(makeNote(20500, 0));
  });

  it('works for any key count, 1K to 18K, without assuming two even hands', () => {
    for (const keys of [1, 4, 7, 9, 18]) {
      const m = twoTempoChart(keys);
      m.notes.push(makeNote(9000, keys - 1, 11800)); // a hold in the last column crossing the end
      const r = mergeRange(m, generated(m), 8000, 11000);
      expect(getKeys(r.map)).toBe(keys);
      expect(r.map.notes.every((n) => n.column >= 0 && n.column < keys)).toBe(true);
      expect(r.map.notes).toContainEqual(makeNote(9000, keys - 1, 11800));
      expect(r.map.notes.filter((n) => n.column === keys - 1 && n.time > 9000 && n.time <= 11800)).toHaveLength(0);
      const cols = new Set(r.map.notes.filter((n) => n.time >= 8000 && n.time <= 11000).map((n) => n.column));
      expect(cols.size).toBe(keys === 1 ? 1 : keys); // the last column only keeps the hold
    }
  });
});

describe('multi-tempo charts round-trip through .osu', () => {
  for (const keys of [1, 4, 18]) {
    it(`${keys}K: key count, red lines, meter, SV and notes`, () => {
      const m = applyTimingProposal(twoTempoChart(keys), [{ time: 0, beatLength: 500 }, { time: 10000, beatLength: 400 }]);
      const back = parseOsu(writeOsu(m));
      expect(getKeys(back)).toBe(keys);
      expect(back.timingPoints.map((p) => [p.time, +p.beatLength.toFixed(6), p.meter, p.uninherited, p.effects]))
        .toEqual(m.timingPoints.map((p) => [p.time, +p.beatLength.toFixed(6), p.meter, p.uninherited, p.effects]));
      expect(notesOf(back)).toEqual(notesOf(m));
    });
  }
});
