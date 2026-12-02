/**
 * Standalone Mathematical Biomechanical Feel-Scoring Model (1K .. 18K).
 *
 * Completely decoupled from chart generation and strict Vibe Mapping:
 * - Zero manual feel labels: derives objective rhythmic intensity ("strong/weak" weighting)
 *   directly from inter-key time intervals (IOI / Δt), simultaneous density, and transitions.
 * - Fine-grained biomechanical state model: tracks per-finger and per-hand fatigue accumulation,
 *   exponential recovery, same-finger jack load, anchor load, cross-hand alternation, adjacent
 *   roll/trill fluidity, multi-K stretches, hand imbalance, and LN hold/release finger
 *   independence interference.
 * - 4K vs. Multi-K structural awareness via smooth key-tightness factor κ(K).
 * - Single universal serializable parameter vector (`FeelModelParams`) trained from random
 *   initialization via self-supervised pairwise ranking (`scripts/bench/train-feel-model.ts`).
 */
import { type Beatmap, type Note, cloneBeatmap, getKeys, isLN, sortNotes } from '../core/beatmap';
import { rng } from '../core/rng';
import defaultParamsJson from './feel-params.json';

export const FEEL_FEATURE_NAMES = [
  'jackStrain',
  'microJackRate',
  'anchorLoad',
  'alternationFlow',
  'rollFluidity',
  'stretchPenalty',
  'handImbalance',
  'lnHoldInterference',
  'lnReleaseStagger',
  'transitionSmoothness',
  'rhythmicCoherence',
  'peakFatigueSpike',
] as const;

export type FeelFeatureName = (typeof FEEL_FEATURE_NAMES)[number];

/** Single universal serializable parameter vector scoring all structures and key counts. */
export interface FeelModelParams {
  version: number;
  featureNames: readonly FeelFeatureName[];
  bias: number;
  weights: number[];
  scoreScale: number;
  provenance: {
    method: string;
    seed: number;
    epochs: number;
    learningRate: number;
    l2Reg: number;
    trainPairs: number;
    valPairs: number;
    trainGroups: number;
    valGroups: number;
    valPairwiseAccuracy: number;
    valAuc: number;
  };
}

export const DEFAULT_FEEL_PARAMS: FeelModelParams = defaultParamsJson as unknown as FeelModelParams;

export interface FeelFeatureVector {
  values: number[];
  named: Record<FeelFeatureName, number>;
  /** 4K vs Multi-K structural tightness factor κ(K) in (0, 1) */
  keyTightness: number;
  keys: number;
  notes: number;
  rows: number;
  holds: number;
}

export interface FeelWindow {
  t0Ms: number;
  t1Ms: number;
  score: number;
  nps: number;
  heldMean: number;
  jackStrain: number;
  lnInterference: number;
  handBalance: number;
}

export interface FeelHotspot {
  timeMs: number;
  severity: number;
  kind: 'micro-jack' | 'hand-overload' | 'ln-independence' | 'awkward-stretch' | 'fatigue-spike';
  detail: string;
}

export interface FeelSubScores {
  /** 0..100: cross-hand alternation + adjacent roll/trill fluidity + smooth transitions */
  flow: number;
  /** 0..100: absence of punishing same-finger jacks, micro-jacks, and anchor lockups */
  jackComfort: number;
  /** 0..100: sustained L/R hand load symmetry */
  handBalance: number;
  /** 0..100: finger independence comfort under active LN holds and staggered releases */
  lnIndependence: number;
  /** 0..100: alignment of biomechanical accents with IOI-derived rhythmic prominence */
  rhythmicCoherence: number;
  /** 0..100: resistance to localized extreme finger fatigue spikes */
  peakComfort: number;
}

export interface FeelScore {
  /** Bounded overall mathematical feel score in [0, 100] (higher = cleaner biomechanical flow) */
  score: number;
  /** Unbounded linear model logit θ^T φ + b */
  logit: number;
  keys: number;
  /** κ(K) in (0, 1): high (~0.78) for 4K structural tightness, low (~0.22) for 7K, (~0.02) for 10K */
  keyTightness: number;
  subScores: FeelSubScores;
  features: Record<FeelFeatureName, number>;
  windows: FeelWindow[];
  hotspots: FeelHotspot[];
  notes: number;
  rows: number;
  holds: number;
}

export interface FeelScoreOptions {
  lo?: number;
  hi?: number;
  params?: FeelModelParams;
  windowMs?: number;
}

/** Smooth 4K vs. Multi-K structural tightness factor κ(K) ∈ (0, 1). */
export function keyTightnessOf(keys: number): number {
  const k = Math.max(1, keys);
  return 1 / (1 + Math.exp((k - 5.5) / 1.2));
}

export function packFeelParams(p: FeelModelParams): number[] {
  return [p.bias, ...p.weights];
}

export function unpackFeelParams(vec: readonly number[], template: FeelModelParams = DEFAULT_FEEL_PARAMS): FeelModelParams {
  if (vec.length !== FEEL_FEATURE_NAMES.length + 1) {
    throw new Error(`Expected ${FEEL_FEATURE_NAMES.length + 1} feel parameters, got ${vec.length}`);
  }
  return {
    ...template,
    bias: vec[0],
    weights: vec.slice(1).map((v) => (Number.isFinite(v) ? v : 0)),
  };
}

const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : lo);
const sigmoid = (x: number) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));

interface Row {
  t: number;
  cols: number[];
  notes: Note[];
  /** objective IOI-derived rhythmic prominence weight (zero manual labels) */
  weight: number;
}

/**
 * Static hand index for a column (0..1 for 1K..10K; 0..3 for 11K..18K 2-player / 4-hand coop).
 */
function staticHandOf(col: number, keys: number): number {
  if (keys <= 1) return 0;
  if (keys <= 10) return col < Math.floor(keys / 2) ? 0 : 1;
  // 11K..18K: two players side-by-side (P1: 0..pSplit-1, P2: pSplit..keys-1), two hands each
  const pSplit = Math.floor(keys / 2);
  if (col < pSplit) {
    const k1 = pSplit;
    return col < Math.floor(k1 / 2) ? 0 : 1;
  }
  const c2 = col - pSplit;
  const k2 = keys - pSplit;
  return c2 < Math.floor(k2 / 2) ? 2 : 3;
}

/**
 * Assign each column to hand (0..1 for 1K..10K; 0..3 for 11K..18K 4-hand coop) and anatomical
 * finger index (0 = index/inner .. outer). For odd key counts (or odd player halves), the shared
 * center thumb is assigned dynamically to the fresher hand of that player.
 */
function assignHandAndFinger(
  col: number,
  keys: number,
  handFatigue: number[],
  activeHoldHands: number[],
): { hand: number; finger: number; isThumb: boolean } {
  if (keys <= 1) return { hand: 0, finger: 0, isThumb: false };
  const assignTwoHand = (c: number, k: number, hBase: number): { hand: number; finger: number; isThumb: boolean } => {
    const half = Math.floor(k / 2);
    const odd = k % 2 === 1;
    if (odd && c === half) {
      const loadL = handFatigue[hBase] + 0.6 * activeHoldHands[hBase];
      const loadR = handFatigue[hBase + 1] + 0.6 * activeHoldHands[hBase + 1];
      return { hand: loadL <= loadR ? hBase : hBase + 1, finger: 0, isThumb: true };
    }
    if (c < half) {
      const offset = odd ? 1 : 0;
      return { hand: hBase, finger: offset + (half - 1 - c), isThumb: false };
    }
    const rStart = odd ? half + 1 : half;
    const offset = odd ? 1 : 0;
    return { hand: hBase + 1, finger: offset + (c - rStart), isThumb: false };
  };
  if (keys <= 10) return assignTwoHand(col, keys, 0);
  const pSplit = Math.floor(keys / 2);
  if (col < pSplit) return assignTwoHand(col, pSplit, 0);
  return assignTwoHand(col - pSplit, keys - pSplit, 2);
}

function buildRows(notes: Note[]): Row[] {
  const rows: Row[] = [];
  for (const n of notes) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(n.time - prev.t) <= 2) {
      if (!prev.cols.includes(n.column)) prev.cols.push(n.column);
      prev.notes.push(n);
    } else {
      rows.push({ t: n.time, cols: [n.column], notes: [n], weight: 1 });
    }
  }
  for (const r of rows) r.cols.sort((a, b) => a - b);

  // Zero-label rhythmic intensity weighting derived strictly from IOIs (Δt), density, and transitions
  const iois: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    iois.push(clamp(rows[i].t - rows[i - 1].t, 10, 1200));
  }
  for (let i = 0; i < rows.length; i++) {
    const prevDt = i > 0 ? clamp(rows[i].t - rows[i - 1].t, 10, 1200) : 400;
    const nextDt = i + 1 < rows.length ? clamp(rows[i + 1].t - rows[i].t, 10, 1200) : prevDt;
    // Local median IOI over ±8 surrounding intervals
    const win: number[] = [];
    for (let j = Math.max(0, i - 8); j < Math.min(iois.length, i + 8); j++) win.push(iois[j]);
    win.sort((a, b) => a - b);
    const localMed = win.length ? win[win.length >> 1] : prevDt;
    const ioiAccent = Math.tanh(Math.log(Math.max(10, prevDt) / Math.max(10, localMed)));
    const chordAccent = Math.log1p(rows[i].cols.length);
    const transitionAccent = Math.abs(Math.log(Math.max(10, nextDt) / Math.max(10, prevDt))) > 0.35 ? 1 : 0;
    rows[i].weight = clamp(1 + 0.35 * ioiAccent + 0.25 * chordAccent + 0.2 * transitionAccent, 0.5, 2.5);
  }
  return rows;
}

/**
 * Extract the 12 universal dimensionless biomechanical features + diagnostics from any Beatmap.
 * Completely deterministic, finite (never NaN/Inf), works for 1K..18K and empty/trivial charts.
 */
export function extractFeelFeatures(
  map: Beatmap,
  lo = -Infinity,
  hi = Infinity,
  windowMs = 2000,
): { features: FeelFeatureVector; windows: FeelWindow[]; hotspots: FeelHotspot[] } {
  const K = Math.max(1, getKeys(map));
  const kappa = keyTightnessOf(K);
  const filtered = sortNotes(
    map.notes.filter((n) => Number.isFinite(n.time) && n.time >= lo && n.time <= hi && n.column >= 0 && n.column < K),
  );
  const rows = buildRows(filtered);
  const holds = filtered.filter((n) => isLN(n)).length;

  if (rows.length < 2) {
    const zero = new Array(FEEL_FEATURE_NAMES.length).fill(0);
    const named = Object.fromEntries(FEEL_FEATURE_NAMES.map((k, i) => [k, zero[i]])) as Record<FeelFeatureName, number>;
    return {
      features: { values: zero, named, keyTightness: +kappa.toFixed(4), keys: K, notes: filtered.length, rows: rows.length, holds },
      windows: [],
      hotspots: [],
    };
  }

  // Biomechanical state trackers (2 hands for 1K..10K; 4 hands = 2-player coop for 11K..18K)
  const nHands = K > 10 ? 4 : 2;
  const handLabel = (h: number) => (nHands === 2 ? (h === 0 ? 'L' : 'R') : ['P1-L', 'P1-R', 'P2-L', 'P2-R'][h] ?? 'R');
  const colLastHit = new Float64Array(K).fill(-1e9);
  const colFatigue = new Float64Array(K);
  const colHoldEnd = new Float64Array(K).fill(-1e9);
  const handFatigue = new Array<number>(nHands).fill(0);
  const handLastHit = new Array<number>(nHands).fill(-1e9);
  const handLastFinger = new Array<number>(nHands).fill(-1);
  const handLastDir = new Array<number>(nHands).fill(0);

  const TAU_FINGER_MS = 240;
  const TAU_HAND_MS = 320;
  const tight4K = 1 + 0.5 * kappa;
  const multiKFactor = 1 + 0.6 * (1 - kappa);

  let weightSum = 0;
  let jackStrainAcc = 0;
  let microJackAcc = 0;
  let anchorAcc = 0;
  let altFlowAcc = 0;
  let rollFluidAcc = 0;
  let stretchAcc = 0;
  let lnHoldAcc = 0;
  let lnReleaseAcc = 0;
  let coherenceGood = 0;
  let coherenceTotal = 0;

  let prevHandsMask = 0; // bit 0 = left, bit 1 = right
  let prevCols: number[] = [];
  let prev2Cols: number[] = [];
  let prevCenter = (K - 1) / 2;
  const jumpDists: number[] = [];
  const jumpWeights: number[] = [];
  const peakFatigues: number[] = [];
  const hotspots: FeelHotspot[] = [];

  // Windowed metrics for hand balance and timeline
  const startT = rows[0].t;
  const endT = Math.max(rows[rows.length - 1].t + 1, filtered.reduce((m, n) => Math.max(m, n.endTime ?? n.time), startT + 1));
  const wStep = Math.max(500, windowMs);
  const nWin = Math.max(1, Math.min(2000, Math.ceil((endT - startT) / wStep)));
  const winLeft = new Float64Array(nWin);
  const winRight = new Float64Array(nWin);
  const winNotes = new Float64Array(nWin);
  const winJack = new Float64Array(nWin);
  const winLn = new Float64Array(nWin);
  const winHeld = new Float64Array(nWin);

  let totalLeft = 0;
  let totalRight = 0;

  // Pre-collect active LN release times per column for staggered-release checks
  const releaseEvents: { t: number; col: number }[] = [];
  for (const n of filtered) {
    if (isLN(n) && n.endTime !== undefined && n.endTime > n.time) {
      releaseEvents.push({ t: n.endTime, col: n.column });
    }
  }
  releaseEvents.sort((a, b) => a.t - b.t);
  let relPtr = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const dtRow = i > 0 ? Math.max(1, r.t - rows[i - 1].t) : 500;
    const w = r.weight;
    weightSum += w;
    const wi = Math.min(nWin - 1, Math.max(0, Math.floor((r.t - startT) / wStep)));
    winNotes[wi] += r.cols.length;

    // Exponential fatigue recovery for all columns and both hands
    for (let c = 0; c < K; c++) {
      if (colFatigue[c] > 1e-6) {
        colFatigue[c] *= Math.exp(-dtRow / TAU_FINGER_MS);
      }
    }
    for (let h = 0; h < nHands; h++) handFatigue[h] *= Math.exp(-dtRow / TAU_HAND_MS);

    // Count currently active holds per hand BEFORE processing this row's new notes
    const activeHoldCols: number[][] = Array.from({ length: nHands }, () => []);
    for (let c = 0; c < K; c++) {
      if (colHoldEnd[c] > r.t + 4) {
        const h = staticHandOf(c, K);
        activeHoldCols[h].push(c);
      }
    }
    const activeHoldCounts = activeHoldCols.map((a) => a.length);
    winHeld[wi] += activeHoldCounts.reduce((s, v) => s + v, 0);

    // Assign each note in the row to hand & finger
    const rowHands: number[] = [];
    const rowFingersByHand: number[][] = Array.from({ length: nHands }, () => []);
    let rowHandsMask = 0;
    let rowJackStrain = 0;
    let rowLnStrain = 0;
    let rowStretch = 0;

    // Advance release pointer to look at releases near r.t (±80 ms)
    while (relPtr < releaseEvents.length && releaseEvents[relPtr].t < r.t - 80) relPtr++;

    for (const n of r.notes) {
      const c = n.column;
      const { hand, finger } = assignHandAndFinger(c, K, handFatigue, activeHoldCounts);
      rowHands.push(hand);
      rowFingersByHand[hand].push(finger);
      rowHandsMask |= 1 << hand;
      // Left-side vs right-side balance (for 4-hand coop: P1-L+P2-L vs P1-R+P2-R)
      if (hand % 2 === 0) {
        winLeft[wi] += 1;
        totalLeft += 1;
      } else {
        winRight[wi] += 1;
        totalRight += 1;
      }

      // 1. Same-finger jack load, micro-jack rate, and fatigue accumulation
      const dtCol = r.t - colLastHit[c];
      if (dtCol < 240) {
        const clampedDt = Math.max(20, dtCol);
        const rawJack = Math.pow(120 / clampedDt, 2.2) * (1 + 0.45 * colFatigue[c]) * tight4K;
        const cappedJack = Math.min(8, rawJack);
        rowJackStrain += cappedJack;
        jackStrainAcc += w * cappedJack;
        winJack[wi] += cappedJack;
        colFatigue[c] = Math.min(10, colFatigue[c] + 0.55 * Math.pow(120 / clampedDt, 1.5));

        if (dtCol < 95) {
          const mj = tight4K * (95 - dtCol) / 55;
          microJackAcc += w * Math.min(2.5, mj);
          if (dtCol < 75 && hotspots.length < 40) {
            hotspots.push({
              timeMs: Math.round(r.t),
              severity: +Math.min(1, (95 - dtCol) / 60).toFixed(2),
              kind: 'micro-jack',
              detail: `col ${c + 1} repeat in ${Math.round(dtCol)} ms`,
            });
          }
        }
      } else {
        colFatigue[c] = Math.min(10, colFatigue[c] + 0.25);
      }

      // 2. Anchor load (column repeating every 2nd row at high speed) & 4K burst-to-LN tightness
      const isAnchor = i >= 2 && !prevCols.includes(c) && prev2Cols.includes(c) && dtRow < 160;
      if (isAnchor) {
        const anc = tight4K * (160 - dtRow) / 160;
        anchorAcc += w * anc;
      }
      if (isLN(n) && dtRow < 120 && K <= 5) {
        // Sudden fast-burst-to-LN transition in tight 4K/5K
        anchorAcc += w * 0.45 * kappa * (120 - dtRow) / 120;
      }

      // 3. LN hold-and-release finger independence interference
      const heldSameHand = activeHoldCols[hand].filter((hc) => hc !== c).length;
      if (heldSameHand > 0) {
        const dtHand = Math.max(30, r.t - handLastHit[hand]);
        const holdPen = Math.min(4, (130 / dtHand) * heldSameHand * (1 + 0.35 * kappa));
        rowLnStrain += holdPen;
        lnHoldAcc += w * holdPen;
        winLn[wi] += holdPen;
        if (holdPen >= 1.8 && hotspots.length < 40) {
          hotspots.push({
            timeMs: Math.round(r.t),
            severity: +Math.min(1, holdPen / 3.5).toFixed(2),
            kind: 'ln-independence',
            detail: `hand ${handLabel(hand)} tap while holding ${heldSameHand} LN(s) (Δt=${Math.round(dtHand)} ms)`,
          });
        }
      }

      // Staggered near-simultaneous LN release interference (12..75 ms offset on SAME hand)
      for (let k = relPtr; k < releaseEvents.length && releaseEvents[k].t <= r.t + 80; k++) {
        const rel = releaseEvents[k];
        if (rel.col === c) continue;
        const relHand = staticHandOf(rel.col, K);
        if (relHand !== hand) continue;
        const gap = Math.abs(rel.t - r.t);
        if (gap >= 12 && gap <= 75) {
          // Peak awkwardness around 25-50 ms stagger
          const stag = Math.exp(-Math.pow((gap - 38) / 22, 2)) * (1 + 0.4 * kappa);
          rowLnStrain += stag;
          lnReleaseAcc += w * stag;
          winLn[wi] += stag;
        }
      }

      colLastHit[c] = r.t;
      if (isLN(n) && n.endTime !== undefined) {
        colHoldEnd[c] = Math.max(colHoldEnd[c], n.endTime);
      }
      peakFatigues.push(colFatigue[c]);
    }

    // 4. Cross-hand alternation, adjacent roll/trill fluidity, and multi-K stretches
    if (i > 0 && dtRow <= 500) {
      const speedW = clamp(180 / Math.max(45, dtRow), 0.25, 2.0);
      // Clean hand alternation: previous row and current row use disjoint active hand sets
      const cleanAlt = prevHandsMask !== 0 && rowHandsMask !== 0 && (prevHandsMask & rowHandsMask) === 0;
      if (cleanAlt && r.cols.length <= (nHands === 4 ? 4 : 2)) {
        altFlowAcc += w * Math.min(1.5, speedW);
      }

      // Per-hand finger transitions (rolls vs awkward stretches)
      for (let h = 0; h < nHands; h++) {
        const fs = rowFingersByHand[h];
        if (!fs.length) continue;
        const dtHand = Math.max(25, r.t - handLastHit[h]);
        // Same-hand dense chord load (>= 3 fingers simultaneously on one hand)
        if (fs.length >= 3) {
          const clump = (fs.length - 2) * multiKFactor * Math.min(2, 180 / dtHand);
          rowStretch += clump;
          stretchAcc += w * clump;
          if (clump >= 1.5 && hotspots.length < 40) {
            hotspots.push({
              timeMs: Math.round(r.t),
              severity: +Math.min(1, clump / 3).toFixed(2),
              kind: 'hand-overload',
              detail: `${fs.length} simultaneous notes on ${handLabel(h)} hand`,
            });
          }
        }
        // Single-finger transitions on the same hand
        if (fs.length === 1 && handLastFinger[h] >= 0 && dtHand <= 360) {
          const df = fs[0] - handLastFinger[h];
          const adf = Math.abs(df);
          if (adf === 1) {
            // Adjacent finger roll or trill! Smooth flow (bonus for continuing a monotonic roll)
            const dir = Math.sign(df);
            const rollBonus = handLastDir[h] === dir ? 1.25 : 1.0;
            if (dtHand >= 40) rollFluidAcc += w * rollBonus * Math.min(1.4, 150 / dtHand);
            handLastDir[h] = dir;
          } else if (adf >= 2 && dtHand < 200) {
            // Non-adjacent same-hand finger skip / awkward stretch at fast Δt
            const str = (adf - 1) * multiKFactor * ((200 - dtHand) / 140);
            rowStretch += str;
            stretchAcc += w * str;
            if (str >= 1.4 && hotspots.length < 40) {
              hotspots.push({
                timeMs: Math.round(r.t),
                severity: +Math.min(1, str / 2.5).toFixed(2),
                kind: 'awkward-stretch',
                detail: `${handLabel(h)} hand finger skip (Δf=${adf}) in ${Math.round(dtHand)} ms`,
              });
            }
            handLastDir[h] = Math.sign(df);
          } else if (adf === 0) {
            handLastDir[h] = 0;
          }
        }
        handFatigue[h] = Math.min(10, handFatigue[h] + 0.35 * fs.length * Math.min(2, 140 / dtHand));
        handLastHit[h] = r.t;
        handLastFinger[h] = fs[fs.length - 1];
      }
    } else {
      for (let h = 0; h < nHands; h++) {
        const fs = rowFingersByHand[h];
        if (fs.length) {
          handLastHit[h] = r.t;
          handLastFinger[h] = fs[fs.length - 1];
        }
      }
    }

    // 5. Transition smoothness (column centroid travel normalized by key width & IOI)
    const center = r.cols.reduce((s, c) => s + c, 0) / r.cols.length;
    if (i > 0 && dtRow <= 400 && K > 1) {
      const jump = Math.abs(center - prevCenter) / (K - 1);
      jumpDists.push(jump);
      jumpWeights.push(w * Math.min(2, 160 / Math.max(40, dtRow)));
    }
    prevCenter = center;

    // 6. Rhythmic-biomechanical coherence: strong IOI accents should NOT be dirty micro-jacks/overloads
    if (w >= 1.2) {
      coherenceTotal += w;
      if (rowJackStrain < 1.2 && rowStretch < 1.0 && rowLnStrain < 1.5) coherenceGood += w;
    }

    prev2Cols = prevCols;
    prevCols = r.cols;
    prevHandsMask = rowHandsMask;
  }

  const denom = Math.max(1e-6, weightSum);

  // Hand imbalance: combination of local 2s windowed RMS imbalance + global imbalance
  let imbSqSum = 0;
  let imbWinCnt = 0;
  for (let wIdx = 0; wIdx < nWin; wIdx++) {
    const tot = winLeft[wIdx] + winRight[wIdx];
    if (tot >= 3) {
      const imb = Math.abs(winLeft[wIdx] - winRight[wIdx]) / tot;
      imbSqSum += imb * imb;
      imbWinCnt++;
    }
  }
  const winImb = imbWinCnt > 0 ? Math.sqrt(imbSqSum / imbWinCnt) : 0;
  const globalImb = totalLeft + totalRight > 0 ? Math.abs(totalLeft - totalRight) / (totalLeft + totalRight) : 0;
  const handImbalance = K <= 1 ? 0 : clamp(0.65 * winImb + 0.35 * globalImb, 0, 1);

  // Transition smoothness: 1 - weighted variance/chaos of consecutive fast jumps (high = structured flow)
  let transitionSmoothness = 0.5;
  if (jumpDists.length >= 4) {
    let meanJ = 0, wSumJ = 0;
    for (let i = 0; i < jumpDists.length; i++) { meanJ += jumpDists[i] * jumpWeights[i]; wSumJ += jumpWeights[i]; }
    meanJ /= Math.max(1e-6, wSumJ);
    let varJ = 0;
    for (let i = 0; i < jumpDists.length; i++) varJ += jumpWeights[i] * (jumpDists[i] - meanJ) ** 2;
    const stdJ = Math.sqrt(varJ / Math.max(1e-6, wSumJ));
    // Smooth rolls/streams/trills have consistent step sizes (low stdJ); random shuffles have high stdJ
    transitionSmoothness = clamp(1 - stdJ * 2.6, 0, 1);
  }

  // 95th-percentile peak finger fatigue spike
  peakFatigues.sort((a, b) => a - b);
  const p95Fatigue = peakFatigues.length ? peakFatigues[Math.floor(peakFatigues.length * 0.95)] : 0;
  const peakFatigueSpike = clamp(p95Fatigue / 4.0, 0, 3);

  const rawFeatures: Record<FeelFeatureName, number> = {
    jackStrain: +clamp(jackStrainAcc / denom, 0, 4).toFixed(4),
    microJackRate: +clamp(microJackAcc / denom, 0, 2).toFixed(4),
    anchorLoad: +clamp(anchorAcc / denom, 0, 2).toFixed(4),
    alternationFlow: +clamp(altFlowAcc / denom, 0, 1.5).toFixed(4),
    rollFluidity: +clamp(rollFluidAcc / denom, 0, 1.5).toFixed(4),
    stretchPenalty: +clamp(stretchAcc / denom, 0, 3).toFixed(4),
    handImbalance: +handImbalance.toFixed(4),
    lnHoldInterference: +clamp(lnHoldAcc / denom, 0, 3).toFixed(4),
    lnReleaseStagger: +clamp(lnReleaseAcc / denom, 0, 2).toFixed(4),
    transitionSmoothness: +transitionSmoothness.toFixed(4),
    rhythmicCoherence: +clamp(coherenceTotal > 0 ? coherenceGood / coherenceTotal : 0.75, 0, 1).toFixed(4),
    peakFatigueSpike: +peakFatigueSpike.toFixed(4),
  };

  const values = FEEL_FEATURE_NAMES.map((k) => rawFeatures[k]);

  // Per-window timeline summary
  const windows: FeelWindow[] = [];
  for (let wi = 0; wi < nWin; wi++) {
    const t0 = Math.round(startT + wi * wStep);
    const t1 = Math.round(Math.min(endT, t0 + wStep));
    const durS = Math.max(0.25, (t1 - t0) / 1000);
    const nW = winNotes[wi];
    const bal = winLeft[wi] + winRight[wi] > 0 ? 1 - Math.abs(winLeft[wi] - winRight[wi]) / (winLeft[wi] + winRight[wi]) : 1;
    const jW = nW > 0 ? winJack[wi] / nW : 0;
    const lW = nW > 0 ? winLn[wi] / nW : 0;
    const localScore = clamp(100 * sigmoid((1.4 - 1.2 * jW - 0.9 * lW + 0.6 * (bal - 0.5))), 0, 100);
    windows.push({
      t0Ms: t0,
      t1Ms: t1,
      score: +localScore.toFixed(1),
      nps: +(nW / durS).toFixed(2),
      heldMean: +(nW > 0 ? winHeld[wi] / Math.max(1, nW) : 0).toFixed(2),
      jackStrain: +jW.toFixed(3),
      lnInterference: +lW.toFixed(3),
      handBalance: +bal.toFixed(2),
    });
  }

  hotspots.sort((a, b) => b.severity - a.severity || a.timeMs - b.timeMs);

  return {
    features: {
      values,
      named: rawFeatures,
      keyTightness: +kappa.toFixed(4),
      keys: K,
      notes: filtered.length,
      rows: rows.length,
      holds,
    },
    windows,
    hotspots: hotspots.slice(0, 20),
  };
}

/**
 * Compute the standalone mathematical Feel Score using a single universal parameter vector `FeelModelParams`.
 */
export function scoreFeel(map: Beatmap, opts: FeelScoreOptions = {}): FeelScore {
  const params = opts.params ?? DEFAULT_FEEL_PARAMS;
  const lo = opts.lo ?? -Infinity;
  const hi = opts.hi ?? Infinity;
  const { features, windows, hotspots } = extractFeelFeatures(map, lo, hi, opts.windowMs ?? 2000);

  let logit = Number.isFinite(params.bias) ? params.bias : 0;
  for (let i = 0; i < FEEL_FEATURE_NAMES.length; i++) {
    const w = params.weights[i] ?? 0;
    const x = features.values[i] ?? 0;
    if (Number.isFinite(w) && Number.isFinite(x)) logit += w * x;
  }

  const scale = Number.isFinite(params.scoreScale) && params.scoreScale > 0 ? params.scoreScale : 1.5;
  const score = features.rows < 2 ? 50 : +(100 * sigmoid(logit / scale)).toFixed(2);
  const f = features.named;

  const subScores: FeelSubScores = {
    flow: +clamp(100 * (0.4 * Math.min(1, f.alternationFlow) + 0.35 * Math.min(1, f.rollFluidity) + 0.25 * f.transitionSmoothness), 0, 100).toFixed(1),
    jackComfort: +clamp(100 * Math.exp(-(0.55 * f.jackStrain + 1.4 * f.microJackRate + 0.45 * f.anchorLoad)), 0, 100).toFixed(1),
    handBalance: +clamp(100 * (1 - f.handImbalance), 0, 100).toFixed(1),
    lnIndependence: +clamp(100 * Math.exp(-(0.65 * f.lnHoldInterference + 0.9 * f.lnReleaseStagger)), 0, 100).toFixed(1),
    rhythmicCoherence: +clamp(100 * f.rhythmicCoherence, 0, 100).toFixed(1),
    peakComfort: +clamp(100 * Math.exp(-0.55 * f.peakFatigueSpike), 0, 100).toFixed(1),
  };

  return {
    score,
    logit: +logit.toFixed(4),
    keys: features.keys,
    keyTightness: features.keyTightness,
    subScores,
    features: f,
    windows,
    hotspots,
    notes: features.notes,
    rows: features.rows,
    holds: features.holds,
  };
}

export type CorruptionKind =
  | 'column-shuffle'
  | 'micro-jack-inject'
  | 'broken-alternation'
  | 'staggered-ln'
  | 'awkward-stretch';

/**
 * Deterministic synthetic negative-chart generator for self-supervised contrastive training & testing.
 * Preserves note count and row timing (except staggered-ln release shifts) so the model learns genuine
 * biomechanical structure rather than note-count shortcuts.
 */
export function corruptChartForContrast(map: Beatmap, kind: CorruptionKind, seed = 1): Beatmap {
  const out = cloneBeatmap(map);
  const K = Math.max(1, getKeys(out));
  if (out.notes.length < 4) return out;
  const rand = rng(seed);
  const notes = sortNotes(out.notes);
  if (K === 1) {
    // 1K single-lane corruption: compress adjacent notes into pathological 45-65 ms micro-jacks
    if (kind === 'micro-jack-inject' || kind === 'broken-alternation' || kind === 'column-shuffle') {
      for (let i = 1; i < notes.length; i += 2) {
        const dt = notes[i].time - notes[i - 1].time;
        if (dt > 85) {
          const prevEnd = notes[i - 1].endTime ?? notes[i - 1].time;
          const t = Math.max(prevEnd + 15, notes[i - 1].time + 50 + Math.floor(rand() * 15));
          if (t < notes[i].time) {
            const len = notes[i].endTime !== undefined ? notes[i].endTime! - notes[i].time : 0;
            notes[i].time = t;
            if (len > 0) notes[i].endTime = t + len;
          }
        }
      }
    }
    out.notes = sortNotes(notes);
    return out;
  }
  const half = Math.floor(K / 2);

  // Group into rows
  const rows: Note[][] = [];
  for (const n of notes) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev[0].time - n.time) <= 2) prev.push(n);
    else rows.push([n]);
  }

  if (kind === 'column-shuffle') {
    for (const row of rows) {
      const cols = Array.from({ length: K }, (_, i) => i);
      for (let i = cols.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [cols[i], cols[j]] = [cols[j], cols[i]];
      }
      row.forEach((n, idx) => { n.column = cols[idx % K]; });
    }
  } else if (kind === 'micro-jack-inject') {
    // Force consecutive rows onto repeated columns to inject high same-finger jack strain
    let targetCol = Math.floor(rand() * K);
    for (let i = 0; i < rows.length; i++) {
      if (i % 5 === 0) targetCol = Math.floor(rand() * K);
      const used = new Set<number>();
      for (let j = 0; j < rows[i].length; j++) {
        let c = (targetCol + j) % K;
        while (used.has(c) && used.size < K) c = (c + 1) % K;
        rows[i][j].column = c;
        used.add(c);
      }
    }
  } else if (kind === 'broken-alternation') {
    // Force ~88% of notes onto same-side hands (all left hands or all right hands) to destroy
    // alternation and create severe L/R hand imbalance across both 2-hand (2K..10K) and 4-hand (11K..18K)
    const heavyRight = rand() < 0.5;
    const handCols = Array.from({ length: K }, (_, i) => i).filter((c) => (staticHandOf(c, K) % 2 === 1) === heavyRight);
    for (let i = 0; i < rows.length; i++) {
      if (rand() < 0.88) {
        const used = new Set<number>();
        for (let j = 0; j < rows[i].length; j++) {
          const c = handCols[(i + j) % handCols.length];
          if (!used.has(c)) {
            rows[i][j].column = c;
            used.add(c);
          }
        }
      }
    }
  } else if (kind === 'staggered-ln') {
    // Convert notes into LNs whose releases stagger 30-50 ms against same-hand taps
    const nextInCol = new Map<number, number>();
    for (let i = rows.length - 1; i >= 0; i--) {
      for (const n of rows[i]) {
        const nextT = nextInCol.get(n.column) ?? (n.time + 1000);
        // Find a same-hand tap 120..500 ms later and terminate LN 35 ms off from it
        const h = staticHandOf(n.column, K);
        for (let j = i + 1; j < Math.min(rows.length, i + 6); j++) {
          const dt = rows[j][0].time - n.time;
          if (dt < 120 || dt > 500) continue;
          const sameHandTap = rows[j].some((m) => m.column !== n.column && staticHandOf(m.column, K) === h);
          if (sameHandTap) {
            const end = Math.round(rows[j][0].time + 35);
            if (end < nextT - 25 && end > n.time + 80) {
              n.endTime = end;
              break;
            }
          }
        }
        nextInCol.set(n.column, n.time);
      }
    }
  } else if (kind === 'awkward-stretch') {
    // Force outer-to-inner same-hand stretches (e.g., pinky-to-index skips) and same-hand clumps
    const nH = K > 10 ? 4 : 2;
    const pools = Array.from({ length: nH }, (_, h) => Array.from({ length: K }, (_, c) => c).filter((c) => staticHandOf(c, K) === h));
    for (let i = 0; i < rows.length; i++) {
      const pool = pools[Math.floor(i / 4) % pools.length];
      if (!pool.length) continue;
      const a = pool[0], b = pool[pool.length - 1];
      const used = new Set<number>();
      for (let j = 0; j < rows[i].length; j++) {
        let c = j === 0 ? (i % 2 === 0 ? a : b) : pool[(j + (i % 2)) % pool.length];
        while (used.has(c) && used.size < K) c = (c + 1) % K;
        rows[i][j].column = c;
        used.add(c);
      }
    }
  }

  out.notes = sortNotes(notes);
  return out;
}
