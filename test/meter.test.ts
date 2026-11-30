import { describe, it, expect } from 'vitest';
import { analyze } from '../src/automap/analysis';
import { estimateMeter, annotateMeters } from '../src/automap/meter';
import { checkTiming, flaggedSpans } from '../src/automap/timingcheck';
import { detectTiming } from '../src/automap/tempomap';
import { applyTimingProposal, chartRedLines } from '../src/tools/timingedit';
import { createBeatmap, makeNote, type TimingPoint } from '../src/core/beatmap';

const SR = 22050;
/**
 * A bar-structured song: a kick and a bass note that changes every bar on the downbeat, a snare on the
 * other beats, hats between. `pickup` beats come before the first downbeat (a song that starts on beat 4).
 */
function song(seconds: number, bpm: number, meter: number, pickup = 0, first = 0.5): { pcm: Float32Array; downbeat: number; beat: number } {
  const out = new Float32Array(seconds * SR), beat = 60 / bpm;
  let seed = 3;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const notes = [55, 73.4, 65.4, 49];
  for (let k = 0; first + k * beat < seconds - 0.5; k++) {
    const t = first + k * beat, s0 = Math.floor(t * SR), pos = ((k - pickup) % meter + meter) % meter, bar = Math.floor((k - pickup) / meter);
    if (pos === 0) {
      // kick + a new bass note held for the bar
      for (let i = 0; i < 0.25 * SR && s0 + i < out.length; i++) out[s0 + i] += Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 20) * 0.9;
      const f = notes[((bar % 4) + 4) % 4] * 2;
      for (let i = 0; i < meter * beat * SR * 0.95 && s0 + i < out.length; i++) out[s0 + i] += Math.sin(2 * Math.PI * f * i / SR) * 0.25 * Math.exp(-i / SR * 0.8);
    } else {
      for (let i = 0; i < 0.12 * SR && s0 + i < out.length; i++) out[s0 + i] += noise() * Math.exp(-i / SR * 30) * 0.35;
    }
    const h = Math.floor((t + beat / 2) * SR);
    for (let i = 0; i < 0.03 * SR && h + i < out.length; i++) out[h + i] += noise() * 0.12 * Math.exp(-i / SR * 90);
  }
  return { pcm: out, downbeat: (first + pickup * beat) * 1000, beat: beat * 1000 };
}

/** the detected downbeat lands on a bar line of the true bars (within a quarter beat) */
const onBar = (t: number, downbeat: number, beat: number, meter: number) => {
  const bar = beat * meter, ph = (((t - downbeat) % bar) + bar) % bar;
  return Math.min(ph, bar - ph) < beat / 4;
};

describe('meter and downbeats', () => {
  for (const [meter, pickup] of [[4, 0], [4, 3], [3, 0], [3, 2]] as const) {
    it(`${meter}/4 with ${pickup} pickup beats: meter and bar start`, () => {
      const s = song(40, 128, meter, pickup);
      const a = analyze(s.pcm, SR);
      const [line] = detectTiming(a);
      const m = estimateMeter(a, line.time, line.beatLength, 0, a.durationMs)!;
      expect(m.meter).toBe(meter);
      expect(onBar(m.downbeat, s.downbeat - 25, s.beat, meter)).toBe(true); // ranked-style timing sits ~25 ms early
    });
  }
  it('too short a section is not guessed', () => {
    const s = song(8, 128, 4);
    const a = analyze(s.pcm, SR);
    expect(estimateMeter(a, 475, 60000 / 128, 0, a.durationMs)).toBeNull();
  });
  it('applying the detected meter moves only the first red line, by whole beats, onto a bar start', () => {
    const s = song(40, 128, 3, 2);
    const a = analyze(s.pcm, SR);
    const lines = annotateMeters(a, detectTiming(a));
    const m = createBeatmap({ keys: 4, bpm: 128, offset: 0 });
    m.timingPoints = [{ time: 0, beatLength: 60000 / 128, meter: 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 } as TimingPoint];
    m.notes = [makeNote(1000, 0)];
    const kept = chartRedLines(applyTimingProposal(m, lines));
    expect(kept[0].meter).toBe(4); // default: the chart's meter stays
    const r = chartRedLines(applyTimingProposal(m, lines, { detected: true }))[0];
    expect(r.meter).toBe(3);
    // the same grid (whole beats from the detected line) with the bar lines on the music's bars
    const k = (r.time - lines[0].time) / lines[0].beatLength;
    expect(Math.abs(k - Math.round(k))).toBeLessThan(0.01);
    expect(onBar(r.time, s.downbeat - 25, s.beat, 3)).toBe(true);
    expect(applyTimingProposal(m, lines, { detected: true }).notes).toEqual(m.notes);
  });
});

describe('grid check', () => {
  const s = song(70, 140, 4);
  const a = analyze(s.pcm, SR);
  const detected = detectTiming(a);
  it('the detected grid fits: most strong hits on it, no offset, nothing flagged', () => {
    const c = checkTiming(a, detected);
    expect(c.onGrid).toBeGreaterThan(0.85);
    expect(Math.abs(c.offsetMs)).toBeLessThan(8);
    expect(flaggedSpans(c)).toHaveLength(0);
  });
  it('red lines 30 ms early are flagged as the music being later than the grid', () => {
    const c = checkTiming(a, detected.map((l) => ({ ...l, time: l.time - 30 })));
    const spans = flaggedSpans(c);
    expect(c.offsetMs).toBeGreaterThan(20);
    expect(spans.length).toBeGreaterThan(0);
    expect(spans[0].verdict).toMatch(/later than the grid/);
  });
  it('a wrong tempo is flagged as the beat moving against the grid', () => {
    const c = checkTiming(a, [{ time: detected[0].time, beatLength: 60000 / 138 }]);
    expect(c.onGrid).toBeLessThan(0.7);
    expect(flaggedSpans(c).some((x) => /moves against the grid|on the grid/.test(x.verdict))).toBe(true);
  });
});
