/**
 * Per-sound cues of a song, for steering AI chart generation (advanced.ts): what sounds when, how
 * strongly, which instrument group it likely is, its pitch, stereo position and timbre change, the
 * song's loudness, and where the drums stop (breaks).
 *
 * - Sounds: attacks on the mix to the millisecond (attacks.ts, with left/right for the position).
 * - Group (an estimate from the mix, never treated as known): drums for a hit (noisy, a short low
 *   thump under 130 Hz, or air in the top band), bass for another sound pitched under 250 Hz,
 *   vocals when timbre.ts hears a voice (vibrato), melody for every other pitched sound (keys,
 *   guitar, synth, pads).
 * - Timbre jump: how much the sound differs from the previous sound of its group (timbreChange,
 *   scaled to 0..1, 1 at a strong change such as a different instrument or a bright/dark switch).
 * - Breaks: runs of at least two beats without a drum hit after a stretch with drums (from the chart's
 *   own beat length when known, else 500 ms): where the beat stops, a fill, a breakdown.
 * - Loudness: 100 ms RMS in dB relative to the song's loudest moment (not normalised per section,
 *   so quiet and loud parts keep their difference).
 */
import { detectAttacks } from '../automap/attacks';
import { guessInstrument, timbreAt, timbreChange, type Timbre } from '../automap/timbre';

export type CueGroup = 'drums' | 'bass' | 'vocals' | 'melody';
export const CUE_GROUPS: CueGroup[] = ['drums', 'bass', 'vocals', 'melody'];

export interface MusicCue {
  /** attack time (ms) */
  t: number;
  group: CueGroup;
  /** how much it stands out from the sounds around it, 0..1 */
  strength: number;
  /** fundamental (Hz) when pitched, else null */
  pitchHz: number | null;
  /** stereo position -1 (left) … 1 (right); 0 for mono */
  pan: number;
  /** change of timbre from the previous sound of the same group, 0..1 */
  timbreJump: number;
}

export interface MusicCues {
  durationMs: number;
  stereo: boolean;
  cues: MusicCue[];
  /** 100 ms loudness in dB relative to the song's loudest 100 ms */
  loudness: { stepMs: number; db: number[] };
  /** stretches where the drums stop (ms) */
  breaks: { t0: number; t1: number }[];
}

const toGroup = (g: string): CueGroup => (g === 'drums' ? 'drums' : g === 'bass' ? 'bass' : g === 'vocal' ? 'vocals' : 'melody');

export function extractCues(mono: Float32Array, rate: number, o: { left?: Float32Array; right?: Float32Array; beatMs?: number; beatOffsetMs?: number; maxCues?: number } = {}): MusicCues {
  const durationMs = (mono.length / rate) * 1000;
  const stereo = !!(o.left && o.right);
  const atk = detectAttacks(mono, rate, { left: o.left, right: o.right, detect: 'both', timeFrom: 'band', timePoint: 'slope' })
    .filter((a) => a.level > -40);
  const cap = o.maxCues ?? 6000;
  const kept = atk.length > cap ? [...atk].sort((a, b) => b.salience - a.salience).slice(0, cap).sort((a, b) => a.time - b.time) : atk;
  const last = new Map<CueGroup, Timbre>();
  const cues: MusicCue[] = kept.map((a) => {
    const tb = timbreAt(mono, rate, a.time, 250);
    // a hit: noisy, or a short low thump (a kick reads as a low pitch), or air in the top band
    const hit = a.flatness >= 0.3 || (a.sustainMs < 160 && (tb.f0 === 0 || tb.f0 < 130) && tb.hardness >= 0.4) || (a.band === 3 && a.flatness >= 0.2);
    const guess = guessInstrument(tb, a.flatness);
    const group: CueGroup = hit ? 'drums' : tb.f0 > 0 && tb.f0 < 250 ? 'bass' : toGroup(guess === 'drums' ? 'other' : guess);
    const prev = last.get(group);
    last.set(group, tb);
    return {
      t: +a.time.toFixed(1), group, strength: +a.salience.toFixed(3),
      pitchHz: group !== 'drums' && tb.f0 > 0 ? +tb.f0.toFixed(1) : null,
      pan: stereo ? a.pan : 0,
      timbreJump: prev ? +Math.min(1, timbreChange(prev, tb) / 0.15).toFixed(3) : 0,
    };
  });
  // loudness, 100 ms
  const step = Math.round(rate / 10), db: number[] = [];
  for (let i = 0; i + step <= mono.length; i += step) { let e = 0; for (let j = i; j < i + step; j++) e += mono[j] * mono[j]; db.push(10 * Math.log10(e / step + 1e-12)); }
  const top = db.length ? Math.max(...db) : 0;
  const loud = db.map((x) => +(x - top).toFixed(1));
  return { durationMs, stereo, cues, loudness: { stepMs: 100, db: loud }, breaks: findBreaks(cues, durationMs, o.beatMs ?? 500, o.beatOffsetMs ?? 0) };
}

/** runs of >= 2 beats without a drum hit, after at least 3 drum hits in the 4 beats before */
export function findBreaks(cues: readonly MusicCue[], durationMs: number, beatMs: number, offsetMs = 0): { t0: number; t1: number }[] {
  // beats from the chart's red line (a beat starts 15 ms early: a hit on the beat belongs to it)
  const first = offsetMs - Math.ceil(offsetMs / beatMs) * beatMs;
  const drums = cues.filter((c) => c.group === 'drums' && c.strength >= 0.2).map((c) => c.t);
  const beats = Math.ceil((durationMs - first) / beatMs);
  const count = new Array<number>(beats).fill(0);
  for (const t of drums) { const i = Math.floor((t - first + 15) / beatMs); if (i >= 0 && i < beats) count[i]++; }
  const out: { t0: number; t1: number }[] = [];
  for (let i = 4; i < beats; i++) {
    if (count[i] !== 0 || count[i - 4] + count[i - 3] + count[i - 2] + count[i - 1] < 3) continue;
    let j = i;
    while (j + 1 < beats && count[j + 1] === 0) j++;
    const t0 = first + i * beatMs - 15, t1 = first + (j + 1) * beatMs - 15;
    if (j - i + 1 >= 2 && t1 <= durationMs) out.push({ t0: Math.round(t0), t1: Math.round(t1) });
    i = j;
  }
  return out;
}

/** loudness (dB re the song's loudest) at time t */
export const loudnessAt = (c: MusicCues, t: number) => c.loudness.db[Math.max(0, Math.min(c.loudness.db.length - 1, Math.floor(t / c.loudness.stepMs)))] ?? -60;
