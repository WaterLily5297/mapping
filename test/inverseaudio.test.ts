/**
 * Tests for implicit chart-to-audio inverse reconstruction & multi-band salience scoring (1K–18K).
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes } from '../src/core/beatmap';
import { starRating } from '../src/analysis/difficulty';
import { guardedFitDifficulty } from '../src/ai/calibrate';
import { ONSET_LATENCY, type Analysis } from '../src/automap/analysis';
import type { AudioProfile } from '../src/automap/audiofeatures';
import {
  diagnoseAudioResiduals,
  findMatchingAudioBars,
  harmonizeSameAudioNoteCounts,
  inverseSalienceTimeline,
  measureSameAudioNoteCountConsistency,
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

  it('reports quiet note heads and uncovered beat slots, preserving covered attacks and supported holds', () => {
    const profile = makeProfile();
    const map = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    const onBeat = makeNote(500, 0);
    const ghost = makeNote(5000, 1);
    const held = makeNote(5900, 2, 7500);
    map.notes = [onBeat, ghost, held];
    const frames = new Float32Array(1000);
    const analysis: Analysis = {
      sampleRate: 22050, hop: 220, frameDur: 0.01, durationMs: 10000,
      flux: frames.slice(), rms: frames, centroid: frames, bands: [frames, frames, frames],
    };
    const peakAt = (time: number, strength: number) => {
      analysis.flux[Math.round((time / 1000 - ONSET_LATENCY(analysis)) / analysis.frameDur)] = strength;
    };
    peakAt(500, 0.9);
    peakAt(1000, 0.75);
    peakAt(1500, 0.3);
    const residuals = diagnoseAudioResiduals(map, { profile, analysis });
    expect([...residuals.ghosts.keys()]).toEqual([ghost]);
    expect(residuals.missedAccents.has(500)).toBe(false);
    expect(residuals.missedAccents.get(1000)!).toBeGreaterThan(residuals.missedAccents.get(1500)!);
  });

  it('uses quiet-pocket residuals before the normal star-fit removal priorities', () => {
    const profile = makeProfile();
    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    map.notes = Array.from({ length: 46 }, (_, i) => makeNote(400 + i * 200, i % 4));
    const target = starRating(map).stars - 0.25;
    const fit = guardedFitDifficulty(map, target, { audio: { profile }, tolerance: 0.08 });
    const ghosts = diagnoseAudioResiduals(map, { profile }).ghosts;
    const kept = new Set(fit.map.notes.map(({ time }) => time));
    const removed = map.notes.filter(({ time }) => !kept.has(time));
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every((note) => ghosts.has(note))).toBe(true);
  });

  it('fills prominent missed slots before adding extra notes on charted beats', () => {
    const map = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    map.notes = Array.from({ length: 20 }, (_, i) => makeNote(500 + i * 500, i % 4));
    const frames = new Float32Array(1100).fill(0.4);
    const analysis: Analysis = {
      sampleRate: 22050, hop: 220, frameDur: 0.01, durationMs: 11000,
      flux: new Float32Array(1100), rms: frames, centroid: frames, bands: [frames, frames, frames],
    };
    const slots = [2625, 6625];
    for (const [i, time] of slots.entries()) {
      analysis.flux[Math.round((time / 1000 - ONSET_LATENCY(analysis)) / analysis.frameDur)] = 0.9 / (i + 1);
    }
    const result = guardedFitDifficulty(map, starRating(map).stars + 0.1, { tolerance: 0.03, audio: { analysis } });
    for (const time of slots) expect(result.map.notes.filter((note) => note.time === time)).toHaveLength(1);
  });

  it('enforces consistent row note counts on acoustically identical bars while keeping column forms varied (4K, 7K, 14K)', () => {
    // 120 BPM => beat = 500ms, bar = 2000ms. 4 bars = 8000ms:
    // Bar 0 (0..2s) and Bar 2 (4..6s) are acoustically identical; Bar 1 (2..4s) is much louder (climax escalation).
    const bins = 80; // 100ms per bin
    const durationMs = 8000;
    const subBass = new Array<number>(bins).fill(0.1);
    const lowMid = new Array<number>(bins).fill(0.1);
    const vocalMid = new Array<number>(bins).fill(0.1);
    const highAir = new Array<number>(bins).fill(0.1);
    const percussive = new Array<number>(bins).fill(0.1);
    const harmonic = new Array<number>(bins).fill(0.1);
    const energy = new Array<number>(bins).fill(0.1);
    const zeros = new Array<number>(bins).fill(0);

    const fillBar = (bStart: number, scale: number) => {
      for (let k = 0; k < 20; k++) {
        const i = bStart + k;
        subBass[i] = (k % 5 === 0 ? 0.7 : 0.2) * scale;
        lowMid[i] = (0.35 + 0.1 * (k % 4)) * scale;
        vocalMid[i] = (0.45 + 0.15 * Math.sin(k * 0.5)) * scale;
        highAir[i] = (k % 2 === 0 ? 0.4 : 0.2) * scale;
        percussive[i] = (k % 5 === 0 ? 0.8 : 0.18) * scale;
        harmonic[i] = 0.5 * scale;
        energy[i] = (0.55 + (k % 5 === 0 ? 0.15 : 0)) * scale;
      }
    };
    fillBar(0, 0.7);   // Bar 0: anchor
    fillBar(20, 1.0);  // Bar 1: louder escalation (energy ratio 0.70 < 0.85 -> NOT equated)
    fillBar(40, 0.7);  // Bar 2: acoustically identical to Bar 0
    fillBar(60, 0.7);  // Bar 3: acoustically identical to Bar 0

    const profile: AudioProfile = {
      durationMs,
      bins,
      hasStereo: false,
      tracks: { subBass, lowMid, vocalMid, highAir, percussive, harmonic, pan: zeros, width: zeros, brightness: zeros, novelty: percussive, energy },
      summary: {
        bandShare: { subBass: 0.25, lowMid: 0.2, vocalMid: 0.35, highAir: 0.2 },
        percussiveShare: 0.45, harmonicShare: 0.55, stereoWidth: 0, panBias: 0, brightness: 0.5, dynamicRangeDb: 12,
        subdivision: { halfBeat: 0.5, quarterBeat: 0.3, triplet: 0.1, fastBurst: 0.1, syncopation: 0.2, dominant: '1/2' },
      },
      sections: [],
    };

    const barMatches = findMatchingAudioBars(profile, 2000, 0);
    // Bar 2 and Bar 3 match Bar 0, while louder Bar 1 is NOT forced to match Bar 0
    expect(barMatches.some((m) => m.anchorStartMs === 0 && m.repeatStartMs === 4000)).toBe(true);
    expect(barMatches.some((m) => m.anchorStartMs === 0 && m.repeatStartMs === 6000)).toBe(true);
    expect(barMatches.some((m) => m.repeatStartMs === 2000)).toBe(false);

    for (const K of [4, 7, 14]) {
      // Same row note counts [2, 1, 2, 1] with DIFFERENT columns -> consistency === 1.0
      const variedSameCount = createBeatmap({ keys: K, bpm: 120, offset: 0 });
      const b0 = [makeNote(0, 0), makeNote(0, K - 1), makeNote(500, 1), makeNote(1000, 0), makeNote(1000, Math.min(K - 1, 2)), makeNote(1500, K - 1)];
      const b2DiffForm = [makeNote(4000, 1), makeNote(4000, Math.max(2, K - 2)), makeNote(4500, 0), makeNote(5000, 1), makeNote(5000, K - 1), makeNote(5500, 0)];
      const b3DiffForm = [makeNote(6000, 0), makeNote(6000, Math.max(1, Math.floor(K / 2))), makeNote(6500, K - 1), makeNote(7000, 1), makeNote(7000, K - 2), makeNote(7500, 0)];
      variedSameCount.notes = sortNotes([...b0, ...b2DiffForm, ...b3DiffForm]);
      expect(measureSameAudioNoteCountConsistency(variedSameCount, profile)).toBeCloseTo(1, 3);

      // Now make Bar 2 inconsistent: 1-note taps where Bar 0 had 2-note jumps, and a 3-note chord where Bar 0 had a 1-note tap
      const inconsistent = createBeatmap({ keys: K, bpm: 120, offset: 0 });
      const b2Wrong = [
        makeNote(4000, 1), // should be 2 notes
        makeNote(4500, 0), makeNote(4500, 2), makeNote(4500, K - 1), // should be 1 note
        makeNote(5000, 2), // should be 2 notes
        makeNote(5500, 0),
      ];
      inconsistent.notes = sortNotes([...b0, ...b2Wrong, ...b3DiffForm]);
      const beforeCons = measureSameAudioNoteCountConsistency(inconsistent, profile);
      expect(beforeCons).toBeLessThan(0.9);

      const { map: harmonized, report } = harmonizeSameAudioNoteCounts(inconsistent, profile);
      const afterCons = measureSameAudioNoteCountConsistency(harmonized, profile);
      expect(report.barsAdjusted).toBeGreaterThanOrEqual(1);
      expect(afterCons).toBeGreaterThan(beforeCons);
      // Verify Bar 2's row at t=4000 now has 2 notes AND did not blindly clone Bar 0's exact [0, K-1] columns
      const row4000 = harmonized.notes.filter((n) => n.time === 4000).map((n) => n.column).sort((a, b) => a - b);
      expect(row4000.length).toBe(2);
      expect(row4000).not.toEqual([0, K - 1]);
    }
  });
});
