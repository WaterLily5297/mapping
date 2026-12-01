import { describe, it, expect } from 'vitest';
import { classifyDrum, drumFeatures, DRUM_FEATURES, predictDrum, type DrumModel } from '../src/automap/drumclass';
import model from '../src/automap/drum-model.json';
import type { Attack } from '../src/automap/attacks';
import type { Timbre } from '../src/automap/timbre';

const attack = (o: Partial<Attack>): Attack => ({
  time: 0, rise: 20, levels: [0, -30, -40, -50], bands: [20, 0, 0, 0], band: 0, level: -10, salience: 1, centroid: 200, flatness: 0.2,
  pitch: 0, pitchClarity: 0.3, pan: 0, riseMs: 3, sustainMs: 150, ...o,
});
const timbre = (o: Partial<Timbre>): Timbre => ({
  hardness: 0.8, attackMs: 4, centroid: 200, tiltDbPerOct: -15, harmonicity: 0.3, distortion: 0, oddEven: 1, decayDbPerS: 40, sustainDb: -20, vibratoCents: 0, f0: 0, ...o,
});

describe('classifyDrum', () => {
  it('has one weight per feature and class', () => {
    const m = model as DrumModel;
    expect(m.classes).toEqual(['kick', 'snare', 'hat', 'tom']);
    for (const w of m.weights) expect(w).toHaveLength(DRUM_FEATURES.length);
    expect(m.mean).toHaveLength(DRUM_FEATURES.length);
    expect(drumFeatures(attack({}), timbre({}))).toHaveLength(DRUM_FEATURES.length);
  });

  it('calls a low, dark thump a kick and a bright, noisy tick a hat', () => {
    expect(classifyDrum(attack({}), timbre({}))).toBe('kick');
    const hat = attack({ levels: [-55, -45, -25, 0], bands: [0, 0, 8, 25], band: 3, centroid: 9000, flatness: 0.9, riseMs: 1, sustainMs: 60 });
    expect(classifyDrum(hat, timbre({ centroid: 9000, tiltDbPerOct: 3, attackMs: 1.5, decayDbPerS: 120 }))).toBe('hat');
  });

  it('does not depend on the loudness of the song', () => {
    const a = attack({}), loud = attack({ levels: a.levels.map((l) => l + 20) as Attack['levels'], level: 10 });
    expect(classifyDrum(loud, timbre({}))).toBe(classifyDrum(a, timbre({})));
  });

  it('picks the class with the largest score', () => {
    const m: DrumModel = { classes: ['kick', 'snare', 'hat', 'tom'], mean: [0], std: [1], weights: [[0], [0], [2], [0]], bias: [0, 0, 0, 0] };
    expect(predictDrum(m, [1])).toBe('hat');
    expect(predictDrum(m, [-1])).toBe('kick');
  });
});
