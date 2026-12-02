/**
 * Planned radix-2 FFT for Vibe Mapping v2.
 *
 * - Bit-reversal permutation and twiddle factors are precomputed once per size (no per-call
 *   trigonometry, no per-swap allocation).
 * - Two real channels are transformed with ONE complex FFT: z = l + i*r, then
 *     L[k] = (Z[k] + conj(Z[N-k])) / 2,   R[k] = (Z[k] - conj(Z[N-k])) / (2i).
 *   This halves the FFT work for stereo input and is exact up to floating-point rounding.
 *
 * Pure arithmetic, no external code or data.
 */

export interface FftPlan {
  n: number;
  rev: Uint32Array;
  /** cos(-2πk/n), sin(-2πk/n) for k < n/2 */
  wr: Float64Array;
  wi: Float64Array;
}

const plans = new Map<number, FftPlan>();

export function fftPlan(n: number): FftPlan {
  const cached = plans.get(n);
  if (cached) return cached;
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT size must be a power of two, got ${n}`);
  let bits = 0;
  while (1 << bits < n) bits++;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const half = n >> 1;
  const wr = new Float64Array(half);
  const wi = new Float64Array(half);
  for (let k = 0; k < half; k++) {
    wr[k] = Math.cos((-2 * Math.PI * k) / n);
    wi[k] = Math.sin((-2 * Math.PI * k) / n);
  }
  const plan = { n, rev, wr, wi };
  plans.set(n, plan);
  return plan;
}

/**
 * In-place forward complex FFT (no normalization). Pass `inputBitReversed` when the caller has
 * already stored x[i] at index rev[i] (saves the permutation pass).
 */
export function fftComplex(p: FftPlan, re: Float64Array, im: Float64Array, inputBitReversed = false): void {
  const { n, rev, wr, wi } = p;
  for (let i = 0; i < n && !inputBitReversed; i++) {
    const j = rev[i];
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  // First stage (len = 2): twiddle is 1.
  for (let i = 0; i < n; i += 2) {
    const ar = re[i], ai = im[i], br = re[i + 1], bi = im[i + 1];
    re[i] = ar + br;
    im[i] = ai + bi;
    re[i + 1] = ar - br;
    im[i + 1] = ai - bi;
  }
  // Remaining stages two at a time (radix-2^2 butterflies: 3 complex multiplies per 4 points
  // instead of 4, and half the passes over memory), then a final radix-2 stage if one is left.
  let len = 4;
  for (; len * 2 <= n; len <<= 2) {
    const q = len >> 1; // half of the first merged stage
    const s1 = n / len; // twiddle stride of stage `len`
    const s2 = s1 >> 1; // twiddle stride of stage `2 * len`
    for (let i = 0; i < n; i += len << 1) {
      for (let k = 0; k < q; k++) {
        const i0 = i + k, i1 = i0 + q, i2 = i0 + len, i3 = i2 + q;
        const w1r = wr[k * s1], w1i = wi[k * s1];
        const w2r = wr[k * s2], w2i = wi[k * s2];
        // stage len: (i0, i1) and (i2, i3) with W_len^k
        let xr = re[i1], xi = im[i1];
        const t1r = xr * w1r - xi * w1i, t1i = xr * w1i + xi * w1r;
        xr = re[i3];
        xi = im[i3];
        const t3r = xr * w1r - xi * w1i, t3i = xr * w1i + xi * w1r;
        const b0r = re[i0] + t1r, b0i = im[i0] + t1i;
        const b1r = re[i0] - t1r, b1i = im[i0] - t1i;
        const b2r = re[i2] + t3r, b2i = im[i2] + t3i;
        const b3r = re[i2] - t3r, b3i = im[i2] - t3i;
        // stage 2*len: (i0, i2) with W_2len^k, (i1, i3) with W_2len^(k+len/2) = -i * W_2len^k
        const ur = b2r * w2r - b2i * w2i, ui = b2r * w2i + b2i * w2r;
        const pr = b3r * w2r - b3i * w2i, pi = b3r * w2i + b3i * w2r;
        // v = -i * p
        const vr = pi, vi = -pr;
        re[i0] = b0r + ur;
        im[i0] = b0i + ui;
        re[i2] = b0r - ur;
        im[i2] = b0i - ui;
        re[i1] = b1r + vr;
        im[i1] = b1i + vi;
        re[i3] = b1r - vr;
        im[i3] = b1i - vi;
      }
    }
  }
  for (; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const a = i + k;
        const b = a + half;
        const cr = wr[t], ci = wi[t];
        const xr = re[b], xi = im[b];
        const tr = xr * cr - xi * ci;
        const ti = xr * ci + xi * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/**
 * One-sided power spectra |X_L[k]|^2 * scale and |X_R[k]|^2 * scale (k < bins) of two real
 * signals already loaded as re = l, im = r (optionally in bit-reversed order). `re` and `im` are
 * overwritten.
 */
export function stereoPowerFromPacked(
  p: FftPlan,
  re: Float64Array,
  im: Float64Array,
  scale: number,
  bins: number,
  outL: Float32Array,
  outR: Float32Array,
  inputBitReversed = false,
): void {
  fftComplex(p, re, im, inputBitReversed);
  const n = p.n;
  const q = scale * 0.25;
  for (let k = 0; k < bins; k++) {
    const m = k === 0 ? 0 : n - k;
    const ar = re[k], ai = im[k], br = re[m], bi = im[m];
    const lr = ar + br, li = ai - bi;
    const rr = ai + bi, ri = ar - br;
    outL[k] = (lr * lr + li * li) * q;
    outR[k] = (rr * rr + ri * ri) * q;
  }
}
