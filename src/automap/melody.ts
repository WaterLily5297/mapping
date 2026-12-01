/**
 * Melody: the notes a part plays, from its pitch over time.
 *
 * The pitch is tracked every 10 ms (YIN on 46 ms at 11.025 kHz, its difference function computed by
 * FFT autocorrelation) on the part's signal: a separated part (vocals, piano, guitar, bass, other)
 * gives its own line; the mix gives its loudest pitched line. Voiced frames (clear pitch, within 35
 * dB of the part's loud parts) are cut into notes where the pitch moves by 0.6 semitone or more for
 * 30 ms (80 ms for an unarticulated leap), where the part attacks again (a repeated note), or after 40 ms
 * without pitch. A note starts at the attack that begins it when there is one within 40 ms (to the
 * millisecond), else at the pitch change (legato: a new note without a new attack).
 *
 * Each note: start, end, pitch (MIDI, median), how clearly pitched, vibrato; and against the note
 * before it in the line: the interval (semitones), its kind (repeat, step <= 2, skip 3-4, leap >= 5),
 * whether it is sustained (>= 400 ms) or an ornament (< 90 ms, a step from a neighbour: a grace note
 * or part of a trill).
 *
 * `polyphonyAt` counts the notes sounding together at a moment (a chord on a piano or a guitar) by
 * harmonic sums with iterative removal, up to four.
 */
import { fftInPlace } from './analysis';
import { toMixRate, MIX_RATE } from './sources';

export interface PitchTrack { hopMs: number; midi: Float32Array; clarity: Float32Array; levelDb: Float32Array }
export interface PitchJump { time: number; interval: number }
export type IntervalKind = 'first' | 'repeat' | 'step' | 'skip' | 'leap';
export interface MelodyNote {
  t0: number;
  t1: number;
  midi: number;
  clarity: number;
  vibratoCents: number;
  interval: number;
  kind: IntervalKind;
  sustained: boolean;
  ornament: boolean;
  /** started by an attack (articulated) or by a pitch change alone (legato) */
  articulated: boolean;
}

const N = 512, HOP_MS = 10;
export const PITCH_FRAME_CENTER_MS = 23;

export function pitchTrack(pcm: Float32Array, rate: number): PitchTrack {
  const x = toMixRate(pcm, rate), sr = MIX_RATE;
  const hop = Math.round((sr * HOP_MS) / 1000), frames = Math.max(0, Math.floor((x.length - N) / hop));
  const midi = new Float32Array(frames).fill(NaN), clarity = new Float32Array(frames), levelDb = new Float32Array(frames);
  const F = 1024, re = new Float64Array(F), im = new Float64Array(F);
  const tauMin = Math.floor(sr / 1100), tauMax = Math.min(N - 2, Math.floor(sr / 45));
  const cs = new Float64Array(N + 1), cm = new Float64Array(tauMax + 1);
  for (let f = 0; f < frames; f++) {
    const s0 = f * hop;
    re.fill(0); im.fill(0);
    let e = 0;
    for (let i = 0; i < N; i++) { const v = x[s0 + i]; re[i] = v; e += v * v; cs[i + 1] = cs[i] + v * v; }
    levelDb[f] = 10 * Math.log10(e / N + 1e-12);
    if (e < 1e-8) continue;
    // autocorrelation by FFT: r = IFFT(|X|^2)
    fftInPlace(re, im);
    for (let k = 0; k < F; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
    fftInPlace(re, im); // real and symmetric: the forward FFT gives F * r
    // YIN difference d(tau) = sum x[i]^2 + sum x[i+tau]^2 - 2 r(tau) over the overlap, cumulative-mean normalised
    let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      const r = re[tau] / F;
      const d = Math.max(0, cs[N - tau] + cs[N] - cs[tau] - 2 * r) / (N - tau);
      run += d;
      cm[tau] = run > 0 ? (d * tau) / run : 1;
    }
    // Prefer the shortest credible period. A deep trough at a multiple of that period
    // can otherwise report a lower octave when the individual partials change strength.
    let depth = 1;
    for (let tau = tauMin; tau < tauMax; tau++) depth = Math.min(depth, cm[tau]);
    const limit = Math.min(0.3, Math.max(0.15, depth + 0.05));
    let best = tauMin;
    while (best < tauMax && (cm[best] > limit || cm[best] > cm[best + 1] || cm[best] > cm[best - 1])) best++;
    if (best === tauMax) continue;
    const a = cm[best - 1], b = cm[best], c = cm[best + 1], den = a - 2 * b + c, off = den > 0 ? (0.5 * (a - c)) / den : 0;
    const f0 = sr / (best + off);
    clarity[f] = Math.max(0, Math.min(1, 1 - b));
    if (f0 > 40 && f0 < 1200) midi[f] = 69 + 12 * Math.log2(f0 / 440);
  }
  return { hopMs: hop * 1000 / sr, midi, clarity, levelDb };
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

/** the part's notes; `attacks` (ms) are where the part attacks again (repeated notes, articulation) */
export function melodyNotes(track: PitchTrack, attacks: number[] = [], suspectedJumps?: PitchJump[]): MelodyNote[] {
  const { midi, clarity, levelDb, hopMs } = track;
  const n = midi.length;
  const CENTRE = PITCH_FRAME_CENTER_MS;
  const tOf = (f: number) => f * hopMs + CENTRE;
  const lv = Float32Array.from(levelDb).sort();
  const loud = lv[Math.floor(lv.length * 0.95)] ?? 0;
  const voiced = (f: number) => Number.isFinite(midi[f]) && levelDb[f] > loud - 35;
  // 1. the pitch smoothed over 70 ms (a vibrato does not move it a semitone)
  const sm = new Float32Array(n).fill(NaN);
  for (let f = 0; f < n; f++) {
    if (!voiced(f)) continue;
    const w: number[] = [];
    for (let g = Math.max(0, f - 3); g <= Math.min(n - 1, f + 3); g++) if (voiced(g)) w.push(midi[g]);
    sm[f] = median(w);
  }
  const settleFrames = Math.round(30 / hopMs), leapFrames = Math.round(80 / hopMs), minFrames = Math.round(40 / hopMs);
  // 2. boundaries: attacks, settled pitch moves (0.6 st for 30 ms, with hysteresis), silences of 40 ms
  const atk = [...attacks].sort((a, b) => a - b);
  const frameOf = (t: number) => Math.round((t - CENTRE) / hopMs);
  const isBoundary = new Uint8Array(n);
  for (const a of atk) { const f = frameOf(a); if (f >= 0 && f < n) isBoundary[Math.max(0, f)] = 1; }
  let anchor = NaN, pend = -1, unvoiced = 0;
  for (let f = 0; f < n; f++) {
    if (!Number.isFinite(sm[f])) {
      if (++unvoiced >= minFrames) anchor = NaN;
      pend = -1;
      continue;
    }
    unvoiced = 0;
    if (!Number.isFinite(anchor) || isBoundary[f]) { anchor = sm[f]; pend = -1; continue; }
    const change = Math.abs(sm[f] - anchor);
    if (change < 0.6) {
      if (suspectedJumps && pend >= 0 && f - pend >= settleFrames) {
        const interval = Math.round(sm[pend] - anchor);
        if (Math.abs(interval) >= 5) suspectedJumps.push({ time: Math.round(tOf(pend) - hopMs / 2), interval });
      }
      pend = -1;
      continue;
    }
    if (pend < 0 || Math.abs(sm[f] - sm[pend]) >= 1) pend = f;
    // Confirm large changes over more frames. Keep the boundary at the first supporting frame.
    if (f - pend + 1 >= (change >= 5 ? leapFrames : settleFrames)) {
      isBoundary[pend] = 1;
      anchor = sm[f];
      pend = -1;
    }
  }
  const segs: [number, number][] = [];
  let start = -1, gap = 0;
  for (let f = 0; f <= n; f++) {
    const v = f < n && Number.isFinite(sm[f]);
    if (start >= 0 && (f === n || (v && isBoundary[f]) || (!v && ++gap >= minFrames))) {
      const end = v || f === n ? f - 1 : f - gap;
      if (end >= start) segs.push([start, end]);
      start = v && f < n ? f : -1;
      gap = 0;
      continue;
    }
    if (v) { gap = 0; if (start < 0) start = f; }
  }
  const attackNear = (t: number, w: number) => { let best = NaN; for (const a of atk) { if (a < t - w) continue; if (a > t + w) break; if (!Number.isFinite(best) || Math.abs(a - t) < Math.abs(best - t)) best = a; } return best; };
  const notes: MelodyNote[] = [];
  for (const [f0, f1] of segs) {
    if (f1 - f0 + 1 < minFrames) continue;
    const ps: number[] = [];
    let confidence = 0;
    for (let f = f0; f <= f1; f++) if (voiced(f)) { ps.push(midi[f]); confidence += clarity[f]; }
    if (!ps.length) continue;
    const m = median(ps);
    const vib = Math.sqrt(ps.reduce((s, p) => s + ((p - m) * 100) ** 2, 0) / ps.length);
    let t0 = tOf(f0);
    const a = attackNear(t0, 40);
    const articulated = Number.isFinite(a);
    if (articulated) t0 = a;
    else if (f0 > 0 && Number.isFinite(sm[f0 - 1])) t0 = f0 * hopMs + CENTRE - hopMs / 2; // a legato change: between the frames
    const t1 = tOf(f1) + hopMs / 2;
    const prev = notes[notes.length - 1];
    const near = prev && t0 - prev.t1 < 600;
    const interval = near ? Math.round(m) - Math.round(prev.midi) : 0;
    const kind: IntervalKind = !near ? 'first' : interval === 0 ? 'repeat' : Math.abs(interval) <= 2 ? 'step' : Math.abs(interval) <= 4 ? 'skip' : 'leap';
    notes.push({ t0: Math.round(t0), t1: Math.round(Math.max(t1, t0 + hopMs)), midi: +m.toFixed(2), clarity: confidence / ps.length, vibratoCents: Math.round(vib), interval, kind, sustained: t1 - t0 >= 400, ornament: false, articulated });
  }
  // ornaments: short notes a step from a neighbour (grace notes, trills, turns)
  for (let i = 0; i < notes.length; i++) {
    const nb = [notes[i - 1], notes[i + 1]].filter((x): x is MelodyNote => !!x && Math.abs(x.t0 - notes[i].t0) < 300);
    notes[i].ornament = notes[i].t1 - notes[i].t0 < 90 && nb.some((x) => Math.abs(Math.round(x.midi) - Math.round(notes[i].midi)) <= 2 && Math.round(x.midi) !== Math.round(notes[i].midi));
  }
  return notes;
}

/** how many notes sound together at a moment (a chord), up to four, by harmonic sums with removal */
export function polyphonyAt(pcm: Float32Array, rate: number, timeMs: number): number[] {
  const Np = 4096, re = new Float64Array(Np), im = new Float64Array(Np);
  const s0 = Math.round(((timeMs + 15) / 1000) * rate);
  for (let i = 0; i < Np; i++) re[i] = (pcm[s0 + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (Np - 1)));
  fftInPlace(re, im);
  const hz = rate / Np, mag = new Float64Array(Np / 2);
  for (let k = 1; k < Np / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  const strongest = mag.reduce((top, value) => Math.max(top, value), 0);
  const out: number[] = [];
  let first = 0;
  for (let round = 0; round < 4; round++) {
    let best = -1, bestS = 0;
    for (let m = 40; m <= 96; m++) {
      const f0 = 440 * Math.pow(2, (m - 69) / 12);
      const bin = Math.round(f0 / hz);
      const peak = Math.max(mag[bin - 1], mag[bin], mag[bin + 1]);
      // Each additional pitch needs its own residual peak at the fundamental.
      if (peak < strongest * 0.16 || peak <= Math.max(mag[bin - 3], mag[bin + 3])) continue;
      let s = 0;
      for (let h = 1; h <= 6 && h * f0 < rate / 2; h++) { const k = Math.round((h * f0) / hz); s += Math.max(mag[k - 1] ?? 0, mag[k], mag[k + 1] ?? 0) / h; }
      if (s > bestS) { bestS = s; best = m; }
    }
    if (best < 0 || (round > 0 && bestS < first * 0.35)) break;
    if (round === 0) first = bestS;
    out.push(best);
    // remove this note's harmonics
    const f0 = 440 * Math.pow(2, (best - 69) / 12);
    for (let h = 1; h <= 8 && h * f0 < rate / 2; h++) { const k = Math.round((h * f0) / hz); for (let j = k - 2; j <= k + 2; j++) if (j > 0 && j < Np / 2) mag[j] *= 0.1; }
  }
  return out;
}
