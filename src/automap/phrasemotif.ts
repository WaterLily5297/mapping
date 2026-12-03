/**
 * Tournament/Ranked-aligned phrase motif reuse, alternating mirror symmetry,
 * layered chorus augmentation, and bounded bar-window beam refinement for 1K..18K.
 *
 * Operates strictly on non-strict playable generators (QuickRules / SoundDriven);
 * never imported by or coupled to Strict Vibe Mapping v2 (`src/vibe/*`).
 */
import { LoopGuard } from '../core/guard';
import { type Note, sortNotes } from '../core/beatmap';
import type { PlannedRow } from './patternize';

export interface MotifSymmetryOptions {
  keys: number;
  barMs: number;
  offset: number;
  jackLimit: number;
  /** When true, keep strong stereo-panned bars on the sound's side rather than forcing an opposite mirror. */
  stereo?: boolean;
  /** Enable bar-window beam refinement on non-motif bars (default true for K >= 4). */
  beamRefine?: boolean;
  /** most bars in a row that replay one motif (default MAX_CONSECUTIVE_REUSE) */
  maxConsecutiveReuse?: number;
}

/**
 * A motif is replayed in at most this many bars in a row (A A' A A' is one 4-bar phrase); the next
 * bar with the same rhythm keeps its own columns and becomes a new motif. Without the cap one bar
 * was copied onto every later bar with its rhythm, so steady passages became one bar looped for
 * the whole song.
 */
export const MAX_CONSECUTIVE_REUSE = 3;

export interface MotifSymmetryReport {
  barsTotal: number;
  barsReused: number;
  barsMirrored: number;
  barsLayered: number;
  barsBeamRefined: number;
  barsPhraseFills: number;
  motifFamilies: number;
}

interface StoredMotif {
  id: number;
  relTimes: number[];
  sizes: number[];
  rhythmVec: Float32Array;
  contour: Int8Array;
  cols: number[][];
  lastMirrored: boolean;
  /** bar this motif last played in, and how many bars in a row replayed it */
  lastBar: number;
  run: number;
}

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const pSplit = Math.floor(K / 2);
  if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
  return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
}

function mirrorCols(cols: number[][], K: number): number[][] {
  return cols.map((row) => row.map((c) => K - 1 - c).sort((a, b) => a - b));
}

function barRhythmVec(relTimes: number[], sizes: number[], barMs: number): Float32Array {
  const vec = new Float32Array(16);
  for (let i = 0; i < relTimes.length; i++) {
    const slot = Math.max(0, Math.min(15, Math.round((relTimes[i] / barMs) * 16) % 16));
    vec[slot] += sizes[i];
  }
  return vec;
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function meanNormLane(cols: number[][], K: number): number {
  let sum = 0, n = 0;
  const denom = Math.max(1, K - 1);
  for (const r of cols) {
    for (const c of r) { sum += c / denom; n++; }
  }
  return n > 0 ? sum / n : 0.5;
}

function checkBarEdgesSafe(
  idx: number[],
  cand: number[][],
  rows: readonly PlannedRow[],
  cols: number[][],
  jackLimit: number,
): boolean {
  const first = idx[0];
  const last = idx[idx.length - 1];
  const lastHit = (c: number) => {
    for (let i = first - 1; i >= 0; i--) {
      if (cols[i].includes(c)) return rows[i].t;
    }
    return -Infinity;
  };
  const nextHit = (c: number) => {
    for (let i = last + 1; i < rows.length; i++) {
      if (cols[i].includes(c)) return rows[i].t;
    }
    return Infinity;
  };
  // Check intra-bar jack gaps and entry/exit boundaries
  const seenPrev = new Map<number, number>();
  for (let k = 0; k < idx.length; k++) {
    const t = rows[idx[k]].t;
    for (const c of cand[k]) {
      const prevInBar = seenPrev.get(c);
      if (prevInBar !== undefined) {
        if (t - prevInBar < jackLimit - 0.5) return false;
      } else if (t - lastHit(c) < jackLimit - 0.5) {
        return false;
      }
      seenPrev.set(c, t);
    }
  }
  const seenAfter = new Set<number>();
  for (let k = idx.length - 1; k >= 0; k--) {
    const t = rows[idx[k]].t;
    for (const c of cand[k]) {
      if (!seenAfter.has(c)) {
        if (nextHit(c) - t < jackLimit - 0.5) return false;
        seenAfter.add(c);
      }
    }
  }
  return true;
}

function buildAlignedMotifBar(
  idx: number[],
  relTimes: number[],
  motifRelTimes: number[],
  motifCols: number[][],
  rows: readonly PlannedRow[],
  cols: number[][],
  K: number,
  jackLimit: number,
  handUse: number[],
): { out: number[][]; exactCount: number; layeredCount: number } | null {
  const nHands = K > 10 ? 4 : 2;
  const localLast = new Array<number>(K).fill(-Infinity);
  const first = idx[0];
  for (let i = first - 1; i >= 0; i--) {
    let filled = 0;
    for (const c of cols[i]) {
      if (localLast[c] === -Infinity) localLast[c] = rows[i].t;
    }
    for (let c = 0; c < K; c++) if (localLast[c] > -Infinity) filled++;
    if (filled === K || rows[first].t - rows[i].t > Math.max(400, jackLimit * 4)) break;
  }

  const out: number[][] = [];
  const localHand = [...handUse];
  let prevSingleHand = -1;
  let exactCount = 0;
  let layeredCount = 0;

  for (let k = 0; k < idx.length; k++) {
    const row = rows[idx[k]];
    const t = row.t;
    // Find aligned motif row within +-16 ms of same bar-relative time
    let mIdx = -1;
    let bestDt = 17;
    for (let j = 0; j < motifRelTimes.length; j++) {
      const dt = Math.abs(relTimes[k] - motifRelTimes[j]);
      if (dt < bestDt) { bestDt = dt; mIdx = j; }
    }

    const picked: number[] = [];
    const handCap = K <= 3 ? K : Math.max(2, Math.ceil(row.size / nHands));
    const handCount = (h: number) => picked.reduce((s, c) => s + (ergoHandOf(c, K) === h ? 1 : 0), 0);
    if (mIdx >= 0) {
      const base = motifCols[mIdx];
      // When thinning a chord motif to fewer notes (row.size < base.length), pick the most hand-balanced
      // subset rather than always taking base[0] on the leftmost hand.
      const totH = localHand.reduce((s, v) => s + v, 0) + 1;
      const orderedBase = row.size < base.length
        ? [...base].sort((a, b) => {
            const ha = ergoHandOf(a, K), hb = ergoHandOf(b, K);
            const ca = (localHand[ha] / totH - 1 / nHands) * 6 + (ha === prevSingleHand ? 0.8 : 0);
            const cb = (localHand[hb] / totH - 1 / nHands) * 6 + (hb === prevSingleHand ? 0.8 : 0);
            return ca - cb;
          })
        : base;
      // Copy as many jack-safe, hand-cap-safe backbone columns from the motif row as fit row.size
      for (const c of orderedBase) {
        if (picked.length >= row.size) break;
        if (t - localLast[c] >= jackLimit - 0.5 && !picked.includes(c) && handCount(ergoHandOf(c, K)) < handCap) picked.push(c);
      }
      const fromBase = picked.length;
      if (fromBase === base.length && row.size === base.length) exactCount++;
      else if (fromBase === base.length && row.size > base.length) layeredCount++;
      else if (fromBase === row.size && row.size < base.length) exactCount++;
    } else {
      // Unmatched pickup/fill row: start from existing columns if jack-safe and within handCap
      for (const c of cols[idx[k]]) {
        if (picked.length >= row.size) break;
        if (t - localLast[c] >= jackLimit - 0.5 && !picked.includes(c) && handCount(ergoHandOf(c, K)) < handCap) picked.push(c);
      }
    }

    // Fill any remaining chord slots with cross-hand balanced ergonomic candidates
    while (picked.length < row.size) {
      let bestC = -1;
      let bestScore = Infinity;
      const totH = localHand.reduce((s, v) => s + v, 0) + 1;
      for (let c = 0; c < K; c++) {
        if (picked.includes(c) || t - localLast[c] < jackLimit - 0.5) continue;
        const h = ergoHandOf(c, K);
        const hc = handCount(h);
        const capPen = hc >= handCap ? 40 : hc >= 2 ? 18 : hc * 4;
        const bal = (localHand[h] / totH - 1 / nHands) * 6;
        const targetLane = row.centroid * (K - 1);
        const dist = Math.abs(c - targetLane) / Math.max(1, K - 1);
        const cost = capPen + bal + dist;
        if (cost < bestScore) { bestScore = cost; bestC = c; }
      }
      if (bestC < 0) return null;
      picked.push(bestC);
    }
    picked.sort((a, b) => a - b);
    for (const c of picked) {
      localLast[c] = t;
      localHand[ergoHandOf(c, K)] += 1;
    }
    prevSingleHand = picked.length === 1 ? ergoHandOf(picked[0], K) : -1;
    out.push(picked);
  }
  if (!checkBarEdgesSafe(idx, out, rows, cols, jackLimit)) return null;
  return { out, exactCount, layeredCount };
}

interface BeamState {
  cols: number[][];
  colLast: number[];
  handLastCol: number[];
  handLastT: number[];
  handUse: number[];
  lastHand: number;
  sameHandRun: number;
  cost: number;
}

function scoreBarErgonomics(
  idx: number[],
  cand: number[][],
  rows: readonly PlannedRow[],
  K: number,
  initColLast: number[],
  initHandUse: number[],
  stereo: boolean,
): number {
  const nHands = K > 10 ? 4 : 2;
  const colLast = [...initColLast];
  const handLastCol = new Array<number>(nHands).fill(-1);
  const handLastT = new Array<number>(nHands).fill(-Infinity);
  const handUse = [...initHandUse];
  let lastHand = -1;
  let lastCol = -1;
  let sameHandRun = 0;
  let cost = 0;

  for (let k = 0; k < idx.length; k++) {
    const r = rows[idx[k]];
    const t = r.t;
    const rowCols = cand[k];
    const hc = new Array<number>(nHands).fill(0);
    for (const c of rowCols) hc[ergoHandOf(c, K)]++;
    for (let h = 0; h < nHands; h++) {
      if (hc[h] >= 3) cost += 28 * (hc[h] - 2);
      else if (hc[h] === 2 && rowCols.length <= nHands) cost += 4;
    }
    const totH = handUse.reduce((s, v) => s + v, 0) + 1;
    for (const c of rowCols) {
      const h = ergoHandOf(c, K);
      const dtCol = t - colLast[c];
      if (dtCol < 120) cost += (120 - dtCol) * 0.25;
      cost += Math.abs(handUse[h] / totH - 1 / nHands) * 3.5;
      if (handLastCol[h] >= 0) {
        const dtH = t - handLastT[h];
        const df = Math.abs(c - handLastCol[h]);
        if (df === 1 && dtH >= 45 && dtH <= 260) cost -= 1.2;
        else if (df >= 2 && dtH < 190 && K >= 6) cost += (df - 1) * ((190 - dtH) / 140) * 2.5;
        // Asymmetric same-hand squeeze penalty: tighter right-hand/subsequent interval amplifies local strain
        if (k >= 2 && dtH > 0 && dtH < 115) {
          const prevDt = Math.max(20, rows[idx[k - 1]].t - rows[idx[k - 2]].t);
          if (dtH < prevDt * 0.65) cost += Math.min(2.2, (prevDt / Math.max(20, dtH) - 1.5) * 0.9);
        }
      }
      if (stereo) {
        const target = r.centroid * (K - 1);
        cost += (Math.abs(c - target) / Math.max(1, K - 1)) * 3.2;
      }
      colLast[c] = t;
      handLastCol[h] = c;
      handLastT[h] = t;
      handUse[h] += 1;
    }
    if (rowCols.length === 1) {
      const c = rowCols[0];
      const h = ergoHandOf(c, K);
      if (lastCol >= 0) cost += (Math.abs(c - lastCol) / Math.max(1, K - 1)) * 1.4;
      if (h === lastHand) {
        sameHandRun++;
        if (sameHandRun >= 3) cost += (sameHandRun - 2) * 3.5;
      } else {
        sameHandRun = 1;
        if (K <= 6) cost -= 0.4;
      }
      lastHand = h;
      lastCol = c;
    } else {
      sameHandRun = 0;
      lastHand = -1;
      lastCol = -1;
    }
  }
  return cost;
}

/**
 * Bounded look-ahead beam refinement for a single non-motif bar (mostly single notes & jumps).
 * Preserves exact row timestamps, row chord sizes, jack limits, and stereo direction.
 */
function beamRefineBar(
  idx: number[],
  rows: readonly PlannedRow[],
  cols: number[][],
  K: number,
  jackLimit: number,
  initHandUse: number[],
  stereo: boolean,
  guard: LoopGuard,
): number[][] | null {
  if (K < 4 || idx.length < 4 || idx.length > 32) return null;

  const nHands = K > 10 ? 4 : 2;
  const first = idx[0];
  const initColLast = new Array<number>(K).fill(-Infinity);
  for (let i = first - 1; i >= 0; i--) {
    for (const c of cols[i]) {
      if (initColLast[c] === -Infinity) initColLast[c] = rows[i].t;
    }
    if (rows[first].t - rows[i].t > Math.max(400, jackLimit * 4)) break;
  }

  const orig = idx.map((i) => cols[i]);
  const origCost = scoreBarErgonomics(idx, orig, rows, K, initColLast, initHandUse, stereo);

  const BEAM_W = 6;
  let beam: BeamState[] = [{
    cols: [],
    colLast: initColLast,
    handLastCol: new Array<number>(nHands).fill(-1),
    handLastT: new Array<number>(nHands).fill(-Infinity),
    handUse: [...initHandUse],
    lastHand: -1,
    sameHandRun: 0,
    cost: 0,
  }];

  for (let k = 0; k < idx.length; k++) {
    if (!guard.step()) return null;
    const r = rows[idx[k]];
    const t = r.t;
    const nextBeam: BeamState[] = [];

    for (const st of beam) {
      const freeCols: number[] = [];
      for (let c = 0; c < K; c++) {
        if (t - st.colLast[c] >= jackLimit - 0.5) freeCols.push(c);
      }
      if (freeCols.length < r.size) continue;

      const combos: number[][] = [];
      if (r.size >= 3) {
        // Keep 3+ note chords anchored on their cross-hand balanced placement (or mirror only if no 3+ same-hand overload)
        const op = orig[k];
        if (op.length === r.size && op.every((c) => freeCols.includes(c))) combos.push([...op]);
        const mp = op.map((c) => K - 1 - c).sort((a, b) => a - b);
        const mpCounts = new Array<number>(nHands).fill(0);
        for (const c of mp) mpCounts[ergoHandOf(c, K)]++;
        const mpOverload = r.size <= 2 * nHands && mpCounts.some((v) => v >= 3);
        if (!mpOverload && mp.length === r.size && mp.every((c) => freeCols.includes(c)) && mp.some((c, j) => c !== op[j])) combos.push(mp);
        if (!combos.length) continue;
      } else if (r.size === 1) {
        // Include least-recently-hit lane + top centroid/hand-balanced lanes + original lane so all K lanes stay exercised
        const ranked = [...freeCols].sort((a, b) => {
          const da = Math.abs(a - r.centroid * (K - 1));
          const db = Math.abs(b - r.centroid * (K - 1));
          const ha = st.handUse[ergoHandOf(a, K)];
          const hb = st.handUse[ergoHandOf(b, K)];
          return (ha - hb) * 0.5 + (da - db) * (stereo ? 1.5 : 0.4);
        });
        for (const c of ranked.slice(0, 4)) combos.push([c]);
        const stalest = [...freeCols].sort((a, b) => st.colLast[a] - st.colLast[b])[0];
        if (stalest !== undefined && !combos.some((x) => x[0] === stalest)) combos.push([stalest]);
        const oc = orig[k][0];
        if (freeCols.includes(oc) && !combos.some((x) => x[0] === oc)) combos.push([oc]);
      } else {
        // Size === 2: pick up to 4 cross-hand balanced pairs + original pair
        const pairs: { pair: number[]; key: number }[] = [];
        for (let a = 0; a < freeCols.length; a++) {
          for (let b = a + 1; b < freeCols.length; b++) {
            const c1 = freeCols[a], c2 = freeCols[b];
            const h1 = ergoHandOf(c1, K), h2 = ergoHandOf(c2, K);
            const sameH = h1 === h2 ? 6 : 0;
            const bal = (st.handUse[h1] + st.handUse[h2]) * 0.25;
            const cent = Math.abs(((c1 + c2) / 2) / Math.max(1, K - 1) - r.centroid) * (stereo ? 5 : 1);
            pairs.push({ pair: [c1, c2], key: sameH + bal + cent });
          }
        }
        pairs.sort((x, y) => x.key - y.key);
        for (const p of pairs.slice(0, 4)) combos.push(p.pair);
        const op = orig[k];
        if (op.length === 2 && freeCols.includes(op[0]) && freeCols.includes(op[1])) {
          if (!combos.some((x) => x[0] === op[0] && x[1] === op[1])) combos.push([...op]);
        }
      }

      const totH = st.handUse.reduce((s, v) => s + v, 0) + 1;
      for (const rowCols of combos) {
        let stepCost = 0;
        const colLast = [...st.colLast];
        const handLastCol = [...st.handLastCol];
        const handLastT = [...st.handLastT];
        const handUse = [...st.handUse];
        const hc = new Array<number>(nHands).fill(0);
        for (const c of rowCols) hc[ergoHandOf(c, K)]++;
        for (let h = 0; h < nHands; h++) {
          if (hc[h] === 2 && rowCols.length <= nHands) stepCost += 4;
        }
        for (const c of rowCols) {
          const h = ergoHandOf(c, K);
          const dtCol = t - colLast[c];
          if (dtCol < 120) stepCost += (120 - dtCol) * 0.25;
          stepCost += Math.abs(handUse[h] / totH - 1 / nHands) * 3.5;
          if (handLastCol[h] >= 0) {
            const dtH = t - handLastT[h];
            const df = Math.abs(c - handLastCol[h]);
            if (df === 1 && dtH >= 45 && dtH <= 260) stepCost -= 1.2;
            else if (df >= 2 && dtH < 190 && K >= 6) stepCost += (df - 1) * ((190 - dtH) / 140) * 2.5;
          }
          if (stereo) {
            const target = r.centroid * (K - 1);
            stepCost += (Math.abs(c - target) / Math.max(1, K - 1)) * 3.2;
          }
          colLast[c] = t;
          handLastCol[h] = c;
          handLastT[h] = t;
          handUse[h] += 1;
        }
        let lastHand = -1;
        let sameHandRun = 0;
        if (rowCols.length === 1) {
          const c = rowCols[0];
          const h = ergoHandOf(c, K);
          const prevSingle = st.cols.length > 0 && st.cols[st.cols.length - 1].length === 1 ? st.cols[st.cols.length - 1][0] : -1;
          if (prevSingle >= 0) stepCost += (Math.abs(c - prevSingle) / Math.max(1, K - 1)) * 1.4;
          if (h === st.lastHand) {
            sameHandRun = st.sameHandRun + 1;
            if (sameHandRun >= 3) stepCost += (sameHandRun - 2) * 3.5;
          } else {
            sameHandRun = 1;
            if (K <= 6) stepCost -= 0.4;
          }
          lastHand = h;
        }
        nextBeam.push({
          cols: [...st.cols, rowCols],
          colLast,
          handLastCol,
          handLastT,
          handUse,
          lastHand,
          sameHandRun,
          cost: st.cost + stepCost,
        });
      }
    }
    if (!nextBeam.length) return null;
    nextBeam.sort((a, b) => a.cost - b.cost);
    beam = nextBeam.slice(0, BEAM_W);
  }

  const barMoveAndAlt = (barCols: number[][]) => {
    let moveSum = 0, altSum = 0, n = 0;
    for (let k = 1; k < barCols.length; k++) {
      const a = barCols[k - 1].reduce((s, c) => s + c, 0) / Math.max(1, barCols[k - 1].length);
      const b = barCols[k].reduce((s, c) => s + c, 0) / Math.max(1, barCols[k].length);
      moveSum += Math.abs(b - a) / Math.max(1, K - 1);
      if (barCols[k - 1].length === 1 && barCols[k].length === 1) {
        if (ergoHandOf(barCols[k - 1][0], K) !== ergoHandOf(barCols[k][0], K)) altSum++;
      }
      n++;
    }
    return { move: n > 0 ? moveSum / n : 0, alt: n > 0 ? altSum / n : 0 };
  };
  const origStats = barMoveAndAlt(orig);

  for (const best of beam) {
    if (best.cost >= origCost - 1.5) break;
    if (K >= 7) {
      const st = barMoveAndAlt(best.cols);
      if (st.move > origStats.move + 0.015 || Math.abs(st.alt - origStats.alt) > 0.08) continue;
    }
    if (checkBarEdgesSafe(idx, best.cols, rows, cols, jackLimit)) {
      return best.cols;
    }
  }
  return null;
}

/**
 * Apply Ranked/Tournament-style phrase motif reuse, alternating mirror symmetry,
 * layered chorus augmentation, and optional bar-window beam refinement in-place on `cols`.
 */
export function applyMotifSymmetry(
  rows: readonly PlannedRow[],
  cols: number[][],
  opts: MotifSymmetryOptions,
): MotifSymmetryReport {
  const K = opts.keys;
  const barMs = opts.barMs;
  if (K < 2 || !(barMs > 0) || rows.length < 8 || rows.length !== cols.length) {
    return { barsTotal: 0, barsReused: 0, barsMirrored: 0, barsLayered: 0, barsBeamRefined: 0, barsPhraseFills: 0, motifFamilies: 0 };
  }

  const nHands = K > 10 ? 4 : 2;
  const handUse = new Array<number>(nHands).fill(0);
  const groups = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const b = Math.floor((rows[i].t - opts.offset) / barMs + 1e-6);
    const g = groups.get(b) ?? [];
    g.push(i);
    groups.set(b, g);
  }
  const barKeys = [...groups.keys()].sort((a, b) => a - b);
  const motifs: StoredMotif[] = [];
  const guard = new LoopGuard({ maxIterations: 25000, maxMs: 300 });
  const maxRun = Math.max(0, opts.maxConsecutiveReuse ?? MAX_CONSECUTIVE_REUSE);
  const played = (m: { lastBar: number; run: number }, b: number) => { m.run = m.lastBar === b - 1 ? m.run + 1 : 1; m.lastBar = b; };

  let barsReused = 0;
  let barsMirrored = 0;
  let barsLayered = 0;
  let barsBeamRefined = 0;
  let barsPhraseFills = 0;

  const tryPhraseBoundaryFill = (barIdx: number, idx: number[]): boolean => {
    if (K < 4 || idx.length < 4) return false;
    const fillLen = Math.min(4, K, idx.length);
    const tail = idx.slice(-fillLen);
    // Require a contiguous single-note turnaround run in the closing half of the bar
    for (let k = 0; k < tail.length; k++) {
      if (rows[tail[k]].size !== 1) return false;
      if (k > 0) {
        const dt = rows[tail[k]].t - rows[tail[k - 1]].t;
        if (dt <= 0 || dt > barMs * 0.28) return false;
      }
    }
    const origBar = idx.map((i) => cols[i]);
    const prefDir = Math.floor(barIdx / 4) % 2 === 0 ? 1 : -1;
    const prevCol = idx.length > fillLen ? cols[idx[idx.length - fillLen - 1]][0] : cols[tail[0]][0];
    for (const dir of [prefDir, -prefDir]) {
      const startMin = dir > 0 ? 0 : fillLen - 1;
      const startMax = dir > 0 ? K - fillLen : K - 1;
      const start = Math.max(startMin, Math.min(startMax, prevCol + dir));
      const fillCols = Array.from({ length: fillLen }, (_, k) => [start + k * dir]);
      const candBar = [...origBar.slice(0, origBar.length - fillLen), ...fillCols];
      if (fillCols.every((fc, k) => origBar[origBar.length - fillLen + k][0] === fc[0])) continue;
      if (!checkBarEdgesSafe(idx, candBar, rows, cols, opts.jackLimit)) continue;
      if (K >= 7) {
        const mv = (bc: number[][]) => {
          let s = 0;
          for (let k = 1; k < bc.length; k++) s += Math.abs(bc[k][0] - bc[k - 1][0]) / (K - 1);
          return s / Math.max(1, bc.length - 1);
        };
        if (mv(candBar) > mv(origBar) + 0.015) continue;
      }
      idx.forEach((i, k) => { cols[i] = [...candBar[k]]; });
      return true;
    }
    return false;
  };

  for (const b of barKeys) {
    const idx = groups.get(b)!;
    if (idx.length < 3) {
      for (const i of idx) for (const c of cols[i]) handUse[ergoHandOf(c, K)] += 1;
      continue;
    }
    const barStart = opts.offset + b * barMs;
    const relTimes = idx.map((i) => rows[i].t - barStart);
    const sizes = idx.map((i) => rows[i].size);
    const rVec = barRhythmVec(relTimes, sizes, barMs);
    const contour = new Int8Array(idx.length);
    for (let k = 1; k < idx.length; k++) {
      const d = rows[idx[k]].centroid - rows[idx[k - 1]].centroid;
      contour[k] = Math.abs(d) < 0.04 ? 0 : Math.sign(d);
    }

    // Search recent stored motifs using slot-aligned rhythm similarity (tolerates 1-3 pickup/fill differences)
    let matched: { motif: StoredMotif; mode: 'exact' | 'layered' | 'aligned'; sim: number } | null = null;
    for (let m = motifs.length - 1; m >= Math.max(0, motifs.length - 64); m--) {
      if (!guard.step()) break;
      const cand = motifs[m];
      if (cand.lastBar === b - 1 && cand.run >= maxRun) continue;
      const sim = cosineSim(rVec, cand.rhythmVec);
      if (sim < 0.84) continue;
      if (Math.abs(cand.relTimes.length - relTimes.length) > Math.max(2, Math.floor(relTimes.length * 0.25))) continue;

      let alignedRows = 0;
      let exactSizes = cand.relTimes.length === relTimes.length;
      let supersetSizes = cand.relTimes.length === relTimes.length;
      for (let k = 0; k < relTimes.length; k++) {
        let bestJ = -1, bestDt = 17;
        for (let j = 0; j < cand.relTimes.length; j++) {
          const dt = Math.abs(relTimes[k] - cand.relTimes[j]);
          if (dt < bestDt) { bestDt = dt; bestJ = j; }
        }
        if (bestJ >= 0) {
          alignedRows++;
          if (exactSizes && sizes[k] !== cand.sizes[bestJ]) exactSizes = false;
          if (supersetSizes && sizes[k] < cand.sizes[bestJ]) supersetSizes = false;
        } else {
          exactSizes = false;
          supersetSizes = false;
        }
      }
      if (alignedRows < Math.max(3, Math.ceil(relTimes.length * 0.72))) continue;
      const mode: 'exact' | 'layered' | 'aligned' =
        exactSizes ? 'exact' : supersetSizes && sizes.some((s, k) => s > cand.sizes[k]) ? 'layered' : 'aligned';
      if (!matched || sim > matched.sim + 0.02) {
        matched = { motif: cand, mode, sim };
        if (mode === 'exact' && sim >= 0.96) break;
      }
    }

    let applied = false;
    if (matched) {
      const { motif, mode } = matched;
      const avgCentroid = idx.reduce((s, i) => s + rows[i].centroid, 0) / idx.length;
      const idCand = motif.cols;
      const mirCand = mirrorCols(motif.cols, K);

      // Decide orientation order: prefer alternating mirror (A -> mirror(A) -> A) unless strong stereo lean dictates side
      let preferMirror = !motif.lastMirrored;
      if (opts.stereo && Math.abs(avgCentroid - 0.5) >= 0.12) {
        const idDist = Math.abs(meanNormLane(idCand, K) - avgCentroid);
        const mirDist = Math.abs(meanNormLane(mirCand, K) - avgCentroid);
        preferMirror = mirDist < idDist;
      }
      const order: { base: number[][]; isMirror: boolean }[] = preferMirror
        ? [{ base: mirCand, isMirror: true }, { base: idCand, isMirror: false }]
        : [{ base: idCand, isMirror: false }, { base: mirCand, isMirror: true }];

      const hasSameHandOverload = (barCols: number[][]) =>
        K >= 4 && barCols.some((r) => {
          if (r.length < 3 || r.length > 2 * nHands) return false;
          const cnt = new Array<number>(nHands).fill(0);
          for (const c of r) cnt[ergoHandOf(c, K)]++;
          return cnt.some((v) => v >= 3);
        });

      for (const opt of order) {
        if (mode === 'exact' && !hasSameHandOverload(opt.base)) {
          if (checkBarEdgesSafe(idx, opt.base, rows, cols, opts.jackLimit)) {
            idx.forEach((i, k) => { cols[i] = [...opt.base[k]]; });
            motif.lastMirrored = opt.isMirror;
            played(motif, b);
            barsReused++;
            if (opt.isMirror) barsMirrored++;
            applied = true;
            break;
          }
        } else {
          const built = buildAlignedMotifBar(idx, relTimes, motif.relTimes, opt.base, rows, cols, K, opts.jackLimit, handUse);
          if (built && built.exactCount + built.layeredCount >= Math.max(3, Math.floor(idx.length * 0.6))) {
            idx.forEach((i, k) => { cols[i] = built.out[k]; });
            motif.lastMirrored = opt.isMirror;
            played(motif, b);
            if (mode === 'layered' || built.layeredCount > 0) barsLayered++;
            else barsReused++;
            if (opt.isMirror) barsMirrored++;
            applied = true;
            break;
          }
        }
      }
    }

    if (!applied) {
      const barCentroid = idx.reduce((s, i) => s + rows[i].centroid, 0) / idx.length;
      const strongStereo = !!opts.stereo && Math.abs(barCentroid - 0.5) >= 0.12;
      // Optionally refine non-motif bar with bounded look-ahead beam search (skip on strong stereo-panned bars)
      if (opts.beamRefine !== false && K >= 4 && !strongStereo) {
        const refined = beamRefineBar(idx, rows, cols, K, opts.jackLimit, handUse, !!opts.stereo, guard);
        if (refined) {
          idx.forEach((i, k) => { cols[i] = refined[k]; });
          barsBeamRefined++;
        }
        // Clean phrase-boundary turnaround fill on the closing bar of a 4-bar phrase
        if (b >= 3 && (b + 1) % 4 === 0 && tryPhraseBoundaryFill(b, idx)) {
          barsPhraseFills++;
        }
      }
      // Store this bar as a new motif template for later repetitions
      motifs.push({
        id: motifs.length,
        relTimes,
        sizes,
        rhythmVec: rVec,
        contour,
        cols: idx.map((i) => [...cols[i]]),
        lastMirrored: false,
        lastBar: b,
        run: 0,
      });
    }

    // Decay and update running anatomical hand load
    for (let h = 0; h < nHands; h++) handUse[h] *= 0.85;
    for (const i of idx) {
      for (const c of cols[i]) handUse[ergoHandOf(c, K)] += 1;
    }
  }

  return {
    barsTotal: barKeys.length,
    barsReused,
    barsMirrored,
    barsLayered,
    barsBeamRefined,
    barsPhraseFills,
    motifFamilies: motifs.length,
  };
}

export interface LnReleaseAlignOptions {
  /** Minimum LN hold duration (ms) to preserve as a hold (default 90). */
  minHoldMs?: number;
  /** Minimum release gap (ms) before the next note in the same lane (default 45). */
  minReleaseGapMs?: number;
  /** Maximum stagger window (ms) to snap an LN tail onto a same-hand tap (default 45). */
  maxSnapMs?: number;
}

/**
 * Clean up awkward 12..maxSnapMs same-hand LN release staggers in-place on `notes`:
 * either snaps the LN end cleanly onto the nearby same-hand tap (visual & motor sync,
 * typical of Ranked/Tourney LN charts) or pulls it cleanly before the tap (>= 55 ms gap)
 * without violating minHoldMs or next-note lane clearance.
 *
 * Never called by Strict Vibe Mapping v2 (`src/vibe/*`).
 */
export function alignLnReleases(
  notes: Note[],
  keys: number,
  opts: LnReleaseAlignOptions = {},
): number {
  if (keys < 2 || notes.length < 2) return 0;
  const minHoldMs = opts.minHoldMs ?? 90;
  const minReleaseGapMs = opts.minReleaseGapMs ?? 45;
  const maxSnapMs = opts.maxSnapMs ?? 45;
  const sorted = sortNotes([...notes]);

  // Build next-note-in-column lookup and per-hand tap times
  const nextInCol = new Map<Note, number>();
  const lastInCol = new Map<number, Note>();
  const nHands = keys > 10 ? 4 : 2;
  const handTaps: { time: number; col: number }[][] = Array.from({ length: nHands }, () => []);
  for (const n of sorted) {
    const prev = lastInCol.get(n.column);
    if (prev) nextInCol.set(prev, n.time);
    lastInCol.set(n.column, n);
    handTaps[ergoHandOf(n.column, keys)].push({ time: n.time, col: n.column });
  }

  let fixed = 0;
  for (const n of sorted) {
    if (n.endTime === undefined || n.endTime <= n.time) continue;
    const end = n.endTime;
    const nextT = nextInCol.get(n) ?? Infinity;
    const maxAllowedEnd = nextT - minReleaseGapMs;
    const h = ergoHandOf(n.column, keys);
    const taps = handTaps[h];

    // Find closest same-hand tap on a different lane inside the awkward 12..maxSnapMs stagger zone
    let bestTap = -1;
    let bestDist = Infinity;
    for (const tap of taps) {
      if (tap.col === n.column) continue;
      const dist = Math.abs(tap.time - end);
      if (dist < 12) { bestTap = -1; bestDist = 0; break; } // Already cleanly synced to a same-hand tap
      if (dist <= maxSnapMs && dist < bestDist) {
        bestDist = dist;
        bestTap = tap.time;
      }
    }
    if (bestTap < 0) continue;

    // Prefer exact sync onto the same-hand tap if lane clearance & minHoldMs allow
    if (bestTap - n.time >= minHoldMs && bestTap <= maxAllowedEnd) {
      n.endTime = bestTap;
      fixed++;
    } else if (bestTap - 55 - n.time >= minHoldMs && bestTap - 55 <= maxAllowedEnd) {
      // Otherwise release cleanly >= 55 ms before the tap so fingers never fight
      n.endTime = bestTap - 55;
      fixed++;
    }
  }
  return fixed;
}

export interface ChartMotifOptions {
  keys: number;
  barMs: number;
  offset: number;
  jackMs: number;
  /** When true, never flip the directional sign of consecutive row centroids (preserves Sound Direction). */
  preserveDirection?: boolean;
  /** most bars in a row that replay one motif (default MAX_CONSECUTIVE_REUSE) */
  maxConsecutiveReuse?: number;
}

/**
 * Post-placement note-level motif reuse for non-grid generators (`SoundDriven` / `MusicChart`):
 * unifies repeating bars with identical or mirrored column layouts while strictly preserving
 * exact millisecond note times, LN durations, jackMs, non-overlapping lanes, and optional Sound Direction.
 */
export function applyChartMotifSymmetry(
  notes: Note[],
  opts: ChartMotifOptions,
): { barsReused: number; barsMirrored: number } {
  const K = opts.keys;
  if (K < 2 || !(opts.barMs > 0) || notes.length < 12) return { barsReused: 0, barsMirrored: 0 };

  const sorted = sortNotes([...notes]);
  const rows: { t: number; notes: Note[] }[] = [];
  for (const n of sorted) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - n.time) <= 3) prev.notes.push(n);
    else rows.push({ t: n.time, notes: [n] });
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const b = Math.floor((rows[i].t - opts.offset) / opts.barMs + 1e-6);
    const g = groups.get(b) ?? [];
    g.push(i);
    groups.set(b, g);
  }
  const barKeys = [...groups.keys()].sort((a, b) => a - b);
  const nHands = K > 10 ? 4 : 2;

  interface NoteMotif {
    relTimes: number[];
    sizes: number[];
    rhythmVec: Float32Array;
    cols: number[][];
    lastMirrored: boolean;
    lastBar: number;
    run: number;
  }
  const motifs: NoteMotif[] = [];
  const guard = new LoopGuard({ maxIterations: 15000, maxMs: 200 });
  const maxRun = Math.max(0, opts.maxConsecutiveReuse ?? MAX_CONSECUTIVE_REUSE);
  let barsReused = 0;
  let barsMirrored = 0;

  const rowMean = (cs: number[]) => cs.reduce((s, c) => s + c, 0) / Math.max(1, cs.length);

  const canApplyCols = (idx: number[], candCols: number[][]): boolean => {
    const first = idx[0];
    const last = idx[idx.length - 1];
    // Check odd-K / multi-K 3+ same-hand overload
    if (K >= 4) {
      for (const rc of candCols) {
        if (rc.length >= 3 && rc.length <= 2 * nHands) {
          const hc = new Array<number>(nHands).fill(0);
          for (const c of rc) hc[ergoHandOf(c, K)]++;
          if (hc.some((v) => v >= 3)) return false;
        }
      }
    }
    // Preserve bar direction if requested (SoundDriven: keep >= 80% of directional steps intact)
    if (opts.preserveDirection) {
      let dirSteps = 0, dirKept = 0;
      for (let k = 1; k < idx.length; k++) {
        const origSign = Math.sign(rowMean(rows[idx[k]].notes.map((n) => n.column)) - rowMean(rows[idx[k - 1]].notes.map((n) => n.column)));
        if (origSign === 0) continue;
        dirSteps++;
        const candSign = Math.sign(rowMean(candCols[k]) - rowMean(candCols[k - 1]));
        if (candSign === origSign) dirKept++;
      }
      if (dirSteps > 0 && dirKept / dirSteps < 0.8) return false;
    }
    // Check lane jackMs and LN non-overlap against preceding notes, intra-bar notes, and following notes
    const laneEnd = new Array<number>(K).fill(-Infinity);
    const laneStart = new Array<number>(K).fill(-Infinity);
    for (let i = 0; i < first; i++) {
      for (const n of rows[i].notes) {
        const end = n.endTime ?? n.time;
        if (end > laneEnd[n.column]) laneEnd[n.column] = end;
        if (n.time > laneStart[n.column]) laneStart[n.column] = n.time;
      }
    }
    for (let k = 0; k < idx.length; k++) {
      const r = rows[idx[k]];
      if (candCols[k].length !== r.notes.length) return false;
      const usedInRow = new Set<number>();
      for (let j = 0; j < r.notes.length; j++) {
        const c = candCols[k][j];
        if (c < 0 || c >= K || usedInRow.has(c)) return false;
        usedInRow.add(c);
        const t = r.notes[j].time;
        const end = r.notes[j].endTime ?? t;
        if (t - laneStart[c] < opts.jackMs - 0.5) return false;
        if (laneEnd[c] > t - Math.min(40, opts.jackMs * 0.5)) return false;
        laneStart[c] = t;
        laneEnd[c] = end;
      }
    }
    for (let i = last + 1; i < rows.length; i++) {
      const t = rows[i].t;
      if (t - rows[last].t > 5000) break;
      for (const n of rows[i].notes) {
        if (t - laneStart[n.column] < opts.jackMs - 0.5) return false;
        if (laneEnd[n.column] > t - Math.min(40, opts.jackMs * 0.5)) return false;
      }
    }
    return true;
  };

  /** Build slot-aligned candidate columns for a bar from a stored motif (handles layered chorus chords & 1-2 pickup diffs). */
  const buildAlignedNoteCols = (idx: number[], relTimes: number[], motif: NoteMotif, baseCols: number[][]): number[][] | null => {
    const first = idx[0];
    const laneEnd = new Array<number>(K).fill(-Infinity);
    const laneStart = new Array<number>(K).fill(-Infinity);
    const handUse = new Array<number>(nHands).fill(0);
    for (let i = Math.max(0, first - 32); i < first; i++) {
      for (const n of rows[i].notes) {
        const end = n.endTime ?? n.time;
        if (end > laneEnd[n.column]) laneEnd[n.column] = end;
        if (n.time > laneStart[n.column]) laneStart[n.column] = n.time;
        handUse[ergoHandOf(n.column, K)] += 1;
      }
    }
    const out: number[][] = [];
    let matchedRows = 0;
    for (let k = 0; k < idx.length; k++) {
      const r = rows[idx[k]];
      const sz = r.notes.length;
      const t = r.t;
      let mIdx = -1, bestDt = 19;
      for (let j = 0; j < motif.relTimes.length; j++) {
        const dt = Math.abs(relTimes[k] - motif.relTimes[j]);
        if (dt < bestDt) { bestDt = dt; mIdx = j; }
      }
      const picked: number[] = [];
      const handCap = K <= 3 ? K : Math.max(2, Math.ceil(sz / nHands));
      const hc = (h: number) => picked.reduce((s, c) => s + (ergoHandOf(c, K) === h ? 1 : 0), 0);
      const laneOk = (c: number) =>
        !picked.includes(c) &&
        t - laneStart[c] >= opts.jackMs - 0.5 &&
        laneEnd[c] <= t - Math.min(40, opts.jackMs * 0.5);

      if (mIdx >= 0) {
        for (const c of baseCols[mIdx]) {
          if (picked.length >= sz) break;
          if (laneOk(c) && hc(ergoHandOf(c, K)) < handCap) picked.push(c);
        }
        if (picked.length >= Math.min(sz, baseCols[mIdx].length)) matchedRows++;
      }
      // Fill remaining slots (e.g. extra chorus chord layers or unmatched pickup rows) from original lanes first, then balanced lanes
      for (const n of r.notes) {
        if (picked.length >= sz) break;
        if (laneOk(n.column) && hc(ergoHandOf(n.column, K)) < handCap) picked.push(n.column);
      }
      const origCenter = rowMean(r.notes.map((n) => n.column));
      while (picked.length < sz) {
        let bestC = -1, bestCost = Infinity;
        const totH = handUse.reduce((s, v) => s + v, 0) + 1;
        for (let c = 0; c < K; c++) {
          if (!laneOk(c)) continue;
          const h = ergoHandOf(c, K);
          const capPen = hc(h) >= handCap ? 40 : hc(h) >= 2 ? 18 : hc(h) * 4;
          const bal = (handUse[h] / totH - 1 / nHands) * 5;
          const dist = Math.abs(c - origCenter) / Math.max(1, K - 1);
          const cost = capPen + bal + dist;
          if (cost < bestCost) { bestCost = cost; bestC = c; }
        }
        if (bestC < 0) return null;
        picked.push(bestC);
      }
      picked.sort((a, b) => a - b);
      for (let j = 0; j < sz; j++) {
        const c = picked[j];
        const end = r.notes[j].endTime ?? r.notes[j].time;
        laneStart[c] = r.notes[j].time;
        if (end > laneEnd[c]) laneEnd[c] = end;
        handUse[ergoHandOf(c, K)] += 1;
      }
      out.push(picked);
    }
    if (matchedRows < Math.max(3, Math.floor(idx.length * 0.65))) return null;
    return out;
  };

  for (const b of barKeys) {
    const idx = groups.get(b)!;
    if (idx.length < 3) continue;
    const barStart = opts.offset + b * opts.barMs;
    const relTimes = idx.map((i) => rows[i].t - barStart);
    const sizes = idx.map((i) => rows[i].notes.length);
    const rVec = barRhythmVec(relTimes, sizes, opts.barMs);

    let matched: { motif: NoteMotif; exact: boolean; sim: number } | null = null;
    for (let m = motifs.length - 1; m >= Math.max(0, motifs.length - 48); m--) {
      if (!guard.step()) break;
      const cand = motifs[m];
      if (cand.lastBar === b - 1 && cand.run >= maxRun) continue;
      if (Math.abs(cand.relTimes.length - relTimes.length) > Math.max(2, Math.floor(relTimes.length * 0.25))) continue;
      const sim = cosineSim(rVec, cand.rhythmVec);
      if (sim < 0.85) continue;
      let aligned = 0;
      let exact = cand.relTimes.length === relTimes.length;
      for (let k = 0; k < relTimes.length; k++) {
        let bestJ = -1, bestDt = 19;
        for (let j = 0; j < cand.relTimes.length; j++) {
          const dt = Math.abs(relTimes[k] - cand.relTimes[j]);
          if (dt < bestDt) { bestDt = dt; bestJ = j; }
        }
        if (bestJ >= 0) {
          aligned++;
          if (exact && sizes[k] !== cand.sizes[bestJ]) exact = false;
        } else {
          exact = false;
        }
      }
      if (aligned < Math.max(3, Math.ceil(relTimes.length * 0.72))) continue;
      if (!matched || sim > matched.sim + 0.02) {
        matched = { motif: cand, exact, sim };
        if (exact && sim >= 0.96) break;
      }
    }

    let applied = false;
    if (matched) {
      const { motif, exact } = matched;
      const idCand = motif.cols;
      const mirCand = mirrorCols(motif.cols, K);
      const order = opts.preserveDirection
        ? [{ cols: idCand, mir: false }, { cols: mirCand, mir: true }]
        : !motif.lastMirrored
          ? [{ cols: mirCand, mir: true }, { cols: idCand, mir: false }]
          : [{ cols: idCand, mir: false }, { cols: mirCand, mir: true }];
      for (const opt of order) {
        const candCols = exact ? opt.cols : buildAlignedNoteCols(idx, relTimes, motif, opt.cols);
        if (candCols && canApplyCols(idx, candCols)) {
          idx.forEach((rowIdx, k) => {
            rows[rowIdx].notes.forEach((n, j) => { n.column = candCols[k][j]; });
          });
          motif.lastMirrored = opt.mir;
          motif.run = motif.lastBar === b - 1 ? motif.run + 1 : 1;
          motif.lastBar = b;
          barsReused++;
          if (opt.mir) barsMirrored++;
          applied = true;
          break;
        }
      }
    }

    if (!applied) {
      motifs.push({
        relTimes,
        sizes,
        rhythmVec: rVec,
        cols: idx.map((i) => rows[i].notes.map((n) => n.column)),
        lastMirrored: false,
        lastBar: b,
        run: 0,
      });
    }
  }

  return { barsReused, barsMirrored };
}

