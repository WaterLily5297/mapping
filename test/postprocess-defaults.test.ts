/**
 * The AI post-processing must not rewrite V32's chord sizes unless asked: 1.14 copied row note counts
 * between bars whose (coarse) audio looked alike, which trimmed a 7.3★ 4K chart to 4.0★.
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu } from '../src/core/beatmap';
import type { AudioProfile } from '../src/automap/audiofeatures';
import { postprocessAiMap } from '../src/ai/postprocess';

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
