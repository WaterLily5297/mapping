/**
 * Frequency-adaptive fine envelopes for Vibe Mapping v2 (the second analysis resolution).
 *
 * The 46.4 ms frame analysis cannot tell a strike from an interference (beat) swell when both
 * change the level within one frame. Here the amplitude of a sound's own partials is demodulated
 * directly at their continuous frequencies with a Hann window whose length depends on the pitch:
 *
 *   Tw = clamp(FINE_CYCLES / f0, FINE_MIN_MS, FINE_MAX_MS)
 *
 * so a 330 Hz note is followed with ~9 ms resolution, while a 47 Hz sub-bass is followed with a
 * ~64 ms window that still separates it from its own 2nd harmonic. (Low notes get long windows,
 * high notes short ones: the time/frequency trade-off is chosen per sound, not per song.)
 *
 * Pure arithmetic on the input samples; no learned parameters, no tempo, no beat grid.
 */

/** Analysis cycles of f0 per fine window (main lobe half-width = 2 / Tw = 2 f0 / FINE_CYCLES < f0). */
export const FINE_CYCLES = 3;
export const FINE_MIN_MS = 6;
export const FINE_MAX_MS = 72;

export function fineWindowMs(f0: number | null): number {
  if (!f0 || !(f0 > 0)) return FINE_MIN_MS;
  return Math.max(FINE_MIN_MS, Math.min(FINE_MAX_MS, (1000 * FINE_CYCLES) / f0));
}

export interface FineEnvelope {
  /** window length used (ms) */
  winMs: number;
  /** grid step (ms) */
  stepMs: number;
  /** window-centre times (ms, signal clock) */
  t: Float64Array;
  /** amplitude (sqrt of stereo-projected demodulated power summed over the partials) */
  amp: Float64Array;
}

/** Per-envelope constants (window, partial rotations, scratch buffers) shared by all its points. */
export interface EnvelopeSetup {
  win: number;
  w: Float64Array;
  inv: number;
  proj: number;
  wl: number;
  wr: number;
  rate: number;
  hzs: number[];
  cosT: number[];
  sinT: number[];
  rotC: Float64Array[];
  rotS: Float64Array[];
  wL: Float64Array;
  wR: Float64Array;
}

export function envelopeSetup(rate: number, partialsHz: number[], wl: number, wr: number, winMs: number): EnvelopeSetup {
  const win = Math.max(8, Math.round((winMs * rate) / 1000));
  const w = hannOf(win);
  let sumW = 0;
  for (let i = 0; i < win; i++) sumW += w[i];
  const inv = 1 / Math.max(1e-12, sumW * sumW);
  const proj = Math.max(0.25, wl * wl + wr * wr);
  const hzs = partialsHz.filter((hz) => hz > 0 && hz < rate / 2);
  const cosT = hzs.map((hz) => Math.cos((2 * Math.PI * hz) / rate));
  const sinT = hzs.map((hz) => Math.sin((2 * Math.PI * hz) / rate));
  // The rotation of a window that starts inside the signal (i0 = 0) is the same at every grid
  // point: generate it once per partial with the same recurrence as the general loop (identical
  // values); the windowed samples are then formed once per point for all partials.
  const rotC: Float64Array[] = [], rotS: Float64Array[] = [];
  for (let p = 0; p < hzs.length; p++) {
    const c = new Float64Array(win), sn = new Float64Array(win);
    let cr = Math.cos(0), si = Math.sin(0);
    const cs = cosT[p], ss = sinT[p];
    for (let i = 0; i < win; i++) {
      c[i] = cr;
      sn[i] = si;
      const ncr = cr * cs - si * ss;
      si = cr * ss + si * cs;
      cr = ncr;
    }
    rotC.push(c);
    rotS.push(sn);
  }
  return { win, w, inv, proj, wl, wr, rate, hzs, cosT, sinT, rotC, rotS, wL: new Float64Array(win), wR: new Float64Array(win) };
}

/** Amplitude of one fine-envelope point (window centre tc, signal ms). */
export function envelopePoint(c: EnvelopeSetup, L: Float32Array, R: Float32Array, tc: number): number {
  const { win, w, inv, proj, wl, wr, rate, hzs, cosT, sinT, wL, wR } = c;
  const s0 = Math.round((tc * rate) / 1000 - win / 2);
  const i0 = Math.max(0, -s0);
  const i1 = Math.min(win, L.length - s0);
  let e = 0;
  if (i0 === 0) {
    for (let i = 0; i < i1; i++) {
      wL[i] = L[s0 + i] * w[i];
      wR[i] = R[s0 + i] * w[i];
    }
    for (let p = 0; p < hzs.length; p++) {
      const [reL, imL, reR, imR] = demodRotated(wL, wR, c.rotC[p], c.rotS[p], i1);
      e += ((wl * (reL * reL + imL * imL) + wr * (reR * reR + imR * imR)) * inv) / proj;
    }
    return Math.sqrt(Math.max(0, e));
  }
  for (let p = 0; p < hzs.length; p++) {
    const omega = (2 * Math.PI * hzs[p]) / rate;
    let cr = Math.cos(omega * i0), si = Math.sin(omega * i0);
    const cs = cosT[p], ss = sinT[p];
    let reL = 0, imL = 0, reR = 0, imR = 0;
    for (let i = i0; i < i1; i++) {
      const lv = L[s0 + i] * w[i];
      const rv = R[s0 + i] * w[i];
      reL += lv * cr;
      imL -= lv * si;
      reR += rv * cr;
      imR -= rv * si;
      const ncr = cr * cs - si * ss;
      si = cr * ss + si * cs;
      cr = ncr;
    }
    e += ((wl * (reL * reL + imL * imL) + wr * (reR * reR + imR * imR)) * inv) / proj;
  }
  return Math.sqrt(Math.max(0, e));
}

/** Number of grid points of an envelope from t0 to t1. */
export function envelopeCount(t0: number, t1: number, stepMs: number): number {
  return Math.max(1, Math.floor((t1 - t0) / stepMs) + 1);
}

/** Same signature as `fineEnvelope`: lets a caller compute the points elsewhere (e.g. in parallel). */
export type FineEnvelopeFn = typeof fineEnvelope;

/**
 * Amplitude envelope of the given partials (Hz) between t0 and t1 (window centres, signal ms),
 * projected on the sound's stereo weights (wl, wr).
 */
export function fineEnvelope(
  L: Float32Array,
  R: Float32Array,
  rate: number,
  partialsHz: number[],
  wl: number,
  wr: number,
  winMs: number,
  t0: number,
  t1: number,
  stepMs = 1,
): FineEnvelope {
  const c = envelopeSetup(rate, partialsHz, wl, wr, winMs);
  const count = envelopeCount(t0, t1, stepMs);
  const t = new Float64Array(count);
  const amp = new Float64Array(count);
  for (let j = 0; j < count; j++) {
    const tc = t0 + j * stepMs;
    t[j] = tc;
    amp[j] = envelopePoint(c, L, R, tc);
  }
  return { winMs, stepMs, t, amp };
}

const demodOut = new Float64Array(4);
/** Demodulate pre-windowed samples with a precomputed rotation (same operation order as the recurrence loop). */
function demodRotated(wL: Float64Array, wR: Float64Array, c: Float64Array, sn: Float64Array, n: number): Float64Array {
  let reL = 0, imL = 0, reR = 0, imR = 0;
  for (let i = 0; i < n; i++) {
    const lv = wL[i], rv = wR[i], cr = c[i], si = sn[i];
    reL += lv * cr;
    imL -= lv * si;
    reR += rv * cr;
    imR -= rv * si;
  }
  demodOut[0] = reL;
  demodOut[1] = imL;
  demodOut[2] = reR;
  demodOut[3] = imR;
  return demodOut;
}

export interface StepRise {
  /** signal ms where the rise starts (window centre before the jump) */
  atMs: number;
  /** amplitude jump across one window, relative to the level after it */
  jump: number;
  /** jump divided by the amplitude change over the window before it (smooth-envelope prediction) */
  sharpness: number;
}

/**
 * Strongest step-like rise of a fine envelope: the jump A(t + Tw) - A(t) compared with how much
 * the envelope was already moving over the two windows before t (max - min). A strike adds energy
 * within one window on an envelope that was flat or slowly decaying (sharpness >> 1); an
 * interference swell or the turn-round of a beat null moves as much before as during (~1).
 */
export function strongestStep(env: FineEnvelope, fromMs: number, toMs: number): StepRise | null {
  const k = Math.max(1, Math.round(env.winMs / env.stepMs));
  const { t, amp } = env;
  let best: StepRise | null = null;
  for (let j = 2 * k; j + k < amp.length; j++) {
    if (t[j] < fromMs || t[j] > toMs) continue;
    const after = amp[j + k];
    if (after <= 0) continue;
    const d = after - amp[j];
    if (d <= 0) continue;
    // How much the envelope was already moving over the two windows before the rise. A beat null
    // (fall then rise) or an ongoing swell moves as much as the rise itself; a strike on a flat
    // or slowly decaying sound does not.
    let lo = Infinity, hi = -Infinity;
    for (let i = j - 2 * k; i <= j; i++) {
      if (amp[i] < lo) lo = amp[i];
      if (amp[i] > hi) hi = amp[i];
    }
    const jump = d / after;
    const sharpness = d / Math.max(1e-12, hi - lo, 0.02 * after);
    if (!best || jump * Math.min(sharpness, 8) > best.jump * Math.min(best.sharpness, 8)) {
      best = { atMs: t[j], jump, sharpness };
    }
  }
  return best;
}

/**
 * 10% -> 90% rise time (ms) of a fine envelope from the minimum before `nearMs` up to the
 * following maximum (within `spanMs`). Returns null when there is no rise.
 */
export function riseTimeMs(env: FineEnvelope, nearMs: number, spanMs: number): number | null {
  const { t, amp } = env;
  let jMin = -1;
  for (let j = 0; j < amp.length; j++) {
    if (t[j] < nearMs - spanMs / 2 || t[j] > nearMs + spanMs / 4) continue;
    if (jMin < 0 || amp[j] < amp[jMin]) jMin = j;
  }
  if (jMin < 0) return null;
  let jMax = jMin;
  for (let j = jMin; j < amp.length && t[j] <= t[jMin] + spanMs; j++) if (amp[j] > amp[jMax]) jMax = j;
  if (jMax === jMin) return null;
  const lo = amp[jMin], hi = amp[jMax];
  const cross = (p: number) => {
    const lvl = lo + p * (hi - lo);
    for (let j = jMin; j < jMax; j++) {
      if (amp[j] <= lvl && amp[j + 1] >= lvl) {
        const a = amp[j + 1] - amp[j];
        return t[j] + (a > 0 ? (lvl - amp[j]) / a : 0) * (t[j + 1] - t[j]);
      }
    }
    return t[jMax];
  };
  return cross(0.9) - cross(0.1);
}

const hannCache = new Map<number, Float64Array>();
function hannOf(n: number): Float64Array {
  let w = hannCache.get(n);
  if (!w) {
    w = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n));
    hannCache.set(n, w);
  }
  return w;
}

/** Window used to re-measure a partial's frequency precisely (main lobe ±21.6 Hz, peak to ~0.3 Hz). */
export const PRECISE_WIN_MS = 92.8;

/**
 * Precise frequency (Hz) of the partial nearest `hz0`, by the phase advance of its Hann-windowed
 * DFT coefficient at hz0 between two windows `win / 8` samples apart (phase-vocoder estimate):
 *   f = (arg(X2 * conj(X1)) + 2πm) * rate / (2π Δ),   m chosen so that f is nearest hz0.
 * Unambiguous within ±rate / (2Δ) of hz0 (±43 Hz for the 92.8 ms window), i.e. well beyond the
 * frame analysis' bin error. Window starts at `startMs` on `mid` (L + R).
 */
export function preciseFrequency(mid: Float32Array, rate: number, hz0: number, startMs: number, winMs: number): number {
  const win = Math.max(16, Math.round((winMs * rate) / 1000));
  const delta = Math.max(1, win >> 3);
  const s0 = Math.round((startMs * rate) / 1000);
  if (s0 < 0 || s0 + delta + win > mid.length) return hz0;
  const om = (2 * Math.PI * hz0) / rate;
  const cs = Math.cos(om), sn = Math.sin(om);
  const w = hannOf(win);
  const dft = (start: number): [number, number] => {
    let cr = 1, si = 0, re = 0, im = 0;
    for (let i = 0; i < win; i++) {
      const v = mid[start + i] * w[i];
      re += v * cr;
      im -= v * si;
      const n = cr * cs - si * sn;
      si = cr * sn + si * cs;
      cr = n;
    }
    return [re, im];
  };
  const [r1, i1] = dft(s0);
  const [r2, i2] = dft(s0 + delta);
  if (r1 * r1 + i1 * i1 <= 0 || r2 * r2 + i2 * i2 <= 0) return hz0;
  const dphi = Math.atan2(i2 * r1 - r2 * i1, r2 * r1 + i2 * i1);
  const cycle = rate / delta;
  const base = (dphi / (2 * Math.PI)) * cycle;
  const m = Math.round((hz0 - base) / cycle);
  return base + m * cycle;
}
