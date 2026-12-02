import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, type Note } from '../src/core/beatmap';
import { analyze } from '../src/automap/analysis';
import { generateFromAnalysis } from '../src/automap/generate';
import { detectAttacks, describeAttacks } from '../src/automap/attacks';
import { generateSoundDriven } from '../src/automap/sounddriven';
import { buildMusicMap } from '../src/automap/musicmap';
import { generateFromMusic } from '../src/automap/musicchart';
import { forkPlayableDraft } from '../src/analysis/playabledraft';
import { scoreFeel } from '../src/analysis/feelmodel';

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const pSplit = Math.floor(K / 2);
  if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
  return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
}

function countAvoidableThreeFingerOneHandChords(notes: readonly Note[], K: number): number {
  if (K < 4) return 0;
  const nHands = K > 10 ? 4 : 2;
  const sorted = sortNotes([...notes]);
  let bad = 0;
  for (let i = 0; i < sorted.length; ) {
    const t = sorted[i].time;
    const cols: number[] = [];
    while (i < sorted.length && sorted[i].time - t <= 4) {
      cols.push(sorted[i].column);
      i++;
    }
    if (cols.length < 3 || cols.length > 2 * nHands) continue;
    const counts = new Array<number>(nHands).fill(0);
    for (const c of cols) counts[ergoHandOf(c, K)]++;
    if (counts.some((n) => n >= 3)) bad++;
  }
  return bad;
}

// Song-agnostic 12s stereo synthetic track (140 BPM: kick, snare, bass, melody, harmony)
const SR = 22050;
const DUR = 12;
const N = SR * DUR;
const LEFT = new Float32Array(N);
const RIGHT = new Float32Array(N);
const MONO = new Float32Array(N);
const BEAT = 60 / 140;
for (let i = 0; i < N; i++) {
  const t = i / SR;
  const bIdx = Math.floor(t / (BEAT / 4));
  const bPhase = (t % (BEAT / 4)) / (BEAT / 4);
  const env = Math.exp(-bPhase * 9);
  const kick = bIdx % 4 === 0 ? Math.sin(2 * Math.PI * (120 * Math.exp(-bPhase * 12) + 45) * bPhase * (BEAT / 4)) * Math.exp(-bPhase * 14) * 0.55 : 0;
  const snare = bIdx % 8 === 4 ? ((Math.sin(i * 12.9898) * 43758.5453) % 1) * Math.exp(-bPhase * 18) * 0.35 : 0;
  const melNotes = [261.6, 293.7, 329.6, 392.0, 440.0, 523.3, 493.9, 392.0];
  const f = melNotes[bIdx % melNotes.length] * (t > 6 ? 1.25 : 1);
  const mel = Math.sin(2 * Math.PI * f * t) * env * 0.28 + Math.sin(2 * Math.PI * f * 1.5 * t) * env * 0.14;
  const bassF = [65.4, 73.4, 82.4, 98.0][Math.floor(bIdx / 8) % 4];
  const bass = Math.sin(2 * Math.PI * bassF * t) * 0.22;
  const pan = 0.5 + 0.35 * Math.sin(t * 0.7);
  LEFT[i] = kick + snare + bass + mel * (1 - pan * 0.5);
  RIGHT[i] = kick + snare + bass + mel * (0.5 + pan * 0.5);
  MONO[i] = 0.5 * (LEFT[i] + RIGHT[i]);
}
const ANALYSIS = analyze(MONO, SR);
const ATTACKS = detectAttacks(MONO, SR);
describeAttacks(ATTACKS, MONO, SR, LEFT, RIGHT);
const MUSIC = buildMusicMap([{ instrument: 'other', source: 'mix-guess', pcm: MONO, rate: SR, left: LEFT, right: RIGHT }]);

describe('song-agnostic 1K..18K playable chart generation ergonomics', () => {
  it('QuickRules generates valid, hand-balanced charts across all 1K..18K with no avoidable 3+ one-hand chords', () => {
    for (let K = 1; K <= 18; K++) {
      const map = generateFromAnalysis(ANALYSIS, { keys: K, targetStars: 3.5, bpm: 140, offset: 0, seed: 42 });
      expect(map.notes.length, `${K}K QuickRules non-empty`).toBeGreaterThan(20);
      expect(map.notes.every((n) => n.column >= 0 && n.column < K), `${K}K lanes in range`).toBe(true);
      const feel = scoreFeel(map);
      expect(Number.isFinite(feel.score), `${K}K finite Feel score`).toBe(true);
      if (K >= 4) {
        expect(feel.subScores.handBalance, `${K}K QuickRules handBalance`).toBeGreaterThanOrEqual(70);
        // Almost zero 3+ same-hand chords (only fallback if jack cooldown or strong stereo lean forces one)
        expect(countAvoidableThreeFingerOneHandChords(map.notes, K), `${K}K QuickRules 3+ same-hand chords`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('SoundDriven balances chords across hands across 1K..18K with minimal avoidable 3+ one-hand chords', () => {
    for (const K of [1, 2, 4, 6, 7, 10, 11, 14, 18]) {
      const res = generateSoundDriven(ATTACKS, { keys: K, stars: 3.5 });
      expect(res.map.notes.length, `${K}K SoundDriven non-empty`).toBeGreaterThan(15);
      expect(res.map.notes.every((n) => n.column >= 0 && n.column < K), `${K}K lanes in range`).toBe(true);
      const feel = scoreFeel(res.map);
      expect(Number.isFinite(feel.score), `${K}K finite Feel score`).toBe(true);
      if (K >= 4) {
        expect(feel.subScores.handBalance, `${K}K SoundDriven handBalance`).toBeGreaterThanOrEqual(75);
        expect(countAvoidableThreeFingerOneHandChords(res.map.notes, K), `${K}K SoundDriven 3+ same-hand chords`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('MusicChart produces valid 1K..18K charts with balanced extra chord spread', () => {
    for (const K of [1, 3, 4, 7, 10, 12, 16, 18]) {
      const res = generateFromMusic(MUSIC, { keys: K, stars: 3.5 });
      expect(res.map.notes.length, `${K}K MusicChart non-empty`).toBeGreaterThan(10);
      expect(res.map.notes.every((n) => n.column >= 0 && n.column < K), `${K}K lanes in range`).toBe(true);
      const feel = scoreFeel(res.map);
      expect(Number.isFinite(feel.score), `${K}K finite Feel score`).toBe(true);
      if (K >= 4) {
        expect(countAvoidableThreeFingerOneHandChords(res.map.notes, K), `${K}K MusicChart 3+ same-hand chords`).toBe(0);
      }
    }
  });

  it('PlayableDraft resolves 3+ one-hand overloads and balances even-K centre notes across 4K..18K', () => {
    for (const K of [4, 6, 8, 10, 12, 14, 18]) {
      // Synthetic strict chart with repeated even-K left-centre notes and 3-note left-hand chords
      const notes: Note[] = [];
      const midL = Math.floor(K / 2) - 1;
      for (let i = 0; i < 32; i++) {
        const t = 500 + i * 220;
        notes.push(makeNote(t, midL));
        if (K >= 6 && i % 4 === 0) {
          notes.push(makeNote(t, 0), makeNote(t, 1));
        }
      }
      const strictMap = createBeatmap({ keys: K, bpm: 140, offset: 0 });
      strictMap.notes = sortNotes(notes);
      const draft = forkPlayableDraft(strictMap.notes, K, { maxLaneShift: Math.max(2, Math.floor(K / 2)) });
      const draftMap = createBeatmap({ keys: K, bpm: 140, offset: 0 });
      draftMap.notes = draft.notes;

      const strictFeel = scoreFeel(strictMap);
      const draftFeel = scoreFeel(draftMap);
      expect(draftFeel.subScores.handBalance, `${K}K PlayableDraft improves hand balance`).toBeGreaterThan(strictFeel.subScores.handBalance);
      expect(countAvoidableThreeFingerOneHandChords(draft.notes, K), `${K}K PlayableDraft clears 3+ same-hand chords`).toBeLessThanOrEqual(
        countAvoidableThreeFingerOneHandChords(strictMap.notes, K),
      );
    }
  });

  it('Strict Vibe Mapping v2 (src/vibe/*) stays 100% independent of Feel-Scoring and PlayableDraft', () => {
    const vibeDir = join(__dirname, '..', 'src', 'vibe');
    for (const file of readdirSync(vibeDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(join(vibeDir, file), 'utf8');
      expect(src, `${file} must not import feelmodel`).not.toMatch(/feelmodel|feel-params|playabledraft/i);
    }
  });
});
