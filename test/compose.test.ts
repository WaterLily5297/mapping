import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, type TimingPoint } from '../src/core/beatmap';
import { feelOf } from '../src/analysis/feel';
import { densePreviewSections } from '../src/analysis/previewdensity';
import { SYNC_LEAD_MS } from '../src/automap/sounddriven';
import { setSvAt, svRamp, svPoints, removeSvIn, svCurve } from '../src/tools/sv';
import { svAt } from '../src/core/timing';

const red = (time: number, bpm: number): TimingPoint => ({ time, beatLength: 60000 / bpm, meter: 4, sampleSet: 1, sampleIndex: 0, volume: 60, uninherited: true, effects: 0 });

describe('feel of a chart', () => {
  it('measures gaps, chords, hands, transitions, jacks and load', () => {
    const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    m.notes = [makeNote(0, 0), makeNote(100, 1), makeNote(200, 2), makeNote(300, 3), makeNote(400, 3), makeNote(500, 0), makeNote(500, 3), makeNote(1200, 1, 1800)];
    const f = feelOf(m);
    expect(f.notes).toBe(8);
    expect(f.rows).toBe(7);
    expect(f.minRowGapMs).toBe(100);
    expect(f.minLaneRepeatMs).toBe(100); // lane 3 at 300 and 400
    expect(f.chordShare).toBeCloseTo(1 / 7);
    expect(f.hands.left).toBeCloseTo(4 / 8);
    expect(f.transitions[0][1]).toBe(1);
    expect(f.transitions[2][3]).toBe(1);
    expect(f.jacks).toBe(2); // 300->400 in lane 3, 400->500 (lane 3 again in the chord)
    expect(f.holds).toBe(1);
    expect(f.maxNps).toBe(7);
  });
  it('odd key counts count the middle lane on its own; a range limits it', () => {
    const m = createBeatmap({ keys: 7, bpm: 120, offset: 0 });
    m.notes = [makeNote(0, 3), makeNote(100, 0), makeNote(200, 6), makeNote(5000, 3)];
    const f = feelOf(m, 0, 1000);
    expect(f.notes).toBe(3);
    expect(f.hands).toEqual({ left: 1 / 3, right: 1 / 3, middle: 1 / 3 });
  });
});

describe('preview density', () => {
  it('merges busy seconds on the acoustic timeline and clips them to the preview range', () => {
    const notes = [450, ...Array.from({ length: 13 }, (_, i) => 1000 + i * 50), 2500]
      .map((time, i) => makeNote(time + SYNC_LEAD_MS, i % 4));
    expect(densePreviewSections(notes, { lo: 500, hi: 1900 }, 4, 3.5)).toEqual([{ t0: 1000, t1: 1900, peak: 13 }]);
    expect(densePreviewSections(notes, { lo: 500, hi: 1400 }, 4, 3.5)).toEqual([]);
  });
});

describe('scroll velocity edits', () => {
  const base = () => { const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 }); m.timingPoints = [red(0, 120)]; m.notes = [makeNote(1000, 0)]; return m; };
  it('sets, ramps and removes green lines; red lines and notes stay', () => {
    let m = setSvAt(base(), 2000, 1.5);
    expect(svAt(m, 2500)).toBeCloseTo(1.5);
    m = svRamp(m, 4000, 6000, 1, 2, 1);
    const pts = svPoints(m).filter((p) => p.time >= 4000 && p.time <= 6000);
    expect(pts.map((p) => p.time)).toEqual([4000, 4500, 5000, 5500, 6000]);
    expect(svAt(m, 5000)).toBeCloseTo(1.5);
    expect(svAt(m, 6100)).toBeCloseTo(1.5); // back to what was in force after the ramp
    expect(m.timingPoints.filter((p) => p.uninherited)).toEqual([red(0, 120)]);
    expect(m.notes).toEqual(base().notes);
    expect(svCurve(m, 0, 7000).length).toBeGreaterThan(5);
    m = removeSvIn(m, 3000, 7000);
    expect(svPoints(m).map((p) => p.time)).toEqual([2000]);
  });
});

describe('song sections and priority suggestions', async () => {
  const { analyze } = await import('../src/automap/analysis');
  const { songSections, suggestPriority } = await import('../src/automap/songmap');
  const { detectAttacks } = await import('../src/automap/attacks');
  const SR = 22050, bpm = 120, beat = 0.5;
  // 64 s: quiet intro (pad), verse (kick + hat), loud chorus (kick, snare, hats, bass), break (pad), chorus again
  const out = new Float32Array(64 * SR);
  let seed = 9; const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const kick = (t: number, a: number) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.2 * SR; i++) out[s0 + i] += a * Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 18); };
  const hatAt = (t: number, a: number) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.05 * SR; i++) out[s0 + i] += a * noise() * Math.exp(-i / SR * 70); };
  const pad = (t0: number, t1: number, a: number) => { for (let i = Math.round(t0 * SR); i < t1 * SR; i++) out[i] += a * Math.sin(2 * Math.PI * 220 * i / SR) * 0.5 + a * Math.sin(2 * Math.PI * 277 * i / SR) * 0.4; };
  pad(0, 16, 0.08); pad(40, 48, 0.08);
  for (let t = 16; t < 64; t += beat) {
    if (t >= 40 && t < 48) continue;
    const chorus = (t >= 24 && t < 40) || t >= 48;
    kick(t, chorus ? 0.8 : 0.4);
    hatAt(t + beat / 2, chorus ? 0.35 : 0.15);
    if (chorus) { hatAt(t + beat / 4, 0.25); hatAt(t + (3 * beat) / 4, 0.25); }
  }
  const a = analyze(out, SR);
  const secs = songSections(a, bpm, 0, 64000, 4);
  it('names the parts by energy and order, and alike parts share a letter', () => {
    const at = (t: number) => secs.find((s) => t >= s.t0 && t < s.t1)!;
    expect(at(4000).name).toBe('Intro');
    expect(['Chorus', 'Drop']).toContain(at(30000).name);
    expect(at(44000).name).toBe('Break');
    expect(at(55000).letter[0]).toBe(at(30000).letter[0]);
  });
  it('suggests priority where the energy jumps, with a focus', () => {
    const marks = suggestPriority(secs, detectAttacks(out, SR), 500);
    expect(marks.some((m) => Math.abs(m.t0 - 24000) < 2500 && m.focus === 'drums')).toBe(true);
  });
});

describe('judging and replays', async () => {
  const { judge, errorGrid, windows } = await import('../src/tools/judge');
  const { parseOsr, lzmaDecoder } = await import('../src/tools/osr');
  const notes = [makeNote(1000, 0), makeNote(1500, 1), makeNote(2000, 2, 2600), makeNote(3000, 3), makeNote(3500, 0)];
  it('judges presses by OD windows, hold releases, misses, and builds the heatmap', () => {
    const ev = [
      { time: 1005, lane: 0, down: true }, { time: 1050, lane: 0, down: false },
      { time: 1470, lane: 1, down: true }, { time: 1500, lane: 1, down: false },
      { time: 2010, lane: 2, down: true }, { time: 2580, lane: 2, down: false },
      { time: 3300, lane: 3, down: true }, // too late: a miss, and the press does nothing
    ];
    const r = judge(notes, ev, 8);
    expect(r.results.map((x) => x.judgement)).toEqual(['MAX', '300', 'MAX', 'miss', 'miss']);
    expect(r.results[1].error).toBe(-30);
    expect(r.results[2].releaseError).toBe(-20);
    expect(windows(8)['300']).toBe(40);
    expect(r.counts.miss).toBe(2);
    expect(r.meanError).toBeCloseTo((5 - 30 + 10) / 3);
    const g = errorGrid(r.results, 4, 0, 4000, 4);
    expect(g[0][1]).toBe(5);
    expect(Number.isNaN(g[3][3])).toBe(true);
  });
  it('judges live one event at a time with the same results as judging the whole run', async () => {
    const { LiveJudge } = await import('../src/tools/judge');
    const ev = [
      { time: 1005, lane: 0, down: true }, { time: 1050, lane: 0, down: false },
      { time: 1470, lane: 1, down: true }, { time: 1500, lane: 1, down: false },
      { time: 2010, lane: 2, down: true }, { time: 2580, lane: 2, down: false },
      { time: 3300, lane: 3, down: true },
    ];
    const live = new LiveJudge(notes, 8);
    const seen: string[] = [];
    // frames between the presses, as the editor's draw loop advances the clock
    for (let t = 0, i = 0; t <= 4000; t += 16) {
      while (i < ev.length && ev[i].time <= t) seen.push(...live.feed(ev[i++]).map((r) => `${r.time}:${r.judgement}`));
      seen.push(...live.advance(t).map((r) => `${r.time}:${r.judgement}`));
      if (t === 2304) expect(live.heldIn(2)).toBe(notes[2]);
    }
    expect(seen).toEqual(['1000:MAX', '1500:300', '2000:MAX', '3000:miss', '3500:miss']);
    expect(live.heldIn(2)).toBeUndefined();
    expect(live.resultOf(notes[3])?.judgement).toBe('miss');
    expect(live.finish()).toEqual(judge(notes, ev, 8));
    // a run stopped at 3200 never reached the note at 3500, so it is left out
    const stopped = new LiveJudge(notes, 8);
    for (const e of ev.filter((x) => x.time <= 3200)) stopped.feed(e);
    expect(stopped.finish(3200).results.map((x) => x.time)).toEqual([1000, 1500, 2000, 3000]);
  });
  it('reads an osu!mania replay: header and key presses', async () => {
    // build a small .osr: mode 3, frames pressing lane 0 at 1000 ms and lane 1 at 1500 ms
    const frames = '0|0|0|0,1000|1|0|0,50|0|0|0,450|2|0|0,40|0|0|0,-12345|0|0|0';
    const holder: Record<string, unknown> = {};
    const { readFileSync } = await import('node:fs');
    new Function(readFileSync('node_modules/lzma/src/lzma-c-min.js', 'utf8')).call(holder);
    const comp = (holder.LZMA as { compress(s: string, mode: number): number[] }).compress(frames, 1);
    const enc = new TextEncoder();
    const s = (x: string) => { const b = enc.encode(x); return [0x0b, b.length, ...b]; };
    const i16 = (v: number) => [v & 255, v >> 8], i32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
    const bytes = Uint8Array.from([3, ...i32(20240101), ...s('abc'), ...s('player'), ...s('h'), ...i16(2), ...i16(0), ...i16(0), ...i16(0), ...i16(0), ...i16(0), ...i32(1000), ...i16(2), 1, ...i32(0), 0, ...new Array(8).fill(0), ...i32(comp.length), ...comp.map((b) => b & 255), ...new Array(8).fill(0)]);
    const rep = parseOsr(bytes, 4);
    expect(rep.player).toBe('player');
    expect(rep.events).toEqual([{ time: 1000, lane: 0, down: true }, { time: 1050, lane: 0, down: false }, { time: 1500, lane: 1, down: true }, { time: 1540, lane: 1, down: false }]);
    expect(lzmaDecoder()).toBeTruthy();
  });
});
