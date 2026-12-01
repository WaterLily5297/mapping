/**
 * Kick / snare / hat / tom from the sound itself: a small softmax regression on the features of an
 * attack and its timbre, fitted on MDB Drums (scripts/bench/train-drum-class.ts, docs/technical.md
 * "Drum hits against annotated data"). A cleaner alternative to the rule-based `drumHit`
 * (musicmap.ts); not wired in.
 */
import type { Attack } from './attacks';
import type { Timbre } from './timbre';
import type { DrumHit } from './musicmap';
import model from './drum-model.json';

export const DRUM_FEATURES = [
  'level0', 'level1', 'level2', 'level3', 'rise0', 'rise1', 'rise2', 'rise3', 'riseMax', 'band',
  'logCentroid', 'timbreLogCentroid', 'flatness', 'pitchClarity', 'logRiseMs', 'logSustainMs',
  'hardness', 'logAttackMs', 'tilt', 'harmonicity', 'decayDbPerS', 'sustainDb', 'hasPitch', 'absPan',
] as const;

const lg = (x: number) => Math.log10(1 + Math.max(0, x));

/** levels are taken relative to the loudest band, so the loudness of the song does not matter */
export function drumFeatures(a: Attack, t: Timbre): number[] {
  const top = Math.max(...a.levels);
  return [
    ...a.levels.map((l) => l - top), ...a.bands, a.rise, a.band,
    lg(a.centroid), lg(t.centroid), a.flatness, a.pitchClarity, lg(a.riseMs), lg(a.sustainMs),
    t.hardness, lg(t.attackMs), t.tiltDbPerOct, t.harmonicity, t.decayDbPerS, t.sustainDb, t.f0 > 0 ? 1 : 0, Math.abs(a.pan),
  ];
}

export interface DrumModel { classes: DrumHit[]; mean: number[]; std: number[]; weights: number[][]; bias: number[] }

export function predictDrum(m: DrumModel, x: number[]): DrumHit {
  let best = 0, bs = -Infinity;
  m.classes.forEach((_, k) => {
    const s = m.bias[k] + x.reduce((sum, v, i) => sum + m.weights[k][i] * ((v - m.mean[i]) / m.std[i]), 0);
    if (s > bs) { bs = s; best = k; }
  });
  return m.classes[best];
}

export function classifyDrum(a: Attack, t: Timbre): DrumHit {
  return predictDrum(model as DrumModel, drumFeatures(a, t));
}
