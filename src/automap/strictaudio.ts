/**
 * Strict audio mode: one note per detected sound, placed by where the sound sits in the stereo
 * field. Independent of the Ranked lane placement, and nothing here was fitted to charts.
 *
 * - Timing: each sound's attack (attacks.ts), rounded to the millisecond that `.osu` stores. No grid,
 *   no sync lead, no thinning to a star target, no fixed patterns. The stars are reported, not chosen.
 * - Length: a sound that lasts at least `holdFromMs` (its measured sustain, attacks.ts) becomes a
 *   hold ending at the sustain's end; shorter sounds are taps. The sustain also ends where another
 *   sound starts in the same frequency band (attacks.ts cannot follow two overlapping sounds in one
 *   band), so that is a limit of the measurement, not a choice made for the chart.
 * - Lane: the sound's own left/right energy. In the bands that carry its attack, the energy each
 *   channel gains over the 50 ms before it (the sound itself, not what was already ringing) gives
 *   p = (R - L) / (R + L). With the equal-power pan law that mixers use by default, the pan position
 *   is x = asin(p) * 2 / pi (-1 hard left, 0 centre, 1 hard right). The keyboard is split into
 *   `keys` equal parts of that range, and the sound goes to the part holding its position. Pitch,
 *   instrument and role never override it.
 * - Centre: a sound with |x| < CENTRE_PAN is centred. With an odd key count it lands in the middle
 *   lane anyway. With an even key count there is no middle lane, so centred sounds all go to the
 *   lane just left of the centre (`centre: 'left'`, the default) or just right (`'right'`). Mono
 *   audio (one channel, or identical channels) makes every sound centred, and the result says so.
 * - Collisions: when a sound asks for a lane that is still held (or already has a note at that
 *   millisecond), the chart cannot hold both in a valid `.osu`. The later sound is not written. It
 *   is not moved to another lane, and the earlier hold is not shortened. Every such sound is listed
 *   with the sound that blocked it, so the preview can show and play it.
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import { splitBands, BAND_RELEVANT_DB, type Attack } from './attacks';

/** |pan position| under which a sound counts as centred (0.05 = about 0.7 dB between channels) */
export const CENTRE_PAN = 0.05;
/** the window measured after and before each attack (ms) */
export const PAN_WINDOW_MS = 50;
const PAD_MS = 250;

export interface StrictSource { name: string; attacks: Attack[]; pcm: Float32Array; rate: number; left?: Float32Array; right?: Float32Array }

export interface StrictOptions {
  keys: number;
  /** sounds lasting at least this long become holds (ms) */
  holdFromMs?: number;
  /** where centred sounds go with an even key count */
  centre?: 'left' | 'right';
  range?: { lo: number; hi: number };
  timing?: { time: number; beatLength: number; meter?: number }[];
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
}

export interface StrictSound { source: string; time: number; end?: number; energyRatio: number; pan: number; centred: boolean; lane: number }
export interface StrictCollision { sound: StrictSound; blockedBy: StrictSound }

export interface StrictResult {
  map: Beatmap;
  stars: number;
  sounds: StrictSound[];
  collisions: StrictCollision[];
  report: { sounds: number; notes: number; holds: number; centred: number; collisions: number; mono: boolean; perLane: number[] };
}

/** are the two channels the same signal (a mono file decoded to two channels)? */
export function isMono(left?: Float32Array, right?: Float32Array): boolean {
  if (!left || !right) return true;
  let diff = 0, sum = 0;
  for (let i = 0; i < left.length; i += 7) { const d = left[i] - right[i]; diff += d * d; sum += left[i] * left[i] + right[i] * right[i]; }
  return sum === 0 || diff / sum < 1e-6;
}

/**
 * The energy ratio (R - L) / (R + L) of one sound: in the bands its attack rose in, the energy each
 * channel gained over the window before the attack (or, when neither gained, the energy after it).
 */
export function soundEnergyRatio(a: Attack, left: Float32Array, right: Float32Array, rate: number): number {
  const ms = (x: number) => Math.round((x * rate) / 1000);
  const t = ms(a.time), w = ms(PAN_WINDOW_MS), pad = ms(PAD_MS);
  const s0 = Math.max(0, t - w - pad), s1 = Math.min(left.length, t + w + pad);
  if (s1 - s0 < 4) return 0;
  const L = splitBands(left.subarray(s0, s1), rate), R = splitBands(right.subarray(s0, s1), rate);
  const loud = Math.max(...a.levels);
  const bands = [0, 1, 2, 3].filter((b) => b === a.band || (a.bands[b] > 0 && a.levels[b] >= loud - BAND_RELEVANT_DB));
  const energy = (x: Float32Array, from: number) => { let e = 0; for (let i = Math.max(0, from); i < Math.min(x.length, from + w); i++) e += x[i] * x[i]; return e; };
  const at = t - s0;
  let gl = 0, gr = 0, pl = 0, pr = 0;
  for (const b of bands) {
    const l1 = energy(L[b], at), r1 = energy(R[b], at);
    gl += Math.max(0, l1 - energy(L[b], at - w)); gr += Math.max(0, r1 - energy(R[b], at - w));
    pl += l1; pr += r1;
  }
  const [l, r] = gl + gr > 1e-12 ? [gl, gr] : [pl, pr];
  return l + r > 0 ? (r - l) / (r + l) : 0;
}

/** equal-power pan position (-1 … 1) from the energy ratio */
export const panFromRatio = (p: number) => (Math.asin(Math.max(-1, Math.min(1, p))) * 2) / Math.PI;

/** the lane for a pan position, with the centre rule for even key counts */
export function laneForPan(pan: number, keys: number, centre: 'left' | 'right' = 'left'): number {
  if (keys <= 1) return 0;
  if (keys % 2 === 0 && Math.abs(pan) < CENTRE_PAN) return keys / 2 - (centre === 'left' ? 1 : 0);
  return Math.max(0, Math.min(keys - 1, Math.floor(((pan + 1) / 2) * keys)));
}

export function generateStrict(sources: StrictSource[], o: StrictOptions): StrictResult {
  const K = Math.max(1, o.keys), holdFrom = o.holdFromMs ?? 100, centre = o.centre ?? 'left';
  const mono = sources.every((s) => isMono(s.left, s.right));
  const sounds: StrictSound[] = [];
  for (const s of sources) {
    const stereo = !isMono(s.left, s.right);
    for (const a of s.attacks) {
      const time = Math.round(a.time);
      if (o.range && (time < o.range.lo || time > o.range.hi)) continue;
      const energyRatio = stereo ? +soundEnergyRatio(a, s.left!, s.right!, s.rate).toFixed(3) : 0;
      const pan = +panFromRatio(energyRatio).toFixed(3);
      const end = a.sustainMs >= holdFrom ? Math.round(a.time + a.sustainMs) : undefined;
      sounds.push({ source: s.name, time, end: end !== undefined && end > time ? end : undefined, energyRatio, pan, centred: Math.abs(pan) < CENTRE_PAN, lane: laneForPan(pan, K, centre) });
    }
  }
  sounds.sort((a, b) => a.time - b.time || a.lane - b.lane);
  const last: (StrictSound | null)[] = Array(K).fill(null);
  const notes: Note[] = [], collisions: StrictCollision[] = [], perLane = Array(K).fill(0);
  for (const s of sounds) {
    const prev = last[s.lane];
    if (prev && s.time <= (prev.end ?? prev.time)) { collisions.push({ sound: s, blockedBy: prev }); continue; }
    notes.push((s.end !== undefined ? { time: s.time, column: s.lane, endTime: s.end } : { time: s.time, column: s.lane }) as Note);
    last[s.lane] = s;
    perLane[s.lane]++;
  }
  const map = createBeatmap({ keys: K, ...o.metadata, bpm: 120, offset: 0 });
  if (o.timing?.length) map.timingPoints = o.timing.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength, meter: l.meter ?? 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }));
  map.notes = sortNotes(notes);
  return {
    map,
    stars: notes.length ? +starRating(map).stars.toFixed(2) : 0,
    sounds,
    collisions,
    report: { sounds: sounds.length, notes: notes.length, holds: notes.filter((n) => n.endTime !== undefined).length, centred: sounds.filter((s) => s.centred).length, collisions: collisions.length, mono, perLane },
  };
}
