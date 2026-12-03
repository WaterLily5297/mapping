import { describe, expect, it } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu, type Note } from '../src/core/beatmap';
import { lanePermutations, measureRepetition, varyRepetition } from '../src/automap/repetition';
import { applyChartMotifSymmetry, applyMotifSymmetry } from '../src/automap/phrasemotif';
import { postprocessAiMap } from '../src/ai/postprocess';
import { forcePatterns } from '../src/ai/forcepatterns';
import type { PlannedRow } from '../src/automap/patternize';

const BAR = 1600; // 150 BPM, 4/4
const STEP = BAR / 8; // 8th notes
const opts = (keys: number) => ({ keys, barMs: BAR, offset: 0 });

/** `bars` bars of 8th notes; bar b plays the columns `barCols(b)` (one array per row) */
function chart(keys: number, bars: number, barCols: (b: number) => number[][], hold?: (b: number, s: number) => number | undefined): Note[] {
  const notes: Note[] = [];
  for (let b = 0; b < bars; b++) {
    barCols(b).forEach((row, s) => {
      const t = b * BAR + s * STEP;
      for (const c of row) notes.push(makeNote(t, c, hold?.(b, s)));
    });
  }
  return sortNotes(notes);
}

/** a one-hand-alternating stream shape that fits any key count */
const streamBar = (K: number) => [0, 2, 1, 3, 0, 2, 1, 3].map((c, s) => [K <= 3 ? s % K : Math.round((c * (K - 1)) / 3)]);

/** columns that never loop: a small LCG */
const noise = (seed: number) => { let x = seed; return (K: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * K); }; };

const rowsOf = (notes: readonly Note[]) => {
  const m = new Map<number, Note[]>();
  for (const n of notes) m.set(n.time, [...(m.get(n.time) ?? []), n]);
  return m;
};

/** what must never change: row times, chord sizes and hold lengths */
const rhythm = (notes: readonly Note[]) => [...rowsOf(notes)].map(([t, ns]) => `${t}:${ns.length}:${ns.map((n) => (n.endTime ?? n.time) - n.time).sort((a, b) => a - b).join('/')}`).join(' ');

/** same-lane gaps under `ms` and holds overlapping the next note in their lane */
function hazards(notes: readonly Note[], K: number, ms: number) {
  let jacks = 0, overlaps = 0;
  for (let c = 0; c < K; c++) {
    const lane = notes.filter((n) => n.column === c).sort((a, b) => a.time - b.time);
    for (let i = 1; i < lane.length; i++) {
      if (lane[i].time - lane[i - 1].time < ms - 0.5) jacks++;
      if ((lane[i - 1].endTime ?? lane[i - 1].time) >= lane[i].time) overlaps++;
    }
  }
  return { jacks, overlaps };
}

describe('loop metric', () => {
  it('finds a bar looped for a whole passage, and nothing in a chart that never repeats', () => {
    const looped = chart(4, 8, () => streamBar(4));
    const s = measureRepetition(looped, opts(4));
    expect(s.bars).toBe(8);
    expect(s.identicalBarRun).toBe(8);
    expect(s.longestLoopBars).toBe(8);
    // a pattern and one repeat are fine: the other 6 bars only loop it
    expect(s.overRepeatBars).toBe(6);

    const varied = chart(4, 8, (b) => [[b % 4], [(b + 1) % 4], [(b + 3) % 4], [(b + 2) % 4], [b % 2 ? 0 : 3], [1], [b % 3], [2]]);
    const v = measureRepetition(varied, opts(4));
    expect(v.overRepeatBars).toBe(0);
    expect(v.identicalBarRun).toBe(1);
  });

  it('follows a 2-bar cycle whose shortest lag changes from bar to bar (V32 6- and 10-row pieces)', () => {
    const seq = [3, 0, 2, 1, 0, 2, 3, 0, 2, 1, 0, 2, 3, 0, 2, 1];
    const notes = chart(4, 12, (b) => seq.slice((b % 2) * 8, (b % 2) * 8 + 8).map((c) => [c]));
    const s = measureRepetition(notes, opts(4));
    expect(s.longestLoopBars).toBeGreaterThanOrEqual(10);
    expect(s.overRepeatBars).toBeGreaterThanOrEqual(8);
  });

  it('counts mirror alternation (A A\' A A\' ...) as a 2-bar loop that may play twice', () => {
    const notes = chart(4, 10, (b) => streamBar(4).map((r) => (b % 2 ? r.map((c) => 3 - c) : r)));
    const s = measureRepetition(notes, opts(4));
    expect(s.overRepeatBars).toBe(6);
    expect(measureRepetition(notes, { ...opts(4), maxPlays: 3 }).overRepeatBars).toBe(4);
  });
});

describe('varyRepetition (1K..18K)', () => {
  it('gives looping bars other lanes and keeps rhythm, chords, holds and jack safety', () => {
    for (const K of [2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 18]) {
      const jackMs = 110;
      // chords on the downbeats and a hold at the end of each bar
      const bar = streamBar(K).map((r, s) => (s === 0 && K >= 4 ? [0, K - 1] : r));
      const notes = chart(K, 12, () => bar, (_b, s) => (s === 7 ? undefined : undefined));
      const before = rhythm(notes);
      const hz0 = hazards(notes, K, jackMs);
      const rep = varyRepetition(notes, { ...opts(K), jackMs, seed: 3 });
      expect(rep.overRepeatBars, `${K}K loop found`).toBe(10);
      // 2K and 3K have only 1 and 5 other lane orders, so fewer variations fit
      expect(rep.barsVaried, `${K}K bars varied`).toBeGreaterThanOrEqual(K <= 3 ? 2 : 8);
      expect(rhythm(notes), `${K}K rhythm unchanged`).toBe(before);
      const hz1 = hazards(notes, K, jackMs);
      expect(hz1.jacks, `${K}K no new fast jacks`).toBeLessThanOrEqual(hz0.jacks);
      expect(hz1.overlaps).toBe(0);
      for (const n of notes) { expect(n.column).toBeGreaterThanOrEqual(0); expect(n.column).toBeLessThan(K); }
      const after = measureRepetition(notes, opts(K));
      if (K >= 4) {
        expect(after.identicalBarRun, `${K}K identical run`).toBeLessThanOrEqual(2);
        expect(after.overRepeatBars, `${K}K loop left`).toBeLessThanOrEqual(rep.barsKept);
      }
    }
  });

  it('keeps hold notes clear of the next note in their lane', () => {
    const K = 4;
    // a hold on row 6 of every bar, released before row 7 (no other note in its lane until the next bar)
    const bar = [[0], [1], [2], [3], [0], [1], [2], [3]];
    const notes = chart(K, 10, () => bar, (_b, s) => (s === 5 ? undefined : undefined));
    for (const n of notes) if (Math.round((n.time % BAR) / STEP) === 4) n.endTime = n.time + STEP * 0.6;
    const before = rhythm(notes);
    varyRepetition(notes, { ...opts(K), jackMs: 110, seed: 9 });
    expect(rhythm(notes)).toBe(before);
    expect(hazards(notes, K, 110).overlaps).toBe(0);
  });

  it('leaves a chart without loops, 1K charts and bars outside the range alone', () => {
    const varied = chart(4, 8, (b) => [[b % 4], [(b + 1) % 4], [(b + 3) % 4], [(b + 2) % 4], [b % 2 ? 0 : 3], [1], [b % 3], [2]]);
    const cols = varied.map((n) => n.column);
    expect(varyRepetition(varied, { ...opts(4), jackMs: 110 }).barsVaried).toBe(0);
    expect(varied.map((n) => n.column)).toEqual(cols);

    const one = chart(1, 8, () => Array.from({ length: 8 }, () => [0]));
    expect(varyRepetition(one, { ...opts(1), jackMs: 110 }).barsVaried).toBe(0);

    const looped = chart(4, 12, () => streamBar(4));
    const keep = looped.filter((n) => n.time < 6 * BAR).map((n) => n.column);
    const rep = varyRepetition(looped, { ...opts(4), jackMs: 110, range: { lo: 6 * BAR, hi: Infinity } });
    expect(rep.barsVaried).toBeGreaterThan(0);
    expect(looped.filter((n) => n.time < 6 * BAR).map((n) => n.column)).toEqual(keep);
  });

  it('is deterministic for a seed', () => {
    const a = chart(7, 10, () => streamBar(7)), b = chart(7, 10, () => streamBar(7));
    varyRepetition(a, { ...opts(7), jackMs: 110, seed: 42 });
    varyRepetition(b, { ...opts(7), jackMs: 110, seed: 42 });
    expect(a.map((n) => n.column)).toEqual(b.map((n) => n.column));
  });

  it('has lane permutations for every key count (all of them up to 6K)', () => {
    expect(lanePermutations(1)).toHaveLength(0);
    expect(lanePermutations(2)).toHaveLength(1);
    expect(lanePermutations(4)).toHaveLength(23);
    for (const K of [7, 10, 11, 18]) {
      const ps = lanePermutations(K);
      expect(ps.length, `${K}K`).toBeGreaterThan(8);
      for (const p of ps) expect([...p].sort((x, y) => x - y)).toEqual([...Array(K).keys()]);
    }
  });
});

describe('motif reuse stops after a 4-bar phrase', () => {
  it('applyMotifSymmetry (Quick rules) no longer copies one bar over a whole steady passage', () => {
    for (const K of [4, 7, 12]) {
      const rows: PlannedRow[] = [];
      const cols: number[][] = [];
      const rnd = noise(K);
      for (let b = 0; b < 16; b++) {
        for (let s = 0; s < 8; s++) {
          rows.push({ t: b * BAR + s * STEP, size: 1, centroid: 0.5, beatFrac: (s % 2) * 0.5, beatIndex: b * 4 + Math.floor(s / 2) });
          cols.push([rnd(K)]);
        }
      }
      const rep = applyMotifSymmetry(rows, cols, { keys: K, barMs: BAR, offset: 0, jackLimit: 110, beamRefine: false });
      expect(rep.barsReused, `${K}K still reuses motifs`).toBeGreaterThan(0);
      const notes = sortNotes(rows.flatMap((r, i) => cols[i].map((c) => makeNote(r.t, c))));
      expect(measureRepetition(notes, opts(K)).longestLoopBars, `${K}K longest loop`).toBeLessThanOrEqual(4);
    }
  });

  it('applyChartMotifSymmetry (AI and sound-driven) does the same', () => {
    for (const K of [4, 7, 12]) {
      const rnd = noise(K + 100);
      const notes = chart(K, 16, () => Array.from({ length: 8 }, () => [rnd(K)]));
      expect(measureRepetition(notes, opts(K)).longestLoopBars).toBe(0);
      const res = applyChartMotifSymmetry(notes, { keys: K, barMs: BAR, offset: 0, jackMs: 110 });
      expect(res.barsReused).toBeGreaterThan(0);
      expect(measureRepetition(sortNotes(notes), opts(K)).longestLoopBars, `${K}K longest loop`).toBeLessThanOrEqual(4);
    }
  });
});

describe('AI post-processing and forced patterns', () => {
  const aiChart = (K: number, bars: number) => {
    const m = createBeatmap({ keys: K, bpm: 150, offset: 0 });
    m.notes = chart(K, bars, () => streamBar(K).map((r, s) => (s % 4 === 0 && K >= 4 ? [0, K - 1] : r)));
    return m;
  };

  it('a looping V32 chart comes out with the loop varied, rhythm and chords kept', () => {
    for (const K of [4, 7]) {
      const m = aiChart(K, 16);
      const before = rhythm(m.notes);
      const r = postprocessAiMap(writeOsu(m), { keys: K, stars: 4 });
      expect(r.loopBarsVaried, `${K}K`).toBeGreaterThan(0);
      expect(rhythm(r.map.notes)).toBe(before);
      const s = measureRepetition(r.map.notes, opts(K));
      expect(s.identicalBarRun, `${K}K identical run`).toBeLessThanOrEqual(2);
      expect(s.longestLoopBars, `${K}K longest loop`).toBeLessThanOrEqual(6);
    }
  });

  it('respects the switch and the expression/repetition tag', () => {
    const m = aiChart(4, 16);
    const off = postprocessAiMap(writeOsu(m), { keys: 4, stars: 4, varyLoops: false, alignMotifs: false });
    expect(off.loopBarsVaried).toBe(0);
    expect(measureRepetition(off.map.notes, opts(4)).identicalBarRun).toBe(16);
    const two = postprocessAiMap(writeOsu(m), { keys: 4, stars: 4, alignMotifs: false });
    const three = postprocessAiMap(writeOsu(m), { keys: 4, stars: 4, alignMotifs: false, requestedTags: ['expression/repetition'] });
    expect(three.loopBarsVaried).toBe(two.loopBarsVaried! - 1);
  });

  it('forced patterns do not loop either', () => {
    const m = aiChart(4, 16);
    const r = forcePatterns(m, { style: 'chordjack', seed: 5 });
    expect(measureRepetition(r.map.notes, opts(4)).overRepeatBars).toBe(0);
  });
});
