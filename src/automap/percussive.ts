/**
 * Percussive onsets: harmonic/percussive separation (median filter along time = harmonic, along
 * frequency = percussive, soft masks) on a 5 ms STFT, onsets from the percussive part's spectral
 * flux. On held-out 7K charts the strongest percussive onset within half a fine-grid step tells
 * where ranked mappers write rows better than the main detector (AUC on 1/6 and 1/8 ticks 0.61 vs
 * 0.51, chance; scripts/bench/percussive-auc.ts). Slower than analyze(): a few seconds per song.
 */
import type { Onset } from './analysis';
import { WIN, LATENCY_FRAC } from './analysis';

const N = WIN, BINS = 256; // up to ~5.5 kHz at 22.05 kHz
const L = 8; // median half-width: 17 frames (~85 ms) along time, 17 bins along frequency

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < h; k++) {
        const a = i + k, b = a + h;
        const vr = re[b] * cr - im[b] * ci, vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr; im[b] = im[a] - vi; re[a] += vr; im[a] += vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** median of buf[0..n) (partially reorders buf) */
function median(buf: Float32Array, n: number): number {
  if (n <= 0) return 0;
  for (let m = 0; m < n; m++) if (!Number.isFinite(buf[m])) buf[m] = 0;
  const k = n >> 1;
  let lo = 0, hi = n - 1, guard = 0;
  const maxSteps = n * 4 + 16;
  while (lo < hi && guard++ < maxSteps) {
    const pivot = buf[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (buf[i] < pivot) i++;
      while (buf[j] > pivot) j--;
      if (i <= j) { const t = buf[i]; buf[i] = buf[j]; buf[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  return buf[k];
}

export function percussiveOnsets(samples: Float32Array, sampleRate: number): Onset[] {
  const hop = Math.max(1, Math.round(sampleRate * 0.005));
  const frames = Math.max(0, Math.floor((samples.length - N) / hop));
  if (frames < 3) return [];
  const S = new Float32Array(frames * BINS);
  const win = new Float64Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < N; i++) { re[i] = samples[f * hop + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < BINS; k++) S[f * BINS + k] = Math.hypot(re[k], im[k]);
  }
  const buf = new Float32Array(2 * L + 1);
  const flux = new Float32Array(frames);
  let prev = new Float32Array(BINS), cur = new Float32Array(BINS);
  for (let f = 0; f < frames; f++) {
    for (let k = 0; k < BINS; k++) {
      let n = 0;
      for (let j = Math.max(0, f - L); j <= Math.min(frames - 1, f + L); j++) buf[n++] = S[j * BINS + k];
      const h = median(buf, n);
      n = 0;
      for (let j = Math.max(0, k - L); j <= Math.min(BINS - 1, k + L); j++) buf[n++] = S[f * BINS + j];
      const p = median(buf, n);
      const s = S[f * BINS + k];
      cur[k] = Math.log1p(s * (p * p) / (p * p + h * h + 1e-12));
    }
    if (f) { let sum = 0; for (let k = 0; k < BINS; k++) { const d = cur[k] - prev[k]; if (d > 0) sum += d; } flux[f] = sum; }
    const t = prev; prev = cur; cur = t;
  }
  let mx = 0; for (const v of flux) if (v > mx) mx = v;
  if (mx <= 0) return [];
  const out: Onset[] = [];
  const w = 3, avg = 40; // +-15 ms peak, +-200 ms mean
  const ps = new Float64Array(frames + 1); for (let i = 0; i < frames; i++) ps[i + 1] = ps[i] + flux[i];
  const at = N * LATENCY_FRAC; // where in the window a flux peak shows up (same calibration as analyze)
  for (let f = 1; f < frames - 1; f++) {
    let peak = true;
    for (let j = Math.max(0, f - w); j <= Math.min(frames - 1, f + w); j++) if (flux[j] > flux[f]) { peak = false; break; }
    if (!peak) continue;
    const lo = Math.max(0, f - avg), hi = Math.min(frames, f + avg + 1);
    const mean = (ps[hi] - ps[lo]) / (hi - lo);
    if (flux[f] > mean * 1.3 && flux[f] > mx * 0.03) out.push({ time: (f * hop + at) / sampleRate * 1000, strength: flux[f] / mx, centroid: 0.5, frame: f });
  }
  return out;
}
