/**
 * Sample-rate-invariant spectral analysis for Vibe Mapping v2.
 *
 * Window length and hop are defined in milliseconds (WIN_MS, HOP_MS) and every bin power is
 * Parseval-normalized:
 *
 *   P_norm[k] = (2 / (N * sum(w[i]^2))) * |X[k]|^2
 *
 * so that sum_{k=0}^{N/2-1} P_norm[k] equals the window-weighted mean-square amplitude of the
 * signal, completely independent of sample rate (22.05 / 44.1 / 48 kHz), window length W, and
 * zero-padded FFT length N. Integrating P_norm over a fixed Hz lobe half-width (LOBE_HALF_HZ)
 * yields identical sinusoidal energy across all sample rates.
 */
import { fftComplex, fftPlan, stereoPowerFromPacked } from './fft';

export const WIN_MS = 46.4;
export const HOP_MS = 5;
export const SHORT_WIN_MS = 8;
export const SHORT_HOP_MS = 0.5;
/** Analysis frequency band capped below 22.05 kHz Nyquist so 22.05 / 44.1 / 48 kHz agree. */
export const MIN_ANALYSIS_HZ = 30;
export const MAX_ANALYSIS_HZ = 10_500;
/** Half-width in Hz of a 46.4 ms Hann window's main lobe (covers ~98% of a pure tone's energy). */
export const LOBE_HALF_HZ = 26;

const pow2 = (n: number) => {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
};

const hann = (n: number) =>
  Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n));

export interface Analyzer {
  rate: number;
  win: number;
  n: number;
  hzPerBin: number;
  bins: number;
  minBin: number;
  maxBin: number;
  /** number of bins on each side of a peak covering LOBE_HALF_HZ */
  lobeHalfBins: number;
  /** Parseval-normalized one-sided power spectrum starting at sample s0 (zero outside signal) */
  power(x: Float32Array, s0: number, out?: Float32Array): Float32Array;
  /**
   * Parseval-normalized power spectra of two channels at the same frame, computed with ONE packed
   * complex FFT (identical to two `power` calls up to floating-point rounding).
   */
  powerStereo(l: Float32Array, r: Float32Array, s0: number, outL: Float32Array, outR: Float32Array): void;
  binOf(hz: number): number;
  hzOf(bin: number): number;
}

export function analyzer(rate: number, winMs = WIN_MS): Analyzer {
  const win = Math.max(16, Math.round((winMs * rate) / 1000));
  const n = pow2(win);
  const w = hann(win);
  let sumW2 = 0;
  for (let i = 0; i < win; i++) sumW2 += w[i] * w[i];
  // Parseval scale: sum_{k=0}^{n/2-1} P_norm[k] = sum((x*w)^2) / sum(w^2)
  const norm = 2 / (n * Math.max(sumW2, 1e-12));
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const plan = fftPlan(n);
  const bins = n >> 1;
  const hzPerBin = rate / n;
  const maxHz = Math.min(MAX_ANALYSIS_HZ, rate * 0.46);
  const minBin = Math.max(2, Math.floor(MIN_ANALYSIS_HZ / hzPerBin));
  const maxBin = Math.min(bins - 3, Math.ceil(maxHz / hzPerBin));
  const lobeHalfBins = Math.max(1, Math.round(LOBE_HALF_HZ / hzPerBin));
  return {
    rate,
    win,
    n,
    hzPerBin,
    bins,
    minBin,
    maxBin,
    lobeHalfBins,
    power(x, s0, out = new Float32Array(bins)) {
      re.fill(0);
      im.fill(0);
      const len = x.length;
      const start = Math.max(0, -s0);
      const end = Math.min(win, len - s0);
      for (let i = start; i < end; i++) re[i] = x[s0 + i] * w[i];
      fftComplex(plan, re, im);
      for (let k = 0; k < bins; k++) out[k] = (re[k] * re[k] + im[k] * im[k]) * norm;
      return out;
    },
    powerStereo(l, r, s0, outL, outR) {
      // Windowed samples are written straight to their bit-reversed positions (every position is
      // written, zero outside the window/signal), so neither a clear nor a permutation pass is needed.
      const rev = plan.rev;
      const start = Math.max(0, -s0);
      const end = Math.min(win, Math.min(l.length, r.length) - s0);
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (i >= start && i < end) {
          re[j] = l[s0 + i] * w[i];
          im[j] = r[s0 + i] * w[i];
        } else {
          re[j] = 0;
          im[j] = 0;
        }
      }
      stereoPowerFromPacked(plan, re, im, norm, bins, outL, outR, true);
    },
    binOf: (hz) => Math.max(0, Math.min(bins - 1, Math.round(hz / hzPerBin))),
    hzOf: (b) => b * hzPerBin,
  };
}

/**
 * Fast, sample-rate-invariant onset time refinement around `tDetectMs` using an 8 ms Hann window.
 *
 * - For pitched/narrowband components: evaluates exact demodulated energy at the top 3 partial
 *   frequencies (continuous Hz, independent of FFT bin quantization!) on a 1 ms grid then refines
 *   on a 0.25 ms grid around the steepest slope.
 * - For unpitched/broadband components: evaluates weighted L/R short-window energy in the band via
 *   the short analyzer on a 1 ms grid then refines to 0.5 ms.
 */
/** Hann window of the short onset analysis (SHORT_WIN_MS) at a sample rate. */
export function shortHannOf(rate: number): Float64Array {
  const shortWin = Math.max(16, Math.round((SHORT_WIN_MS * rate) / 1000));
  return Float64Array.from({ length: shortWin }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / shortWin));
}

/** Constants of the pitched onset curve of one component (partials, weights, rotations). */
export interface OnsetSetup {
  rate: number;
  hzs: number[];
  wl: number;
  wr: number;
  invSumW2: number;
  shortHann: Float64Array;
  omegas: number[];
  cSteps: number[];
  sSteps: number[];
  rotC: Float64Array[];
  rotS: Float64Array[];
  bufL: Float64Array;
  bufR: Float64Array;
}

export function onsetSetup(rate: number, hzs: number[], wl: number, wr: number, shortHann: Float64Array, invSumW2: number): OnsetSetup {
  const shortWin = shortHann.length;
  const omegas = hzs.map((hz) => (2 * Math.PI * hz) / rate);
  const cSteps = omegas.map(Math.cos);
  const sSteps = omegas.map(Math.sin);
  // Rotations of a window lying inside the signal (i0 = 0), generated once with the same
  // recurrence as the general loop (identical values).
  const rotC: Float64Array[] = [], rotS: Float64Array[] = [];
  for (let p = 0; p < hzs.length; p++) {
    const c = new Float64Array(shortWin), sn = new Float64Array(shortWin);
    let cr = Math.cos(omegas[p] * 0), si = Math.sin(omegas[p] * 0);
    const cStep = cSteps[p], sStep = sSteps[p];
    for (let i = 0; i < shortWin; i++) {
      c[i] = cr;
      sn[i] = si;
      const ncr = cr * cStep - si * sStep;
      si = cr * sStep + si * cStep;
      cr = ncr;
    }
    rotC.push(c);
    rotS.push(sn);
  }
  return { rate, hzs, wl, wr, invSumW2, shortHann, omegas, cSteps, sSteps, rotC, rotS, bufL: new Float64Array(shortWin), bufR: new Float64Array(shortWin) };
}

/** Projected energy of the component's partials in the short window centred at tMs. */
export function onsetPoint(c: OnsetSetup, L: Float32Array, R: Float32Array, tMs: number): number {
  const { rate, shortHann, wl, wr, invSumW2, bufL, bufR, rotC, rotS, omegas, cSteps, sSteps } = c;
  const shortWin = shortHann.length;
  const s0 = Math.round((tMs * rate) / 1000 - shortWin / 2);
  let energy = 0;
  const i0 = Math.max(0, -s0);
  const i1 = Math.min(shortWin, L.length - s0);
  if (i0 === 0) {
    for (let i = 0; i < i1; i++) {
      const w = shortHann[i];
      bufL[i] = L[s0 + i] * w;
      bufR[i] = R[s0 + i] * w;
    }
    for (let p = 0; p < omegas.length; p++) {
      const cc = rotC[p], sn = rotS[p];
      let reL = 0, imL = 0, reR = 0, imR = 0;
      for (let i = 0; i < i1; i++) {
        const lv = bufL[i], rv = bufR[i], cr = cc[i], si = sn[i];
        reL += lv * cr;
        imL -= lv * si;
        reR += rv * cr;
        imR -= rv * si;
      }
      energy += (wl * (reL * reL + imL * imL) + wr * (reR * reR + imR * imR)) * invSumW2;
    }
    return energy;
  }
  for (let p = 0; p < omegas.length; p++) {
    const omega = omegas[p];
    const cStep = cSteps[p], sStep = sSteps[p];
    // Starting phasor at i0
    let cr = Math.cos(omega * i0), si = Math.sin(omega * i0);
    let reL = 0, imL = 0, reR = 0, imR = 0;
    for (let i = i0; i < i1; i++) {
      const w = shortHann[i];
      const lv = L[s0 + i] * w;
      const rv = R[s0 + i] * w;
      reL += lv * cr;
      imL -= lv * si;
      reR += rv * cr;
      imR -= rv * si;
      const ncr = cr * cStep - si * sStep;
      si = cr * sStep + si * cStep;
      cr = ncr;
    }
    energy += (wl * (reL * reL + imL * imL) + wr * (reR * reR + imR * imR)) * invSumW2;
  }
  return energy;
}

export function refineStartMs(
  L: Float32Array,
  R: Float32Array,
  rate: number,
  tDetectMs: number,
  peaks: { hz: number; e: number }[],
  wl: number,
  wr: number,
  noisy: boolean,
  shortAn: Analyzer,
  shortHann: Float64Array,
  shortSumW: number,
  shortBufL: Float32Array,
  shortBufR: Float32Array,
  searchLoMs = tDetectMs - 10,
  searchHiMs = tDetectMs + WIN_MS + 6,
): { startMs: number; peakMs: number } {
  const shortWin = shortHann.length;
  const invSumW2 = 1 / Math.max(shortSumW * shortSumW, 1e-12);
  // Top 3 strongest partials (continuous-frequency Hann-windowed DFT magnitude squared), chosen once
  const top = peaks.length <= 3 ? peaks : [...peaks].sort((a, b) => b.e - a.e).slice(0, 3);
  const pitched = !noisy && peaks.length > 0;
  const rs = pitched ? onsetSetup(rate, top.map((p) => p.hz), wl, wr, shortHann, invSumW2) : null;
  const evalPoint = (tMs: number): number => {
    if (rs) return onsetPoint(rs, L, R, tMs);
    const s0 = Math.round((tMs * rate) / 1000 - shortWin / 2);
    // Broadband / unpitched: short-window normalized spectral energy across component bins
    shortAn.powerStereo(L, R, s0, shortBufL, shortBufR);
    let e = 0;
    const lo = Math.max(shortAn.minBin, shortAn.binOf(Math.min(...peaks.map((p) => p.hz)) - 120));
    const hi = Math.min(shortAn.maxBin, shortAn.binOf(Math.max(...peaks.map((p) => p.hz)) + 120));
    for (let b = lo; b <= hi; b++) e += wl * shortBufL[b] + wr * shortBufR[b];
    return e;
  };
  const scan = (ts: number[]): number[] => ts.map(evalPoint);

  // Coarse 1 ms scan across window
  const coarseStep = 1.0;
  const times: number[] = [];
  for (let t = searchLoMs; t <= searchHiMs; t += coarseStep) times.push(t);
  const curve = scan(times);
  if (curve.length < 5) return { startMs: Math.max(0, tDetectMs), peakMs: Math.max(0, tDetectMs) };

  let peakIdx = 0;
  for (let i = 1; i < curve.length; i++) if (curve[i] > curve[peakIdx]) peakIdx = i;
  const peakVal = curve[peakIdx];

  // Find steepest linear energy rise leading up to the peak (or first dominant climb)
  let best = 0;
  let bestSlope = -Infinity;
  const limit = Math.min(curve.length - 3, Math.max(4, peakIdx + 2));
  for (let i = 2; i < limit; i++) {
    const slope = curve[i + 2] + curve[i + 1] - (curve[i - 1] + curve[i - 2]);
    if (slope > bestSlope) {
      bestSlope = slope;
      best = i;
    }
  }
  const coarseT = times[best] ?? tDetectMs;

  // Fine 0.25 ms refinement around coarseT (±3 ms)
  const fineStep = 0.25;
  const fTimes: number[] = [];
  for (let t = coarseT - 3; t <= coarseT + 3; t += fineStep) fTimes.push(t);
  const fCurve = scan(fTimes);
  let fBest = 0;
  let fSlope = -Infinity;
  for (let i = 2; i < fCurve.length - 2; i++) {
    const slope = fCurve[i + 2] + fCurve[i + 1] - (fCurve[i - 1] + fCurve[i - 2]);
    if (slope > fSlope) {
      fSlope = slope;
      fBest = i;
    }
  }
  // If soft swell (peak far after steepest point), also guard against picking noise before rise
  let startMs = fTimes[fBest] ?? coarseT;
  if (peakVal > 0 && (fCurve[fBest] ?? 0) < 0.01 * peakVal) {
    // Walk forward until energy reaches 5% of peak
    for (let i = 0; i < curve.length; i++) {
      if (curve[i] >= 0.05 * peakVal) {
        startMs = times[i];
        break;
      }
    }
  }
  return {
    startMs: Math.max(0, startMs),
    peakMs: Math.max(startMs, times[peakIdx] ?? startMs),
  };
}

/** Fraction of a Hann window's squared weight in its first u (0 … 1) of the window. */
function hannShare(u: number): number {
  const steps = 400;
  let part = 0, all = 0;
  for (let i = 0; i < steps; i++) {
    const x = (i + 0.5) / steps;
    const w = (0.5 - 0.5 * Math.cos(2 * Math.PI * x)) ** 2;
    all += w;
    if (x < u) part += w;
  }
  return part / all;
}

/**
 * Where inside a window a sound that stops leaves `share` of its steady energy:
 * a frame starting at s drops to `share` when the sound stopped at s + u * WIN_MS.
 */
export function stopPoint(share: number): number {
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (hannShare(m) < share) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}
