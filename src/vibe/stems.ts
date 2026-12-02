/**
 * Multi-stem input for Strict Vibe Mapping v2.
 *
 * A mono stem carries no stereo position of its own, so on its own every one of its sounds is
 * centred (method 'mono'). When the stereo mix the stems were made into is available, each stem's
 * place in that mix is MEASURED, not chosen: the mix is modelled as a linear combination of the
 * stems,
 *
 *   mixL[n] ≈ Σ_s gL_s · stem_s[n],   mixR[n] ≈ Σ_s gR_s · stem_s[n],
 *
 * solved by least squares (normal equations, tiny ridge for doubled stems). The stem's position
 * is the inverse equal-power pan law of its two gains, the same law used for sounds measured in a
 * stereo mix, and the fit's share of explained mix energy is its confidence. Stems that are
 * themselves stereo keep their own per-sound positions and need no placement.
 *
 * No learned parameters, no pattern or lane template; a placement can also be declared by the
 * caller (e.g. the positions in their own DAW session), and every event records which it was.
 */
import type { VibeInput } from './index';

export interface StemPlacement {
  name: string;
  /** amplitude gains of the stem in the mix (left, right) */
  gainL: number;
  gainR: number;
  /** -1 (left) … 1 (right) */
  pan: number;
  /** 0 … 1: share of the mix energy the stem model explains (whole fit) */
  confidence: number;
  method: 'stem-mix' | 'stem-declared';
}

/** Equal-power pan law inverted from amplitude gains (identical to the engine's power-share law). */
export function panFromGains(gL: number, gR: number): number {
  const l = gL * gL, r = gR * gR;
  return l + r > 0 ? (Math.asin(Math.max(-1, Math.min(1, (r - l) / (r + l)))) * 2) / Math.PI : 0;
}

function solve(A: Float64Array[], b: Float64Array): Float64Array {
  const n = b.length;
  const M = A.map((row, i) => {
    const r = new Float64Array(n + 1);
    r.set(row);
    r[n] = b[i];
    return r;
  });
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-300) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / d;
      if (k === 0) continue;
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return Float64Array.from({ length: n }, (_, i) => (Math.abs(M[i][i]) < 1e-300 ? 0 : M[i][n] / M[i][i]));
}

/**
 * Measure where each mono stem sits in the stereo mix. Stems and mix must share the sample rate
 * and start (sample-aligned, as exported from one session); lengths may differ (shortest wins).
 */
export function measureStemPlacement(
  stems: { name: string; samples: Float32Array }[],
  mixL: Float32Array,
  mixR: Float32Array,
): StemPlacement[] {
  const k = stems.length;
  if (!k) return [];
  const n = Math.min(mixL.length, mixR.length, ...stems.map((s) => s.samples.length));
  const G = Array.from({ length: k }, () => new Float64Array(k));
  const bL = new Float64Array(k);
  const bR = new Float64Array(k);
  let mixE = 0;
  const x = stems.map((s) => s.samples);
  for (let i = 0; i < n; i++) {
    const l = mixL[i], r = mixR[i];
    mixE += l * l + r * r;
    for (let a = 0; a < k; a++) {
      const va = x[a][i];
      if (va === 0) continue;
      bL[a] += va * l;
      bR[a] += va * r;
      const row = G[a];
      for (let c = a; c < k; c++) row[c] += va * x[c][i];
    }
  }
  let trace = 0;
  for (let a = 0; a < k; a++) {
    for (let c = 0; c < a; c++) G[a][c] = G[c][a];
    trace += G[a][a];
  }
  const ridge = 1e-9 * (trace / k || 1);
  for (let a = 0; a < k; a++) G[a][a] += ridge;
  const gL = solve(G, bL);
  const gR = solve(G, bR);
  // residual energy = |m|^2 - 2 g.b + g^T G g  (per channel)
  const quad = (g: Float64Array, b: Float64Array) => {
    let gb = 0, gGg = 0;
    for (let a = 0; a < k; a++) {
      gb += g[a] * b[a];
      for (let c = 0; c < k; c++) gGg += g[a] * G[a][c] * g[c];
    }
    return -2 * gb + gGg;
  };
  const resid = Math.max(0, mixE + quad(gL, bL) + quad(gR, bR));
  const confidence = mixE > 0 ? Math.max(0, Math.min(1, 1 - resid / mixE)) : 0;
  return stems.map((s, i) => {
    const l = Math.max(0, gL[i]);
    const r = Math.max(0, gR[i]);
    return { name: s.name, gainL: l, gainR: r, pan: +panFromGains(l, r).toFixed(3), confidence: +confidence.toFixed(3), method: 'stem-mix' };
  });
}

/**
 * Build engine inputs for mono stems, each carrying its measured (or declared) place in the mix.
 * `placements` defaults to `measureStemPlacement` against `mix` when one is given.
 */
export function stemInputs(
  stems: { name: string; samples: Float32Array }[],
  rate: number,
  opts: { mix?: { left: Float32Array; right: Float32Array }; placements?: StemPlacement[] } = {},
): VibeInput[] {
  const placements = opts.placements ?? (opts.mix ? measureStemPlacement(stems, opts.mix.left, opts.mix.right) : undefined);
  return stems.map((s, i) => ({
    name: s.name,
    rate,
    left: s.samples,
    right: null,
    info: { kind: 'recorded-stem' as const },
    placement: placements?.[i],
  }));
}
