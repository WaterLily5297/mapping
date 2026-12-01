/**
 * What a sound is like, beyond its loudness: the timbre of each attack, measured on the signal it
 * came from (the mix, or better, the separated part that played it).
 *
 * - hardness (0 soft .. 1 hard): how fast it reaches its peak (a mallet or a pick against a bow or
 *   a pad), from the 10-90% rise time of its envelope;
 * - brightness: spectral centroid (Hz), and tilt: how fast the spectrum falls (dB per octave);
 * - harmonicity (0 noise .. 1 clean tone): how periodic it is (YIN);
 * - distortion (0 clean .. 1 heavy): for a pitched sound, how rich its overtones are (the spectrum's
 *   tilt: overdrive flattens it to about -6 dB/oct, clean instruments fall 15-35) and the energy
 *   between its harmonics;
 * - oddEven: energy in odd harmonics against even ones (> 1 hollow, clarinet or square-like; about 1
 *   saw-like or plucked);
 * - decayDbPerS: how fast it fades after its peak (a piano or a pluck fades, an organ or a pad holds),
 *   and sustain: its level 150 ms after the peak, against the peak (dB);
 * - vibrato: the pitch's wobble in cents (a voice, a bowed string).
 *
 * From these, `guessInstrument` names a likely kind of sound when no separated part says so. It is a
 * guess from the sound alone (no trained model), and labelled as such.
 */
import { fftInPlace } from './analysis';
import { yin } from './attacks';

export interface Timbre {
  hardness: number;
  attackMs: number;
  centroid: number;
  tiltDbPerOct: number;
  harmonicity: number;
  distortion: number;
  oddEven: number;
  decayDbPerS: number;
  sustainDb: number;
  vibratoCents: number;
  f0: number;
}

export function timbreChange(before: Timbre, after: Timbre) {
  return Math.abs(before.hardness - after.hardness) * 0.1
    + Math.abs(Math.log2((before.centroid + 50) / (after.centroid + 50))) * 0.05;
}

const env = (x: Float32Array, s0: number, n: number, hop: number) => {
  const out: number[] = [];
  for (let i = 0; i < n; i += hop) {
    let e = 0;
    for (let j = 0; j < hop; j++) { const v = x[s0 + i + j] ?? 0; e += v * v; }
    out.push(10 * Math.log10(e / hop + 1e-12));
  }
  return out;
};

export function timbreAt(pcm: Float32Array, sr: number, timeMs: number, lengthMs = 400): Timbre {
  const s0 = Math.max(0, Math.round((timeMs / 1000) * sr));
  const hop = Math.max(1, Math.round(sr * 0.002));
  const e = env(pcm, s0, Math.round((lengthMs / 1000) * sr), hop);
  // Average power across adjacent frames so the first cycles of a chord do not masquerade
  // as a slow rise. Use the first near-peak crossing even when its partials beat later.
  const power = e.map((db) => 10 ** (db / 10));
  const envelope = power.map((v, i) => Math.sqrt((v + (power[i + 1] ?? v) + (power[i + 2] ?? v)) / 3));
  // rise: 10%..90% of the peak's amplitude within the first 120 ms
  let pk = 0;
  for (let i = 0; i < Math.min(envelope.length, 60); i++) if (envelope[i] > envelope[pk]) pk = i;
  const a0 = Math.sqrt(power[0] ?? 0);
  const early = envelope.findIndex((v, i) => i > 0 && i < pk && v >= envelope[pk] * 0.5 && v >= envelope[i + 1]);
  const a1 = envelope[early < 0 ? pk : early] ?? 0;
  const at = (frac: number) => { const target = a0 + Math.max(0, a1 - a0) * frac; for (let i = 0; i <= pk; i++) if (envelope[i] >= target) return i; return pk; };
  const attackMs = Math.max(0.5, (at(0.9) - at(0.1)) * 2);
  // decay: a line through the level from the peak to the end (only while it is above the floor)
  const tail = e.slice(pk).map((v, i) => [i * 2, v] as const).filter(([, v]) => v > e[pk] - 40);
  let decay = 0;
  if (tail.length > 5) {
    const mx = tail.reduce((s, [t]) => s + t, 0) / tail.length, my = tail.reduce((s, [, v]) => s + v, 0) / tail.length;
    const num = tail.reduce((s, [t, v]) => s + (t - mx) * (v - my), 0), den = tail.reduce((s, [t]) => s + (t - mx) ** 2, 0);
    decay = den > 0 ? -(num / den) * 1000 : 0;
  }
  const sustainDb = (e[Math.min(e.length - 1, pk + 75)] ?? e[pk]) - e[pk];
  // spectrum of 93 ms after the attack
  const N = 2048, re = new Float64Array(N), im = new Float64Array(N);
  const p0 = s0 + pk * hop;
  for (let i = 0; i < N; i++) re[i] = (pcm[p0 + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  fftInPlace(re, im);
  const mag = new Float64Array(N / 2);
  for (let k = 1; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  const hz = sr / N;
  let num = 0, den = 0;
  for (let k = 1; k < N / 2; k++) { num += k * hz * mag[k]; den += mag[k]; }
  const centroid = den ? num / den : 0;
  // tilt: regression of dB on octaves, 100 Hz .. 8 kHz
  const pts: [number, number][] = [];
  for (let k = Math.ceil(100 / hz); k < Math.min(N / 2, 8000 / hz); k++) pts.push([Math.log2((k * hz) / 100), 20 * Math.log10(mag[k] + 1e-9)]);
  const mx = pts.reduce((s, [x]) => s + x, 0) / pts.length, my = pts.reduce((s, [, y]) => s + y, 0) / pts.length;
  const tilt = pts.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / Math.max(1e-9, pts.reduce((s, [x]) => s + (x - mx) ** 2, 0));
  // pitch, and the harmonics
  const y = yin(pcm, p0, Math.round(sr * 0.046), sr);
  let distortion = 0, oddEven = 1;
  const f0 = y.clarity >= 0.5 ? y.f0 : 0;
  if (f0 > 0) {
    const band = (f: number) => { let m = 0; const c = Math.round(f / hz); for (let k = Math.max(1, c - 2); k <= Math.min(N / 2 - 1, c + 2); k++) m = Math.max(m, mag[k]); return m * m; };
    let harm = 0, odd = 0, even = 0, between = 0;
    for (let h = 1; h * f0 < Math.min(sr / 2 - 100, 6000); h++) {
      const e2 = band(h * f0);
      harm += e2;
      if (h > 1) { if (h % 2) odd += e2; else even += e2; }
      // energy between this harmonic and the next
      const mid = Math.round(((h + 0.5) * f0) / hz);
      if (mid < N / 2) between += mag[mid] * mag[mid] * 5;
    }
    // overdrive and clipping flatten the spectrum (rich overtones, a tilt near -6 dB/oct where clean
    // instruments fall 15-35 dB/oct) and add energy between the harmonics
    const richness = Math.max(0, Math.min(1, (tilt + 30) / 24));
    distortion = Math.max(0, Math.min(1, 0.6 * richness + 0.4 * Math.min(1, (between / Math.max(1e-12, harm)) * 8)));
    oddEven = even > 0 ? odd / even : 1;
  }
  // vibrato: pitch wobble over the first 300 ms (pitched sounds only)
  let vibratoCents = 0;
  if (f0 > 0) {
    const ps: number[] = [];
    for (let t = 0; t < Math.min(lengthMs, 300); t += 20) { const yy = yin(pcm, p0 + Math.round((t / 1000) * sr), Math.round(sr * 0.03), sr); if (yy.clarity >= 0.5) ps.push(1200 * Math.log2(yy.f0 / f0)); }
    if (ps.length >= 5) { const m = ps.reduce((s, x) => s + x, 0) / ps.length; vibratoCents = Math.sqrt(ps.reduce((s, x) => s + (x - m) ** 2, 0) / ps.length); }
  }
  return {
    hardness: +Math.max(0, Math.min(1, 1 - Math.log10(attackMs / 2) / Math.log10(40))).toFixed(2),
    attackMs: +attackMs.toFixed(1), centroid: Math.round(centroid), tiltDbPerOct: +tilt.toFixed(1),
    harmonicity: +y.clarity.toFixed(2), distortion: +distortion.toFixed(2), oddEven: +oddEven.toFixed(2),
    decayDbPerS: +decay.toFixed(1), sustainDb: +sustainDb.toFixed(1), vibratoCents: +vibratoCents.toFixed(1), f0: +f0.toFixed(1),
  };
}

export type InstrumentGuess = 'drums' | 'bass' | 'piano' | 'guitar' | 'synth' | 'pad' | 'vocal' | 'other';

/**
 * A likely kind of sound from its timbre alone. Rules, in order:
 * noise-like -> drums; pitched below 110 Hz, or below 220 Hz and dark and clean -> bass; pitched with vibrato over 15 cents -> vocal;
 * slow attack (over 40 ms) and holding -> pad; hard attack and fading (over 8 dB/s) -> piano when
 * clean, guitar when bright or distorted; holding with rich harmonics -> synth; else other.
 */
export function guessInstrument(t: Timbre, flatness: number): InstrumentGuess {
  if (t.f0 === 0 || flatness > 0.35) return t.harmonicity < 0.5 ? 'drums' : 'other';
  if (t.f0 < 110 || (t.f0 < 220 && t.distortion < 0.3 && t.centroid < 900)) return 'bass';
  if (t.vibratoCents > 15) return 'vocal';
  if (t.attackMs > 40 && t.decayDbPerS < 6 && t.distortion < 0.35) return 'pad';
  if (t.hardness > 0.55 && t.decayDbPerS > 8) return t.distortion > 0.35 || t.centroid > 2500 ? 'guitar' : 'piano';
  if (t.decayDbPerS < 6) return 'synth';
  return 'other';
}
