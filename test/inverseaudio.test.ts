/**
 * Tests for implicit chart-to-audio inverse reconstruction & multi-band salience scoring (1K–18K).
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes } from '../src/core/beatmap';
import type { AudioProfile } from '../src/automap/audiofeatures';
import {
  inverseSalienceTimeline,
  scoreInverseAudioFit,
  synthesizeChartEnvelopes,
} from '../src/automap/inverseaudio';
import { accentFromProfile } from '../src/ai/accent';

function makeProfile(bins = 100, durationMs = 10000): AudioProfile {
  // Active beats at 0..4s (loud chorus) and 6..9s (loud chorus), quiet break at 4..6s and 9..10s
  const percussive = new Array<number>(bins).fill(0.04);
  const energy = new Array<number>(bins).fill(0.05);
  const harmonic = new Array<number>(bins).fill(0.04);
  const vocalMid = new Array<number>(bins).fill(0.04);
  const subBass = new Array<number>(bins).fill(0.04);
  const novelty = new Array<number>(bins).fill(0.04);
  const zeros = new Array<number>(bins).fill(0);

  for (let i = 0; i < bins; i++) {
    const t = (i / bins) * durationMs;
    const loud = (t >= 200 && t < 3800) || (t >= 6200 && t < 8800);
    if (loud) {
      energy[i] = 0.82;
      harmonic[i] = 0.72;
      vocalMid[i] = 0.65;
      subBass[i] = i % 4 === 0 ? 0.85 : 0.35;
      percussive[i] = i % 4 === 0 ? 0.92 : 0.25;
      novelty[i] = i % 4 === 0 ? 0.75 : 0.15;
    }
  }

  return {
    durationMs,
    bins,
    hasStereo: false,
    tracks: {
      subBass, lowMid: zeros, vocalMid, highAir: zeros,
      percussive, harmonic, pan: zeros, width: zeros, brightness: zeros, novelty, energy,
    },
    summary: {
      bandShare: { subBass: 0.25, lowMid: 0.2, vocalMid: 0.35, highAir: 0.2 },
      percussiveShare: 0.45,
      harmonicShare: 0.55,
      stereoWidth: 0,
      panBias: 0,
      brightness: 0.5,
      dynamicRangeDb: 18,
      subdivision: { halfBeat: 0.5, quarterBeat: 0.3, triplet: 0.1, fastBurst: 0.1, syncopation: 0.2, dominant: '1/2' },
    },
    sections: [],
  };
}

describe('implicit inverse audio reconstruction (1K–18K)', () => {
  it('scores an audio-aligned chart substantially higher than a ghost-stuffed chart across 4K, 7K, 14K', () => {
    const profile = makeProfile();
    for (const K of [4, 7, 14]) {
      // Aligned chart: notes only during the loud 0.2..3.8s and 6.2..8.8s regions, chords on downbeats
      const good = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const goodNotes = [];
      for (let t = 400; t < 3800; t += 200) {
        goodNotes.push(makeNote(t, (t / 200) % K));
        if (t % 400 === 0 && K >= 2) goodNotes.push(makeNote(t, ((t / 200) + Math.floor(K / 2)) % K));
      }
      for (let t = 6400; t < 8800; t += 200) {
        goodNotes.push(makeNote(t, (t / 200) % K));
        if (t % 400 === 0 && K >= 2) goodNotes.push(makeNote(t, ((t / 200) + Math.floor(K / 2)) % K));
      }
      good.notes = sortNotes(goodNotes);

      // Misaligned chart: stuffs dense notes right inside the silent 4.0..6.0s and 9.0..9.8s breaks
      const bad = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const badNotes = [];
      for (let t = 4100; t < 5900; t += 150) badNotes.push(makeNote(t, (t / 150) % K));
      for (let t = 9050; t < 9900; t += 150) badNotes.push(makeNote(t, (t / 150) % K));
      bad.notes = sortNotes(badNotes);

      const gFit = scoreInverseAudioFit(good, profile);
      const bFit = scoreInverseAudioFit(bad, profile);
      expect(gFit.score).toBeGreaterThan(bFit.score + 20);
      expect(gFit.ghostPenalty).toBeLessThan(0.15);
      expect(bFit.ghostPenalty).toBeGreaterThan(0.75);
      expect(gFit.contrastAlignment).toBeGreaterThan(bFit.contrastAlignment);
    }
  });

  it('distinguishes LNs held on genuine harmonic sustain vs LNs held over silent valleys', () => {
    const profile = makeProfile();
    const goodLn = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    goodLn.notes = sortNotes([
      makeNote(400, 0, 1800),
      makeNote(2000, 2, 3400),
      makeNote(6400, 1, 8200),
    ]);

    const badLn = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    badLn.notes = sortNotes([
      makeNote(4000, 0, 5900),
      makeNote(4200, 2, 5800),
      makeNote(9000, 1, 9900),
    ]);

    const gFit = scoreInverseAudioFit(goodLn, profile);
    const bFit = scoreInverseAudioFit(badLn, profile);
    expect(gFit.sustainSync).toBeGreaterThan(bFit.sustainSync + 0.4);
  });

  it('synthesizes normalized envelopes and multi-band salience peaks cleanly', () => {
    const profile = makeProfile();
    const sal = inverseSalienceTimeline(profile);
    expect(sal.length).toBe(profile.bins);
    expect(Math.max(...sal)).toBeCloseTo(1, 5);
    const acc = accentFromProfile(profile)!;
    expect(acc(800)).toBeGreaterThan(acc(5000) * 3);

    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    map.notes = [makeNote(400, 0, 1200), makeNote(400, 2)];
    const env = synthesizeChartEnvelopes(map, 50, 5000);
    expect(env.bins).toBe(50);
    expect(Math.max(...env.attack)).toBeCloseTo(1, 5);
    expect(Math.max(...env.sustain)).toBeGreaterThan(0);
  });
});
