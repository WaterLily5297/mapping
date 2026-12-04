/**
 * The AI post-processing must not rewrite V32's chord sizes unless asked: 1.14 copied row note counts
 * between bars whose (coarse) audio looked alike, which trimmed a 7.3★ 4K chart to 4.0★.
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu, type Beatmap } from '../src/core/beatmap';
import type { AudioProfile } from '../src/automap/audiofeatures';
import { postprocessAiMap } from '../src/ai/postprocess';
import { aiBestOf, SEED_STEP } from '../src/ai/bestof';

/** a flat, loud song: every bar "sounds alike" */
function flatProfile(durationMs: number, bins = 80): AudioProfile {
  const v = (x: number) => new Array<number>(bins).fill(x);
  return {
    durationMs, bins, hasStereo: false,
    tracks: { subBass: v(0.5), lowMid: v(0.5), vocalMid: v(0.5), highAir: v(0.5), percussive: v(0.6), harmonic: v(0.5), pan: v(0), width: v(0), brightness: v(0.5), novelty: v(0.3), energy: v(0.6) },
    summary: {
      bandShare: { subBass: 0.25, lowMid: 0.25, vocalMid: 0.25, highAir: 0.25 },
      percussiveShare: 0.5, harmonicShare: 0.5, stereoWidth: 0, panBias: 0, brightness: 0.5, dynamicRangeDb: 6,
      subdivision: { halfBeat: 0.5, quarterBeat: 0.3, triplet: 0.1, fastBurst: 0.1, syncopation: 0.2, dominant: '1/2' },
    },
    sections: [],
  } as unknown as AudioProfile;
}

/** 16 bars at 120 BPM: the first bar is single taps, later bars build up to 2- and 3-note chords */
function buildUpChart(): string {
  const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
  const notes = [];
  for (let bar = 0; bar < 16; bar++) {
    for (let beat = 0; beat < 4; beat++) {
      const t = bar * 2000 + beat * 500;
      const size = bar === 0 ? 1 : 1 + ((bar + beat) % 3);
      for (let k = 0; k < size; k++) notes.push(makeNote(t, (beat + k + bar) % 4));
    }
  }
  m.notes = sortNotes(notes);
  return writeOsu(m);
}

describe('postprocessAiMap defaults', () => {
  const text = buildUpChart();
  const profile = flatProfile(32000);
  const count = (s: string) => s.split('[HitObjects]')[1].trim().split('\n').length;

  it('keeps every note and chord by default, and reports the step as off', () => {
    const p = postprocessAiMap(text, { keys: 4, stars: 4, audioProfile: profile, bpm: 120, varyLoops: false, alignMotifs: false });
    expect(p.map.notes.length).toBe(count(text));
    expect(p.removedOverlaps).toBe(0);
    expect(p.trace?.find((t) => t.step === 'sameAudioCounts')).toMatchObject({ status: 'skipped', detail: 'off (default)' });
  });

  it('still copies chord sizes when asked, and says how many notes it changed', () => {
    const p = postprocessAiMap(text, { keys: 4, stars: 4, audioProfile: profile, bpm: 120, varyLoops: false, alignMotifs: false, sameAudioCounts: true });
    const step = p.trace?.find((t) => t.step === 'sameAudioCounts');
    expect(step?.status).toBe('applied');
    expect(step!.changed).toBeGreaterThanOrEqual(count(text) - p.map.notes.length);
    expect(p.map.notes.length).toBeLessThan(count(text));
    expect(p.removedOverlaps).toBe(0);
  });
});

describe('select mode', () => {
  const notes = (map: Beatmap) => map.notes.map(({ time, column, endTime }) => [time, column, endTime ?? null]);
  const raw = createBeatmap({ keys: 7, bpm: 120, offset: 0 });
  raw.notes = [
    makeNote(100, 0), makeNote(100, 0), makeNote(150, 0), makeNote(500, 0, 700),
    makeNote(725, 2), makeNote(900, 4),
  ];
  const text = writeOsu(raw).replace(/^(\d+),192,900,1,0,/m, '$1,192,900,128,0,900:');

  it('keeps the base branch rewrite note list by default', () => {
    const actual = postprocessAiMap(text, { keys: 7 });
    expect(notes(actual.map)).toEqual([
      [100, 0, null], [150, 1, null], [500, 0, 725], [725, 2, null], [900, 4, null],
    ]);
    expect(actual).not.toHaveProperty('penalties');
    expect(writeOsu(actual.map)).toBe(writeOsu(postprocessAiMap(text, { keys: 7, mode: 'rewrite' }).map));
  });

  it('keeps note starts and columns, with only overlap and LN release fixes', () => {
    const selected = postprocessAiMap(text, { keys: 7, mode: 'select' });
    expect(notes(selected.map)).toEqual([
      [100, 0, null], [150, 0, null], [500, 0, 725], [725, 2, null], [900, 4, null],
    ]);
    expect(selected.removedOverlaps).toBe(1);
    expect(selected.lnReleasesAligned).toBe(1);
    expect(selected.fastJacksMoved).toBe(0);
    expect(selected.penalties?.fastJacks).toBe(1);
    expect(selected.trace?.find((t) => t.step === 'breakFastJacks')).toMatchObject({ status: 'measured', changed: 1 });
    expect(writeOsu(selected.map)).toBe(writeOsu(postprocessAiMap(text, { keys: 7, mode: 'select' }).map));
  });

  it('measures the exact rewrite counts and respects the same-audio opt-in', () => {
    const input = buildUpChart();
    const options = { keys: 4, stars: 4, audioProfile: flatProfile(32000), bpm: 120 };
    const rewrite = postprocessAiMap(input, { ...options, sameAudioCounts: true });
    const selected = postprocessAiMap(input, { ...options, mode: 'select', sameAudioCounts: true });
    const measured = selected.trace?.filter((step) => step.status === 'measured');
    expect(measured).toHaveLength(6);
    for (const step of measured ?? []) {
      expect(step.changed).toBe(rewrite.trace?.find((entry) => entry.step === step.step)?.changed);
    }
    expect(selected.penalties?.sameAudioCounts).toBeGreaterThan(0);
    expect(selected.map.notes).toEqual(postprocessAiMap(input, { ...options, mode: 'select' }).map.notes);
    expect(postprocessAiMap(input, { ...options, mode: 'select' }).penalties?.sameAudioCounts).toBe(0);
  });

  it('ranks by penalties per note and keeps the requested count even without audio analysis', async () => {
    const post = postprocessAiMap(text, { keys: 7, mode: 'select' });
    const seeds: number[] = [];
    const logs: string[] = [];
    const result = await aiBestOf(2, { audioPath: 'unused', keys: 7 }, 4, {
      mode: 'select', analyze: () => undefined, log: (line) => logs.push(line),
      start: ({ seed }) => {
        seeds.push(seed!);
        return { done: Promise.resolve({ osuText: String(seeds.length), log: [] }) };
      },
      post: (id) => ({ map: post.map, penalties: { ...post.penalties!, fastJacks: id === '1' ? 1 : 0 } }),
    });
    expect(seeds).toEqual([1, 1 + SEED_STEP]);
    expect(result.picked).toBe(1);
    expect(result.scores[1] - result.scores[0]).toBeCloseTo(1 / post.map.notes.length);
    expect(logs).toContain('warning: audio analysis unavailable; scoring candidates without audio quality terms');
    expect(logs).toContain('seed 1 (default)');
    expect(logs.some((line) => /chartQuality \d+\.\d+ \/ penalty 0\.200 \/ surprisal off \/ shape distance off/.test(line))).toBe(true);

    await aiBestOf(1, { audioPath: 'unused', keys: 7 }, 4, {
      analyze: () => undefined,
      log: () => { throw new Error('Rewrite mode should not log a default seed'); },
      start: ({ seed }) => {
        expect(seed).toBeUndefined();
        return { done: Promise.resolve({ osuText: text, log: [] }) };
      },
      post: (candidate) => postprocessAiMap(candidate, { keys: 7 }),
    });
  });

  it('calls the optional critic once with the original candidates, and keeps the rule score', async () => {
    const post = postprocessAiMap(text, { keys: 7, mode: 'select' });
    const inputs = ['original a', 'original b'];
    const batches: string[][] = [];
    const logs: string[] = [];
    const rank = async (mode: 'rewrite' | 'select', critic?: (osuTexts: string[]) => Promise<number[]>) => {
      let i = 0;
      return aiBestOf(2, { audioPath: 'unused', keys: 7, seed: 33 }, 4, {
        mode, critic, shapeDistance: true, analyze: () => undefined, log: (line) => logs.push(line),
        start: () => ({ done: Promise.resolve({ osuText: inputs[i++], log: [] }) }),
        post: (candidate) => ({ map: post.map, penalties: { ...post.penalties!, fastJacks: candidate === inputs[0] ? 1 : 0 } }),
      });
    };
    const base = await rank('select');
    const score = async (candidates: string[]) => { batches.push(candidates); return [0.1, 0.8]; };
    const result = await rank('select', score);
    await rank('rewrite', score);
    expect(base.picked).toBe(1);
    expect(result.picked).toBe(0);
    expect(result.scores[0]).toBeCloseTo(base.scores[0] - 0.1);
    expect(result.scores[1]).toBeCloseTo(base.scores[1] - 0.8);
    expect(batches).toEqual([inputs]);
    expect(logs.some((line) => /chartQuality .* \/ penalty .* \/ surprisal 0\.100 \/ shape distance \d+\.\d+/.test(line))).toBe(true);
  });
});
