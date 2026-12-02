/**
 * Stage 2a of the Vibe Mapping v2 engine: spectral peaks carrying NEW energy in one frame.
 *
 * A pure function of the cached frames (current, one and two analysis windows back), the noise
 * floors and the running masking floor, so it can run on the main thread or ahead of it in the
 * parallel frame pipeline (pipeline.ts) with bit-identical results.
 */
import type { Analyzer } from './spectra';
import type { FrameSlot } from './frames';

export interface Peak {
  bin: number;
  hz: number;
  e: number;
  l: number;
  r: number;
  x: number;
  detector: 'new-energy' | 'swell';
}

const xOf = (l: number, r: number) =>
  l + r > 0 ? (Math.asin(Math.max(-1, Math.min(1, (r - l) / (r + l)))) * 2) / Math.PI : 0;
const db = (x: number) => 10 * Math.log10(Math.max(x, 1e-30));

export interface DetectParams {
  a: Analyzer;
  mono: boolean;
  /** current frame, the frame one window back (lag), and two windows back (lag2; = pre when unavailable) */
  cur: FrameSlot;
  pre: FrameSlot;
  pre2: FrameSlot;
  hasLag2: boolean;
  floorT: Float32Array;
  floorL: Float32Array;
  floorR: Float32Array;
  eps: number;
  gainLin: number;
  swellGainLin: number;
  floorLin: number;
  dynFloor: number;
  binSpread: number;
  nearSpread: number;
  /**
   * true when a live sound already owns bin b (a swell may not start there). Omitted by the
   * parallel frame pipeline: its swell peaks are checked against the live sounds afterwards (the
   * test only gates the swell decision at that bin, so filtering later gives the same peaks).
   */
  heldByLive?: (b: number) => boolean;
}

const LOBE_GAIN_LIN = 10 ** (2.2 / 10);

/**
 * Stage 2a: spectral peaks carrying NEW energy in this frame (total or either channel), or a slow
 * swell against the frame two windows back. Pure function of the cached frames.
 */
export function detectNewEnergyPeaks(p: DetectParams): Peak[] {
  const { a, mono, cur, pre, pre2, hasLag2, floorT, floorL, floorR, eps, gainLin, swellGainLin, floorLin, dynFloor, binSpread, nearSpread } = p;
  const PL = cur.PL, PR = cur.PR, QL = pre.PL, QR = pre.PR, Q2L = pre2.PL, Q2R = pre2.PR;
  const lobePost = cur.lobeT, lobePostL = cur.lobeL, lobePostR = cur.lobeR;
  const lobePreL = pre.lobeL, lobePreR = pre.lobeR;
  const prefPost = cur.prefT, prefPre = pre.prefT, prefPre2 = pre2.prefS;
  const hb = a.lobeHalfBins;
  const minBin = a.minBin, maxBin = a.maxBin, bins = a.bins;

  // Largest energy that is LEAVING a bin within ±binSpread of b. Only bins whose energy is
  // leaving (vibrato/chorus/stopping) mask neighbouring bins; a stationary ringing harmonic does
  // NOT mask a new sound at a neighbouring frequency. Evaluated only for bins that already pass
  // the cheaper lobe tests.
  const movedMaxT = (b: number): number => {
    let m = 0;
    const e = Math.min(maxBin, b + binSpread);
    for (let k = Math.max(minBin, b - binSpread); k <= e; k++) {
      const preB = QL[k] + QR[k];
      if (PL[k] + PR[k] < 0.85 * preB) {
        const v = Math.fround(preB);
        if (v > m) m = v;
      }
    }
    return m;
  };
  const movedMaxC = (P: Float32Array, Q: Float32Array, b: number): number => {
    let m = 0;
    const e = Math.min(maxBin, b + binSpread);
    for (let k = Math.max(minBin, b - binSpread); k <= e; k++) if (P[k] < 0.85 * Q[k] && Q[k] > m) m = Q[k];
    return m;
  };

  const rawPeaks: Peak[] = [];
  for (let b = minBin; b <= maxBin; b++) {
    const postL = lobePost[b];
    const lpL = lobePreL[b];
    const lpR = lobePreR[b];
    const lobePreB = Math.fround(lpL + lpR);
    const totGain =
      postL >= LOBE_GAIN_LIN * (lobePreB + eps) &&
      postL - lobePreB >= floorLin * floorT[b] &&
      PL[b] + PR[b] >= gainLin * (Math.max(Math.fround(QL[b] + QR[b]), movedMaxT(b)) + eps);
    const leftGain =
      !mono &&
      lobePostL[b] >= LOBE_GAIN_LIN * (lpL + eps) &&
      lobePostL[b] - lpL >= floorLin * floorL[b] &&
      lobePostL[b] >= dynFloor * 0.5 &&
      PL[b] >= gainLin * (Math.max(QL[b], movedMaxC(PL, QL, b)) + eps);
    const rightGain =
      !mono &&
      lobePostR[b] >= LOBE_GAIN_LIN * (lpR + eps) &&
      lobePostR[b] - lpR >= floorLin * floorR[b] &&
      lobePostR[b] >= dynFloor * 0.5 &&
      PR[b] >= gainLin * (Math.max(QR[b], movedMaxC(PR, QR, b)) + eps);

    let det: 'new-energy' | 'swell' | null = null;
    if (totGain || leftGain || rightGain) {
      det = 'new-energy';
    } else if (hasLag2 && postL > lobePreB * 1.15 && postL >= dynFloor) {
      const lo = Math.max(0, b - hb);
      const hi = Math.min(bins - 1, b + hb);
      const lobePre2B = Math.fround(prefPre2[hi + 1] - prefPre2[lo]);
      if (
        postL >= swellGainLin * (lobePre2B + eps) &&
        postL - lobePre2B >= floorLin * floorT[b] &&
        !(p.heldByLive && p.heldByLive(b))
      ) {
        det = 'swell';
      }
    }
    if (!det) continue;

    // Reject stopping-sound spectral widening when broader neighbourhood energy is falling
    const nLo = Math.max(0, b - nearSpread);
    const nHi = Math.min(bins - 1, b + nearSpread);
    const nearPost = prefPost[nHi + 1] - prefPost[nLo];
    const nearPre = det === 'swell' ? prefPre2[nHi + 1] - prefPre2[nLo] : prefPre[nHi + 1] - prefPre[nLo];
    if (nearPost < nearPre && !leftGain && !rightGain) continue;

    // Local spectral peak within ±hb bins (on total spectrum, or on gaining channel when per-channel triggered)
    const chSpec = !totGain && leftGain && !rightGain ? PL : !totGain && rightGain && !leftGain ? PR : null;
    const valAt = (k: number) => (chSpec ? chSpec[k] : PL[k] + PR[k]);
    const v = valAt(b);
    if (v < valAt(b - 1) || v < valAt(b + 1)) continue;
    let isLobeMax = true;
    for (let k = Math.max(minBin, b - hb); k <= Math.min(maxBin, b + hb); k++) {
      if (k !== b && valAt(k) > v) { isLobeMax = false; break; }
    }
    if (!isLobeMax) continue;

    // Parabolic frequency interpolation on log power
    const y0 = db(valAt(b - 1));
    const y1 = db(v);
    const y2 = db(valAt(b + 1));
    const den = y0 - 2 * y1 + y2;
    const hz = a.hzOf(b + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0));

    // Per-lobe stereo balance (use gained L/R whenever bin was already held by another sound)
    const refL = det === 'swell' ? Q2L : QL;
    const refR = det === 'swell' ? Q2R : QR;
    let pL = 0, pR = 0, qL = 0, qR = 0;
    for (let k = Math.max(minBin, b - hb); k <= Math.min(maxBin, b + hb); k++) {
      pL += PL[k];
      pR += PR[k];
      qL += refL[k];
      qR += refR[k];
    }
    const held = qL + qR >= 0.2 * (pL + pR);
    // Amplitude-difference gain (sqrt(p) - sqrt(q))^2 avoids the 2*|A|*|B|*cos(phi) cross-term
    // blowup when a new sound enters at the exact same frequency as an existing opposite-pan sound.
    const gL = Math.max(0, Math.sqrt(Math.max(0, pL)) - Math.sqrt(Math.max(0, qL))) ** 2;
    const gR = Math.max(0, Math.sqrt(Math.max(0, pR)) - Math.sqrt(Math.max(0, qR))) ** 2;
    const useGain = held && gL + gR > 0;
    const bl = useGain ? gL : pL;
    const br = useGain ? gR : pR;
    const norm = bl + br || 1;
    const eVal = held ? gL + gR : Math.max(0, pL + pR - (qL + qR));
    if (eVal <= 0) continue;
    const l = (eVal * bl) / norm;
    const r = (eVal * br) / norm;
    rawPeaks.push({ bin: b, hz, e: eVal, l, r, x: mono ? 0 : xOf(l, r), detector: det });
  }
  return rawPeaks;
}
