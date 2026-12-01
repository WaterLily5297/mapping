/**
 * Frames of the left and right power spectra, with sizes defined in milliseconds so that every
 * sample rate gives the same analysis: a Hann window of WIN_MS, one frame every HOP_MS, the FFT
 * length the next power of two (zero-padded). Bins are addressed by frequency (Hz), never by index
 * alone, so 22.05, 44.1 and 48 kHz audio describe a sound the same way.
 */
import { fftInPlace } from '../automap/analysis';

export const WIN_MS = 46.4;
export const HOP_MS = 5;
/** the short window used to place a start precisely, and its step */
export const SHORT_WIN_MS = 8;
export const SHORT_HOP_MS = 0.5;

const pow2 = (n: number) => { let p = 1; while (p < n) p <<= 1; return p; };
const hann = (n: number) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n));

export interface Analyzer {
  rate: number;
  win: number;
  n: number;
  hzPerBin: number;
  bins: number;
  /** power spectrum of the window starting at sample s0 (zero outside the signal) */
  power(x: Float32Array, s0: number, out?: Float32Array): Float32Array;
  binOf(hz: number): number;
  hzOf(bin: number): number;
}

export function analyzer(rate: number, winMs = WIN_MS): Analyzer {
  const win = Math.max(16, Math.round((winMs * rate) / 1000)), n = pow2(win), w = hann(win);
  const re = new Float64Array(n), im = new Float64Array(n), bins = n / 2, hzPerBin = rate / n;
  return {
    rate, win, n, hzPerBin, bins,
    power(x, s0, out = new Float32Array(bins)) {
      re.fill(0); im.fill(0);
      for (let i = 0; i < win; i++) { const v = x[s0 + i]; if (v !== undefined) re[i] = v * w[i]; }
      fftInPlace(re, im);
      for (let k = 0; k < bins; k++) out[k] = re[k] * re[k] + im[k] * im[k];
      return out;
    },
    binOf: (hz) => Math.max(0, Math.min(bins - 1, Math.round(hz / hzPerBin))),
    hzOf: (b) => b * hzPerBin,
  };
}

/** the fraction of a Hann window's energy weight in its first u (0 … 1) of the window */
function hannShare(u: number): number {
  const steps = 400; let part = 0, all = 0;
  for (let i = 0; i < steps; i++) { const x = (i + 0.5) / steps, w = (0.5 - 0.5 * Math.cos(2 * Math.PI * x)) ** 2; all += w; if (x < u) part += w; }
  return part / all;
}
/**
 * Where, in a window, a sound that stops dead leaves `share` of the window's steady energy: a frame
 * starting at s has fallen to that share when the sound stopped at s + u·window. Used to turn the
 * frame where a sound's energy crossed its end level into the time the sound ended.
 */
export function stopPoint(share: number): number {
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (hannShare(m) < share) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
