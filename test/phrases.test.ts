import { describe, it, expect } from 'vitest';
import { analyze } from '../src/automap/analysis';
import { detectTiming } from '../src/automap/tempomap';
import { estimateMeter } from '../src/automap/meter';
import { analyzePhrases, barsOf, otsu } from '../src/automap/phrases';
import { beatAt, timeAtBeat, carryOver } from '../src/tools/phrasecopy';
import { createBeatmap, makeNote, getKeys, type Beatmap, type TimingPoint } from '../src/core/beatmap';

const SR = 22050;
/** a 4/4 song from bar patterns: kick/snare positions (1/4 beats) and a chord root per beat */
function song(structure: string, bpm = 128, first = 0.5): Float32Array {
  const P: Record<string, { kick: number[]; snare: number[]; root: number[] }> = {
    A: { kick: [0, 6, 8], snare: [4, 12], root: [110, 110, 146.8, 130.8] },
    B: { kick: [0, 3, 10], snare: [4, 12, 14], root: [98, 123.5, 98, 87.3] },
    C: { kick: [0, 8], snare: [4, 7, 12], root: [164.8, 146.8, 130.8, 123.5] },
    X: { kick: [0, 2, 8, 11], snare: [4, 12], root: [174.6, 174.6, 196, 196] },
  };
  const beat = 60 / bpm, bars = structure.length, out = new Float32Array(Math.ceil((first + bars * 4 * beat + 1) * SR));
  let seed = 5; const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  [...structure].forEach((p, b) => {
    const bt = first + b * 4 * beat, pat = P[p];
    for (let s = 0; s < 16; s++) {
      const t0 = Math.floor((bt + (s * beat) / 4) * SR);
      if (pat.kick.includes(s)) for (let i = 0; i < 0.2 * SR; i++) out[t0 + i] += Math.sin(2 * Math.PI * (55 + 70 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 20) * 0.8;
      if (pat.snare.includes(s)) for (let i = 0; i < 0.12 * SR; i++) out[t0 + i] += noise() * Math.exp(-i / SR * 28) * 0.35;
      if (s % 2 === 0) for (let i = 0; i < 0.03 * SR; i++) out[t0 + i] += noise() * 0.1 * Math.exp(-i / SR * 90);
    }
    for (let k = 0; k < 4; k++) {
      const t0 = Math.floor((bt + k * beat) * SR), r = pat.root[k];
      for (let i = 0; i < beat * SR * 0.95; i++) { const e = Math.exp(-i / SR * 2); out[t0 + i] += 0.08 * e * (Math.sin(2 * Math.PI * r * i / SR) + Math.sin(2 * Math.PI * r * 1.26 * i / SR) + Math.sin(2 * Math.PI * r * 1.5 * i / SR)); }
    }
  });
  return out;
}

describe('recurring phrases', () => {
  it('finds A, its exact repeat and its changed repeat, and marks the changed bar', () => {
    const pcm = song('AAAABBBBAAAACCCCAAXA'), a = analyze(pcm, SR);
    const [line] = detectTiming(a);
    const m = estimateMeter(a, line.time, line.beatLength, 0, a.durationMs)!;
    const r = analyzePhrases(a, pcm, SR, [{ time: m.downbeat, beatLength: line.beatLength, meter: 4 }]);
    expect(r.families).toHaveLength(1);
    const [first, same, changed] = r.families[0].occurrences;
    expect([first.bar, same.bar, changed.bar]).toEqual([0, 8, 16]);
    expect(same.kind).toBe('same');
    expect(changed.kind).toBe('changed');
    // bar 18 is the changed one: the lowest of the four
    expect(changed.perBar.indexOf(Math.min(...changed.perBar))).toBe(2);
  });
  it('finds nothing in a song without repeats', () => {
    const pcm = song('AAAABBBBCCCC'), a = analyze(pcm, SR);
    const [line] = detectTiming(a);
    const m = estimateMeter(a, line.time, line.beatLength, 0, a.durationMs)!;
    // AAAA repeats only within 4 bars (a loop, not a phrase repeat at least 4 bars later)
    expect(analyzePhrases(a, pcm, SR, [{ time: m.downbeat, beatLength: line.beatLength, meter: 4 }]).families).toHaveLength(0);
  });
  it('handles a first bar that starts before 0 ms (a pickup before the first red line)', () => {
    const pcm = song('AAAABBBBAAAA'), a = analyze(pcm, SR);
    // charts can start their first red line at a negative time: its first bar starts before the audio
    const r = analyzePhrases(a, pcm, SR, [{ time: 500 - 4 * 60000 / 128, beatLength: 60000 / 128, meter: 4 }]);
    expect(r.bars[0].t0).toBeLessThan(0);
    expect(r.bars.length).toBeGreaterThan(10);
  });
  it('lays out bars across tempo and meter changes', () => {
    const bars = barsOf([{ time: 1000, beatLength: 500, meter: 4 }, { time: 9000, beatLength: 400, meter: 3 }], 15000);
    expect(bars[0].t0).toBe(1000); // a whole bar does not fit before the first red line, so bars start on it
    expect(bars.filter((b) => b.meter === 4).every((b) => b.t1 - b.t0 === 2000 || b.t1 === 9000)).toBe(true);
    expect(bars.filter((b) => b.meter === 3).map((b) => b.t0)).toEqual([9000, 10200, 11400, 12600, 13800]);
  });
  it('splits similarities where the two groups separate', () => {
    expect(otsu([0.4, 0.42, 0.45, 0.43, 0.95, 0.97, 0.96])).toBeGreaterThan(0.45);
    expect(otsu([0.4, 0.42, 0.45, 0.43, 0.95, 0.97, 0.96])).toBeLessThan(0.95);
  });
});

describe('carrying a phrase over', () => {
  const red = (time: number, bpm: number): TimingPoint => ({ time, beatLength: 60000 / bpm, meter: 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 });
  /** 120 BPM from 0 (bars of 2000 ms) and 150 BPM from 16000 (bars of 1600 ms) */
  function chart(keys: number): Beatmap {
    const m = createBeatmap({ keys, bpm: 120, offset: 0 });
    m.timingPoints = [red(0, 120), { ...red(8000, 120), beatLength: -100 / 1.5, uninherited: false }, red(16000, 150)];
    const last = keys - 1;
    // the phrase: bars 1-2 (2000-6000 ms), a 1/2 beat hold crossing into bar 2
    m.notes = [makeNote(2000, 0), makeNote(2250, last), makeNote(2500, Math.min(1, last)), makeNote(3000, 0, 4500), makeNote(4000, last), makeNote(5500, 0)];
    // other content: before, and in the target area (16000 + ...)
    m.notes.push(makeNote(500, last), makeNote(16000, 0), makeNote(19000, last, 21000), makeNote(25000, 0));
    return m;
  }
  it('maps beat by beat onto a repeat at another tempo, holds keeping their length in beats', () => {
    const m = chart(4);
    expect(timeAtBeat([{ time: 0, beatLength: 500 }, { time: 16000, beatLength: 400 }], beatAt([{ time: 0, beatLength: 500 }, { time: 16000, beatLength: 400 }], 17600))).toBeCloseTo(17600, 6);
    // phrase A = bars 1-2 (2000-6000); target = 2 bars of 150 BPM from 16000 (16000-19200)
    const r = carryOver(m, { t0: 2000, t1: 6000 }, { t0: 16000, t1: 19200 });
    const inB = r.map.notes.filter((n) => n.time >= 16000 && n.time < 19200);
    // 2000->16000, 2250 (1/2 beat)->16200, 2500->16400, 3000 (2 beats)->16800 hold 3 beats ->18000, 4000->17600, 5500->18800
    expect(inB.map((n) => [n.time, n.column, n.endTime ?? null])).toEqual([[16000, 0, null], [16200, 3, null], [16400, 1, null], [16800, 0, 18000], [17600, 3, null], [18800, 0, null], [19000, 3, 21000]]); // the last: the chart's own hold crossing the target's end stays
    // outside notes and the hold starting at 19000 (after the target) untouched; SV kept
    for (const n of [makeNote(500, 3), makeNote(19000, 3, 21000), makeNote(25000, 0)]) expect(r.map.notes).toContainEqual(n);
    expect(r.map.timingPoints).toEqual(m.timingPoints);
    expect(r.removed).toBe(1); // the 16000 note in the target was replaced (by the copy's first note)
  });
  it('mirrors, keeps existing notes when asked, and respects holds crossing into the target', () => {
    const m = chart(4);
    m.notes.push(makeNote(15000, 3, 17000)); // a hold from before the target into it, column 3
    const r = carryOver(m, { t0: 2000, t1: 6000 }, { t0: 16000, t1: 19200 }, { keepExisting: true, mirror: true });
    expect(r.map.notes).toContainEqual(makeNote(16000, 0)); // kept (existing)
    expect(r.map.notes).toContainEqual(makeNote(15000, 3, 17000));
    // mirrored copy of 2000/col 0 is 16000/col 3: column 3 is held there, so it is dropped
    expect(r.map.notes.some((n) => n.time === 16000 && n.column === 3)).toBe(false);
    expect(r.dropped).toBeGreaterThan(0);
    // mirrored 2250/col 3 -> 16200/col 0: free -> placed
    expect(r.map.notes).toContainEqual(makeNote(16200, 0));
  });
  it('works from 1K to 18K', () => {
    for (const k of [1, 4, 7, 18]) {
      const r = carryOver(chart(k), { t0: 2000, t1: 6000 }, { t0: 16000, t1: 19200 }, { mirror: k > 1 });
      expect(getKeys(r.map)).toBe(k);
      expect(r.map.notes.every((n) => n.column >= 0 && n.column < k)).toBe(true);
      expect(r.copied).toBe(6);
    }
  });
});

describe('adapting a copy to a changed repeat', () => {
  it('leaves the bars that sound different alone, and holds stop before them', () => {
    const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    m.notes = [makeNote(0, 0), makeNote(1500, 1, 2600), makeNote(2000, 2), makeNote(4000, 3), makeNote(6000, 0)];
    m.notes.push(makeNote(10500, 3)); // already charted in the changed bar of the target
    // phrase = bars 0-3 (0-8000), target = bars 4-7 (8000-16000); its bar 2 (10000-12000) differs
    const r = carryOver(m, { t0: 0, t1: 8000 }, { t0: 8000, t1: 16000 }, { keepExisting: false, skip: [{ t0: 10000, t1: 12000 }] });
    const target = r.map.notes.filter((n) => n.time >= 8000 && n.time < 16000).map((n) => [n.time, n.column, n.endTime ?? null]);
    // 0->8000, 1500 hold to 2600 -> 9500 cut before the skipped bar (9999), 2000->10000 skipped, 4000->12000, 6000->14000
    expect(target).toEqual([[8000, 0, null], [9500, 1, 9999], [10500, 3, null], [12000, 3, null], [14000, 0, null]]);
  });
});

describe('adapting a copy to sounds the repeat adds', () => {
  it('finds onsets the first passage does not have and gives each a note in a free column', async () => {
    const { extraSounds } = await import('../src/tools/phrasecopy');
    const reds = [{ time: 0, beatLength: 500 }];
    // first passage: onsets on beats 0-3 (0-2000); repeat (2000-4000): the same plus beat 1.5 (2750)
    const on = (t: number, s = 1) => ({ time: t, strength: s });
    const onsets = [0, 500, 1000, 1500, 2000, 2500, 2750, 3000, 3500].map((t) => on(t));
    const extra = extraSounds(onsets, reds, { t0: 0, t1: 2000 }, { t0: 2000, t1: 4000 }, (t) => Math.round(t / 125) * 125);
    expect(extra).toEqual([2750]);
    const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    m.notes = [makeNote(0, 0), makeNote(500, 1), makeNote(1000, 2), makeNote(1500, 3)];
    const r = carryOver(m, { t0: 0, t1: 2000 }, { t0: 2000, t1: 4000 }, { extra });
    expect(r.extraAdded).toBe(1);
    const added = r.map.notes.find((n) => n.time === 2750)!;
    // beats 2500 (col 1) and 3000 (col 2) are next to it: a column away from both
    expect([0, 3]).toContain(added.column);
  });
});
