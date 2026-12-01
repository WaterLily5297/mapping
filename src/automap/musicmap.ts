/**
 * The song as music: which instruments play, what each plays, and how they relate.
 *
 * Input: the song's parts. Best, separated parts (separate.py --parts instruments: drums, bass,
 * guitar, piano, vocals, other) or stems the mapper loads, each named by its instrument; failing
 * that, the mix alone, whose sounds are sorted into likely instruments by their timbre
 * (timbre.ts guessInstrument: a guess, labelled as such).
 *
 * For each part: its attacks (attacks.ts, to the millisecond) with their timbre; for drums, the kind
 * of hit (kick, snare, hat or cymbal, tom); for pitched parts, the notes (melody.ts) and, on a
 * piano, a guitar or the rest, how many notes sound together at each attack.
 *
 * Across parts, every 4 s (2 s apart):
 * - the main line: a clearly audible voice when it sings a quarter of the window, else the pitched
 *   part that stands out most (sounding most of the time, loud, high); the bass leads only when alone;
 * - its relation to the next most active pitched part: a counter-melody (both sound, their contours
 *   independent), doubling (they move together), call and response (they take turns), or
 *   accompaniment;
 * - tension (0..1 over the song): loudness, density of sounds, the main line's register,
 *   brightness and how many parts play, each against the song, smoothed over 2 s.
 */
import { classifyDrum } from './drumclass';
import { detectAttacks, type Attack } from './attacks';
import { timbreAt, guessInstrument, type Timbre, type InstrumentGuess } from './timbre';
import { pitchTrack, melodyNotes, polyphonyAt, PITCH_FRAME_CENTER_MS, type MelodyNote, type PitchJump } from './melody';

export type Instrument = InstrumentGuess;
export type DrumHit = 'kick' | 'snare' | 'hat' | 'tom';
export type Role = 'main' | 'counter' | 'response' | 'doubling' | 'bass' | 'drums' | 'accompaniment';

export interface PartInput { instrument: Instrument; pcm: Float32Array; rate: number; source: 'separated' | 'stem' | 'mix-guess'; left?: Float32Array; right?: Float32Array }
export interface PartSound extends Attack { timbre: Timbre; drum?: DrumHit; polyphony: number }
export interface Part { instrument: Instrument; source: PartInput['source']; sounds: PartSound[]; notes: MelodyNote[]; level: Float32Array }
export interface RoleWindow { t0: number; t1: number; main: Instrument | null; second: Instrument | null; relation: 'solo' | 'counter' | 'doubling' | 'call-response' | 'accompanied' | 'none'; active: Instrument[] }
export interface SuspectedPitchJump extends PitchJump { instrument?: Instrument }
export interface MusicMap { suspectedJumps: SuspectedPitchJump[]; parts: Part[]; windows: RoleWindow[]; tension: { stepMs: number; values: number[] }; guessed: boolean }

const PITCHED: Instrument[] = ['vocal', 'piano', 'guitar', 'synth', 'pad', 'other', 'bass'];
const LEVEL_MS = 50;
const STEM_BLEED_DB = 30;

function levelCurve(pcm: Float32Array, rate: number): Float32Array {
  const hop = Math.round((rate * LEVEL_MS) / 1000), n = Math.floor(pcm.length / hop), out = new Float32Array(n);
  for (let f = 0; f < n; f++) { let e = 0; for (let i = f * hop; i < (f + 1) * hop; i++) e += pcm[i] * pcm[i]; out[f] = 10 * Math.log10(e / hop + 1e-12); }
  return out;
}

/**
 * The kind of drum hit: kick (low band, dark), hat or cymbal (all treble: little body between 200 Hz
 * and 1 kHz), tom (pitched, low-mid), else snare (noise with a body).
 */
/**
 * Kick, snare or hat: the classifier fitted on MDB Drums (drumclass.ts). On held-out tracks it named
 * 76% of drum-only hits and 62% of full-mix hits right, against 24% and 11% for the earlier rules,
 * which never found a kick (a kick's spectral centroid after the attack is 2–4 kHz, not under 600 Hz).
 * It does not tell toms apart: they had 90 annotations.
 */
export function drumHit(a: Attack, t: Timbre): DrumHit {
  return classifyDrum(a, t);
}

function analyzePart(p: PartInput, level = levelCurve(p.pcm, p.rate), loudest?: Float32Array, jumps?: PitchJump[]): Part {
  const audible = (t: number) => {
    const i = Math.max(0, Math.floor(t / LEVEL_MS));
    return !loudest || (level[i] ?? -120) >= (loudest[i] ?? -120) - STEM_BLEED_DB;
  };
  const sorted = Float32Array.from(level).sort(), loud = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  const rms = (from: number, to: number) => {
    const lo = Math.max(0, Math.round(from * p.rate / 1000));
    const hi = Math.min(p.pcm.length, Math.round(to * p.rate / 1000));
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += p.pcm[i] ** 2;
    return sum / Math.max(1, hi - lo);
  };
  const atk = detectAttacks(p.pcm, p.rate, { left: p.left, right: p.right, detect: 'both', timeFrom: 'band', timePoint: 'slope' })
    // a separated part carries faint bleed from the others: only its own audible sounds count
    .filter((a) => {
      const f = Math.floor(a.time / LEVEL_MS);
      if (Math.max(level[f] ?? -120, level[f + 1] ?? -120) <= loud - STEM_BLEED_DB || (!audible(a.time) && !audible(a.time + LEVEL_MS))) return false;
      // Flux also responds to sustained vibrato and decays. A weak candidate in an isolated
      // pitched part needs a new rise on the broadband envelope to mark a fresh articulation.
      return p.instrument === 'drums' || p.source === 'mix-guess' || a.rise > 3
        || rms(a.time + 2, a.time + 22) > 1.6 * rms(a.time - 24, a.time - 4);
    });
  const sounds: PartSound[] = atk.map((a) => {
    const timbre = timbreAt(p.pcm, p.rate, a.time);
    return { ...a, timbre, polyphony: 1, ...(p.instrument === 'drums' ? { drum: drumHit(a, timbre) } : {}) };
  });
  let notes: MelodyNote[] = [];
  if (p.instrument !== 'drums') {
    const track = pitchTrack(p.pcm, p.rate);
    if (loudest) for (let i = 0; i < track.midi.length; i++) if (!audible(i * track.hopMs + PITCH_FRAME_CENTER_MS)) track.midi[i] = NaN;
    notes = melodyNotes(track, sounds.map((s) => s.time), jumps);
    if (['piano', 'guitar', 'other', 'synth', 'pad'].includes(p.instrument)) for (const s of sounds) s.polyphony = Math.max(1, polyphonyAt(p.pcm, p.rate, s.time).length);
  }
  return { instrument: p.instrument, source: p.source, sounds, notes, level };
}

/** the mix alone: its sounds sorted into likely instruments by timbre, and its loudest pitched line */
export function partsFromMix(pcm: Float32Array, rate: number, left?: Float32Array, right?: Float32Array, jumps?: PitchJump[]): Part[] {
  const whole = analyzePart({ instrument: 'other', pcm, rate, source: 'mix-guess', left, right }, undefined, undefined, jumps);
  const by = new Map<Instrument, PartSound[]>();
  for (const s of whole.sounds) {
    const g = guessInstrument(s.timbre, s.flatness);
    const snd = g === 'drums' ? { ...s, drum: drumHit(s, s.timbre) } : s;
    by.set(g, [...(by.get(g) ?? []), snd]);
  }
  const parts: Part[] = [...by.entries()].map(([instrument, sounds]) => ({ instrument, source: 'mix-guess' as const, sounds, notes: [], level: whole.level }));
  // the mix's loudest pitched line becomes the notes of the part whose sounds start most of them
  for (const n of whole.notes) {
    let best: Part | null = null, bd = Infinity;
    for (const p of parts) for (const s of p.sounds) { const d = Math.abs(s.time - n.t0); if (d < bd && PITCHED.includes(p.instrument)) { bd = d; best = p; } }
    (best ?? parts.find((p) => p.instrument !== 'drums'))?.notes.push(n);
  }
  return parts;
}

const active = (p: Part, t0: number, t1: number) => p.notes.reduce((s, n) => s + Math.max(0, Math.min(t1, n.t1) - Math.max(t0, n.t0)), 0) / (t1 - t0);
const meanLevel = (p: Part, t0: number, t1: number) => { let s = 0, c = 0; for (let f = Math.floor(t0 / LEVEL_MS); f < Math.min(p.level.length, t1 / LEVEL_MS); f++) { s += p.level[f]; c++; } return c ? s / c : -120; };
const rmsLevel = (p: Part, t0: number, t1: number) => {
  const frames = p.level.subarray(Math.max(0, Math.floor(t0 / LEVEL_MS)), Math.ceil(t1 / LEVEL_MS));
  return 10 * Math.log10(frames.reduce((sum, db) => sum + 10 ** (db / 10), 0) / Math.max(1, frames.length) + 1e-12);
};
const meanMidi = (p: Part, t0: number, t1: number) => { const ns = p.notes.filter((n) => n.t1 > t0 && n.t0 < t1); return ns.length ? ns.reduce((s, n) => s + n.midi, 0) / ns.length : 0; };

/** how two lines move: the share of moments both change pitch in the same direction (when both move) */
function agreement(a: MelodyNote[], b: MelodyNote[], t0: number, t1: number): number {
  const steps = (ns: MelodyNote[]) => ns.filter((n) => n.t0 >= t0 && n.t0 < t1 && n.kind !== 'first' && n.interval !== 0).map((n) => ({ t: n.t0, d: Math.sign(n.interval) }));
  const sa = steps(a), sb = steps(b);
  let same = 0, both = 0;
  for (const x of sa) { const y = sb.find((z) => Math.abs(z.t - x.t) < 120); if (y) { both++; if (y.d === x.d) same++; } }
  return both >= 3 ? same / both : NaN;
}
/** turns: one line ends and the other starts within 800 ms while the first stays silent */
function turns(a: MelodyNote[], b: MelodyNote[], t0: number, t1: number): number {
  const ends = (ns: MelodyNote[]) => ns.filter((n, i) => n.t1 >= t0 - 800 && n.t1 < t1 && (!ns[i + 1] || ns[i + 1].t0 - n.t1 > 200)).map((n) => n.t1);
  const starts = (ns: MelodyNote[]) => ns.filter((n, i) => n.t0 >= t0 && n.t0 < t1 && (i === 0 || n.t0 - ns[i - 1].t1 > 200)).map((n) => n.t0);
  const k = (e: number[], s: number[]) => e.filter((x) => s.some((y) => y - x >= -50 && y - x < 800)).length;
  return k(ends(a), starts(b)) + k(ends(b), starts(a));
}

export function buildMusicMap(inputs: PartInput[]): MusicMap {
  const guessed = inputs.length === 1 && inputs[0].source === 'mix-guess';
  const levels = guessed ? [] : inputs.map((p) => levelCurve(p.pcm, p.rate));
  const loudest = new Float32Array(Math.max(0, ...levels.map((level) => level.length))).fill(-120);
  for (const level of levels) for (let i = 0; i < level.length; i++) loudest[i] = Math.max(loudest[i], level[i]);
  const suspectedJumps: SuspectedPitchJump[] = [];
  const parts = guessed ? partsFromMix(inputs[0].pcm, inputs[0].rate, inputs[0].left, inputs[0].right, suspectedJumps)
    : inputs.map((p, i) => {
      const jumps: PitchJump[] = [];
      const part = analyzePart(p, levels[i], p.source === 'separated' ? loudest : undefined, jumps);
      for (const jump of jumps) suspectedJumps.push({ ...jump, instrument: p.instrument });
      return part;
    });
  const dur = Math.max(0, ...inputs.map((p) => (p.pcm.length / p.rate) * 1000));
  const windows: RoleWindow[] = [];
  for (let t = 0; t < dur; t += 2000) {
    const t0 = t, t1 = Math.min(dur, t + 4000);
    const pitched = parts.filter((p) => PITCHED.includes(p.instrument) && active(p, t0, t1) > 0.1);
    const act = parts.filter((p) => (p.instrument === 'drums' ? p.sounds.some((s) => s.time >= t0 && s.time < t1) : active(p, t0, t1) > 0.1)).map((p) => p.instrument);
    const voice = pitched.find((p) => p.instrument === 'vocal' && active(p, t0, t1) >= 0.25);
    const voiceLevel = voice?.source === 'separated' ? rmsLevel(voice, t0, t1) : Infinity;
    const louderLine = pitched.some((p) => p !== voice && p.instrument !== 'bass' && rmsLevel(p, t0, t1) > voiceLevel + 15);
    const score = (p: Part) => active(p, t0, t1) * (meanLevel(p, t0, t1) + 80) * (1 + meanMidi(p, t0, t1) / 120) * (p.instrument === 'bass' ? 0.3 : 1);
    const ranked = [...pitched].sort((a, b) => score(b) - score(a));
    const main = (!louderLine ? voice : undefined) ?? ranked[0] ?? null;
    const second = ranked.find((p) => p !== main && p.instrument !== 'bass' && active(p, t0, t1) >= 0.2) ?? null;
    let relation: RoleWindow['relation'] = main ? (second ? 'accompanied' : 'solo') : 'none';
    if (main && second) {
      const ag = agreement(main.notes, second.notes, t0, t1), tk = turns(main.notes, second.notes, t0, t1);
      const overlap = main.notes.filter((n) => n.t1 > t0 && n.t0 < t1).reduce((total, a) => total + second.notes.reduce((sum, b) => sum + Math.max(0, Math.min(a.t1, b.t1, t1) - Math.max(a.t0, b.t0, t0)), 0), 0) / (t1 - t0);
      if (tk >= 1 && overlap < 0.1) relation = 'call-response';
      else if (Number.isFinite(ag) && ag >= 0.75) relation = 'doubling';
      else if (Number.isFinite(ag) && ag < 0.6 && active(second, t0, t1) >= 0.3) relation = 'counter';
    }
    windows.push({ t0, t1, main: main?.instrument ?? null, second: second?.instrument ?? null, relation, active: [...new Set(act)] });
  }
  // tension: loudness, density, register, brightness and the number of parts, each as a rank in the song
  const step = 500, n = Math.ceil(dur / step);
  const feats: number[][] = [[], [], [], [], []];
  const all = parts.flatMap((p) => p.sounds);
  for (let i = 0; i < n; i++) {
    const t0 = i * step, t1 = t0 + step;
    feats[0].push(Math.max(...parts.map((p) => meanLevel(p, t0, t1))));
    feats[1].push(all.filter((s) => s.time >= t0 - 1000 && s.time < t1 + 1000).length);
    const w = windows.find((x) => t0 >= x.t0 && t0 < x.t1);
    const mp = w?.main ? parts.find((p) => p.instrument === w.main) : undefined;
    feats[2].push(mp ? meanMidi(mp, t0 - 1000, t1 + 1000) : 0);
    const near = all.filter((s) => s.time >= t0 - 1000 && s.time < t1 + 1000);
    feats[3].push(near.length ? near.reduce((s, x) => s + x.timbre.centroid, 0) / near.length : 0);
    feats[4].push(parts.filter((p) => p.sounds.some((s) => s.time >= t0 - 1000 && s.time < t1 + 1000)).length);
  }
  const rank = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return xs.map((x) => { let lo = 0, hi = s.length; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < x) lo = m + 1; else hi = m; } return s.length > 1 ? lo / (s.length - 1) : 0.5; }); };
  const ranks = feats.map(rank);
  const raw = ranks[0].map((_, i) => (ranks[0][i] * 0.3 + ranks[1][i] * 0.25 + ranks[2][i] * 0.15 + ranks[3][i] * 0.15 + ranks[4][i] * 0.15));
  const values = raw.map((_, i) => { let s = 0, c = 0; for (let j = Math.max(0, i - 2); j <= Math.min(raw.length - 1, i + 2); j++) { s += raw[j]; c++; } return +(s / c).toFixed(3); });
  return { parts, windows, tension: { stepMs: step, values }, guessed, suspectedJumps };
}

export const tensionAt = (m: MusicMap, t: number) => m.tension.values[Math.max(0, Math.min(m.tension.values.length - 1, Math.floor(t / m.tension.stepMs)))] ?? 0.5;
export const windowAt = (m: MusicMap, t: number) => m.windows.find((w) => t >= w.t0 + 1000 && t < w.t1 - 1000) ?? m.windows.find((w) => t >= w.t0 && t < w.t1) ?? null;
