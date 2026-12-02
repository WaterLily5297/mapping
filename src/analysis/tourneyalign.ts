/**
 * Tournament / Ranked chart quality alignment evaluator, distribution matcher,
 * and lightweight Bradley-Terry A/B pairwise preference calibrator (1K..18K).
 *
 * Strictly read-only and completely independent of Strict Vibe Mapping v2 (`src/vibe/*`).
 */
import { type Beatmap, type Note, type TimingPoint, createBeatmap, getKeys, sortNotes } from '../core/beatmap';
import { scoreFeel } from './feelmodel';
import { analyzeKinematics, type KinematicsReport } from './kinematics';
import { rng } from '../core/rng';
import rankedReferenceData from './ranked-reference.json';

export type AlignmentBand = 'Tourney-Ready' | 'Ranked-Grade' | 'Playable' | 'Draft' | 'Raw';

export interface AlignmentDimensions {
  /** 0..100: Standalone 1K..18K biomechanical Feel Score */
  ergonomicFeel: number;
  /** 0..100: Exact / left-right mirrored / backbone-layered motif reuse across repeating bars */
  motifConsistency: number;
  /** 0..100: Downbeat prominence, absence of pseudo-roll jack traps, and clean LN release alignment */
  visualReadability: number;
  /** 0..100: Section-level density & chord-size contrast (verse vs chorus pacing) */
  dynamicContrast: number;
  /** 0..100: Intra-phrase pattern grammar coherence without erratic bar-to-bar whiplash */
  patternGrammar: number;
}

export interface ChartDistribution {
  keys: number;
  notes: number;
  rows: number;
  /** Normalized Shannon entropy of column usage (0..1; 1 = perfectly uniform across K lanes) */
  columnEntropy: number;
  /** Fractions summing to 1: [single, jump(2), hand(3), quadPlus(4+)] */
  chordHistogram: [number, number, number, number];
  lnRatio: number;
  meanLnMs: number;
  rollRate: number;
  altRate: number;
  jackRate: number;
  peakToCalmRatio: number;
  npsMean: number;
  npsP90: number;
}

export interface TourneyAlignmentReport {
  keys: number;
  alignmentScore: number;
  band: AlignmentBand;
  /** 0..100 statistical similarity against built-in real osu!mania Ranked/Loved baseline for this key count */
  rankedSimilarity: number;
  /** Objective hand-kinematics, micro-component clustering, hidden anchors & 2K cyclic geometric flows */
  kinematics: KinematicsReport;
  dimensions: AlignmentDimensions;
  distribution: ChartDistribution;
  diagnostics: {
    barsAnalyzed: number;
    repeatingBarPairs: number;
    motifMatchedPairs: number;
    mirroredPairs: number;
    pseudoRollTraps: number;
    lnStaggerCount: number;
  };
}

export interface DistributionComparison {
  /** 0..100 similarity score against reference Ranked/Tourney distribution */
  similarity: number;
  chordJsd: number;
  featureL1: number;
  deltas: {
    columnEntropy: number;
    lnRatio: number;
    rollRate: number;
    altRate: number;
    jackRate: number;
    peakToCalmRatio: number;
    chordSingle: number;
    chordJump: number;
    chordHand: number;
    chordQuadPlus: number;
  };
}

export interface PairwisePreferenceItem {
  id: string;
  keys: number;
  /** 5 alignment dimensions in [0..100]: [ergonomicFeel, motifConsistency, visualReadability, dynamicContrast, patternGrammar] */
  dimsA: [number, number, number, number, number];
  dimsB: [number, number, number, number, number];
  winner: 'A' | 'B';
  tags?: string[];
}

export interface AlignmentWeights {
  ergonomicFeel: number;
  motifConsistency: number;
  visualReadability: number;
  dynamicContrast: number;
  patternGrammar: number;
}

export const DEFAULT_ALIGNMENT_WEIGHTS: AlignmentWeights = {
  ergonomicFeel: 0.30,
  motifConsistency: 0.25,
  visualReadability: 0.20,
  dynamicContrast: 0.12,
  patternGrammar: 0.13,
};

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const pSplit = Math.floor(K / 2);
  if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
  return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
}

interface ChartRow {
  t: number;
  notes: Note[];
  cols: number[];
}

function groupRows(notes: readonly Note[]): ChartRow[] {
  const sorted = sortNotes([...notes]);
  const rows: ChartRow[] = [];
  for (const n of sorted) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - n.time) <= 3) {
      prev.notes.push(n);
      if (!prev.cols.includes(n.column)) prev.cols.push(n.column);
    } else {
      rows.push({ t: n.time, notes: [n], cols: [n.column] });
    }
  }
  for (const r of rows) r.cols.sort((a, b) => a - b);
  return rows;
}

function dominantBarTiming(map: Beatmap, rows: ChartRow[]): { offset: number; barMs: number; beatMs: number } {
  const reds = map.timingPoints.filter((tp) => tp.uninherited && tp.beatLength > 0);
  if (reds.length > 0) {
    const tp = reds[0];
    const meter = Math.max(1, Math.round(tp.meter || 4));
    return { offset: tp.time, barMs: tp.beatLength * meter, beatMs: tp.beatLength };
  }
  // Fallback: estimate beat length from median row IOI (assuming ~1/4 beat or 1/2 beat)
  const iois: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const dt = rows[i].t - rows[i - 1].t;
    if (dt >= 40 && dt <= 800) iois.push(dt);
  }
  iois.sort((a, b) => a - b);
  const med = iois.length ? iois[Math.floor(iois.length / 2)] : 125;
  let beatMs = med;
  while (beatMs < 250) beatMs *= 2;
  while (beatMs > 600) beatMs /= 2;
  return { offset: rows[0]?.t ?? 0, barMs: beatMs * 4, beatMs };
}

function barRhythmSignature(rows: ChartRow[], barStart: number, barMs: number): Float32Array {
  const vec = new Float32Array(16);
  for (const r of rows) {
    const slot = Math.max(0, Math.min(15, Math.round(((r.t - barStart) / barMs) * 16) % 16));
    vec[slot] += r.cols.length;
  }
  return vec;
}

function cosine(a: Float32Array, b: Float32Array): number {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return x > 0 && y > 0 ? d / Math.sqrt(x * y) : 0;
}

function motifMatchRatio(
  a: ChartRow[],
  aStart: number,
  b: ChartRow[],
  bStart: number,
  K: number,
): { matched: boolean; mirrored: boolean } {
  if (a.length < 3 || b.length < 3) return { matched: false, mirrored: false };
  let exactOverlap = 0;
  let mirrorOverlap = 0;
  let total = 0;
  let alignedRows = 0;
  for (let i = 0; i < b.length; i++) {
    const rb = b[i].t - bStart;
    let bestJ = -1, bestDt = 18;
    for (let j = 0; j < a.length; j++) {
      const dt = Math.abs(rb - (a[j].t - aStart));
      if (dt < bestDt) { bestDt = dt; bestJ = j; }
    }
    if (bestJ < 0) continue;
    alignedRows++;
    const ca = a[bestJ].cols;
    const cb = b[i].cols;
    const minLen = Math.min(ca.length, cb.length);
    total += minLen;
    // Measure exact and mirrored column set inclusion (supports both exact repeats and layered chorus augmentation)
    for (const c of ca) {
      if (cb.includes(c)) exactOverlap++;
      if (cb.includes(K - 1 - c)) mirrorOverlap++;
    }
  }
  if (alignedRows < Math.max(3, Math.ceil(Math.min(a.length, b.length) * 0.65)) || total === 0) {
    return { matched: false, mirrored: false };
  }
  const exactRate = exactOverlap / total;
  const mirrorRate = mirrorOverlap / total;
  if (mirrorRate >= 0.7 && mirrorRate >= exactRate) return { matched: true, mirrored: true };
  if (exactRate >= 0.7) return { matched: true, mirrored: false };
  return { matched: false, mirrored: false };
}

function bandForScore(score: number): AlignmentBand {
  if (score >= 82) return 'Tourney-Ready';
  if (score >= 70) return 'Ranked-Grade';
  if (score >= 56) return 'Playable';
  if (score >= 40) return 'Draft';
  return 'Raw';
}

export function evaluateTourneyAlignment(
  map: Beatmap,
  weights: AlignmentWeights = DEFAULT_ALIGNMENT_WEIGHTS,
): TourneyAlignmentReport {
  const K = getKeys(map);
  const feel = scoreFeel(map);
  const rows = groupRows(map.notes);

  // Column usage entropy + chord histogram + LN stats + roll/alt/jack rates
  const colCounts = new Array<number>(K).fill(0);
  let single = 0, jump = 0, hand = 0, quadPlus = 0;
  let lnCount = 0, lnDurSum = 0;
  let rollCount = 0, altCount = 0, jackCount = 0, transCount = 0;
  let pseudoRollTraps = 0;
  let rollRun = 0;
  let prevSingleCol = -1;
  let prevSingleT = -Infinity;
  const colLastT = new Array<number>(K).fill(-Infinity);

  for (const r of rows) {
    const sz = r.cols.length;
    if (sz <= 1) single++;
    else if (sz === 2) jump++;
    else if (sz === 3) hand++;
    else quadPlus++;

    let rowHasJack = false;
    for (const n of r.notes) {
      if (n.column >= 0 && n.column < K) colCounts[n.column]++;
      if (n.endTime !== undefined && n.endTime > n.time) {
        lnCount++;
        lnDurSum += n.endTime - n.time;
      }
      if (r.t - colLastT[n.column] < 165) rowHasJack = true;
    }

    if (sz === 1 && prevSingleCol >= 0) {
      const c = r.cols[0];
      const dt = r.t - prevSingleT;
      if (dt > 0 && dt <= 350) {
        transCount++;
        const hPrev = ergoHandOf(prevSingleCol, K);
        const hCurr = ergoHandOf(c, K);
        if (c === prevSingleCol) {
          jackCount++;
          if (rollRun >= 3 && dt < 120) pseudoRollTraps++;
          rollRun = 0;
        } else if (hPrev !== hCurr) {
          altCount++;
          rollRun = 0;
        } else if (Math.abs(c - prevSingleCol) === 1) {
          rollCount++;
          rollRun++;
        } else {
          rollRun = 0;
        }
      } else {
        rollRun = 0;
      }
    } else if (rowHasJack && rollRun >= 3) {
      pseudoRollTraps++;
      rollRun = 0;
    } else {
      rollRun = 0;
    }

    if (sz === 1) {
      prevSingleCol = r.cols[0];
      prevSingleT = r.t;
    } else {
      prevSingleCol = -1;
    }
    for (const c of r.cols) colLastT[c] = r.t;
  }

  const totalNotes = Math.max(1, map.notes.length);
  const totalRows = Math.max(1, rows.length);
  let entropy = 0;
  if (K > 1) {
    for (const cnt of colCounts) {
      if (cnt <= 0) continue;
      const p = cnt / totalNotes;
      entropy -= p * Math.log2(p);
    }
    entropy /= Math.log2(K);
  } else {
    entropy = 1;
  }

  // Group into bars for Motif Consistency, Downbeat Clarity, and Pattern Grammar
  const { offset, barMs, beatMs } = dominantBarTiming(map, rows);
  const barMap = new Map<number, ChartRow[]>();
  for (const r of rows) {
    const b = Math.floor((r.t - offset) / barMs + 1e-6);
    const list = barMap.get(b) ?? [];
    list.push(r);
    barMap.set(b, list);
  }
  const barIndices = [...barMap.keys()].sort((a, b) => a - b);
  const barSigs = barIndices.map((b) => {
    const rs = barMap.get(b)!;
    const bStart = offset + b * barMs;
    return { b, rows: rs, sig: barRhythmSignature(rs, bStart, barMs), bStart };
  });

  // 1. Motif Consistency (slot-aligned across repeating bars, checking all recent rhythmically-similar candidates)
  let repeatingBarPairs = 0;
  let motifMatchedPairs = 0;
  let mirroredPairs = 0;
  for (let i = 1; i < barSigs.length; i++) {
    const cur = barSigs[i];
    if (cur.rows.length < 3) continue;
    let foundRhythmRepeat = false;
    let matchedAny = false;
    let matchedMirrored = false;
    for (let j = i - 1; j >= Math.max(0, i - 24); j--) {
      const prev = barSigs[j];
      if (Math.abs(prev.rows.length - cur.rows.length) > Math.max(2, Math.floor(cur.rows.length * 0.25))) continue;
      if (cosine(cur.sig, prev.sig) >= 0.85) {
        foundRhythmRepeat = true;
        if (K === 1) {
          matchedAny = true;
          break;
        }
        const m = motifMatchRatio(prev.rows, prev.bStart, cur.rows, cur.bStart, K);
        if (m.matched) {
          matchedAny = true;
          if (m.mirrored) matchedMirrored = true;
          break;
        }
      }
    }
    if (foundRhythmRepeat) {
      repeatingBarPairs++;
      if (matchedAny) {
        motifMatchedPairs++;
        if (matchedMirrored) mirroredPairs++;
      }
    }
  }
  const motifConsistency =
    repeatingBarPairs === 0
      ? 55
      : +clamp(100 * (motifMatchedPairs / repeatingBarPairs), 0, 100).toFixed(1);

  // 2. Visual Readability: downbeat prominence + pseudo-roll trap rate + LN release clarity
  let downbeatSum = 0, downbeatN = 0, offbeatSum = 0, offbeatN = 0;
  for (const r of rows) {
    const phase = (((r.t - offset) % beatMs) + beatMs) % beatMs;
    const distToBeat = Math.min(phase, beatMs - phase);
    if (distToBeat <= Math.min(18, beatMs * 0.08)) {
      downbeatSum += r.cols.length;
      downbeatN++;
    } else {
      offbeatSum += r.cols.length;
      offbeatN++;
    }
  }
  const dbAvg = downbeatN > 0 ? downbeatSum / downbeatN : 1;
  const obAvg = offbeatN > 0 ? offbeatSum / offbeatN : 1;
  const downbeatScore = offbeatN === 0 ? 85 : clamp(60 + (dbAvg / Math.max(0.5, obAvg) - 0.85) * 65, 25, 100);

  let lnStaggerCount = 0;
  const lns = map.notes.filter((n) => n.endTime !== undefined && n.endTime > n.time);
  if (lns.length > 0) {
    for (const ln of lns) {
      const end = ln.endTime!;
      const h = ergoHandOf(ln.column, K);
      const staggered = rows.some(
        (r) =>
          Math.abs(r.t - end) >= 12 &&
          Math.abs(r.t - end) <= 45 &&
          r.cols.some((c) => c !== ln.column && ergoHandOf(c, K) === h),
      );
      if (staggered) lnStaggerCount++;
    }
  }
  const lnClarityScore = lns.length === 0 ? 100 : clamp(100 * (1 - lnStaggerCount / lns.length), 0, 100);
  const trapPenalty = clamp((pseudoRollTraps / Math.max(1, rows.length / 40)) * 18, 0, 45);
  const visualReadability = +clamp(0.55 * downbeatScore + 0.45 * lnClarityScore - trapPenalty, 0, 100).toFixed(1);

  // 3. Dynamic Contrast (2s windowed NPS & chord contrast)
  const winNps = feel.windows.map((w) => w.nps).filter((x) => x > 0).sort((a, b) => a - b);
  const npsMean = winNps.length ? winNps.reduce((s, x) => s + x, 0) / winNps.length : 0;
  const npsP20 = winNps.length ? winNps[Math.floor(winNps.length * 0.2)] : 0;
  const npsP90 = winNps.length ? winNps[Math.min(winNps.length - 1, Math.floor(winNps.length * 0.9))] : 0;
  const peakToCalmRatio = npsP20 > 0 ? npsP90 / npsP20 : 1;
  // Ranked/Tourney maps typically sit around 1.25x..2.8x peak/calm ratio
  const dynamicContrast =
    winNps.length < 3
      ? 60
      : +clamp(100 * (1 - Math.abs(Math.log2(clamp(peakToCalmRatio, 1, 5)) - 0.85) / 1.35), 20, 100).toFixed(1);

  // 4. Pattern Grammar Coherence (intra-phrase bar-to-bar stylistic continuity)
  const barStyleVecs = barSigs.map((bs) => {
    const nRows = Math.max(1, bs.rows.length);
    let s1 = 0, sc = 0, sln = 0;
    for (const r of bs.rows) {
      if (r.cols.length === 1) s1++;
      else sc++;
      if (r.notes.some((n) => n.endTime !== undefined && n.endTime > n.time)) sln++;
    }
    const dens = clamp(bs.rows.length / 20, 0, 1);
    return [s1 / nRows, sc / nRows, sln / nRows, dens];
  });
  let grammarSum = 0, grammarN = 0;
  for (let i = 1; i < barStyleVecs.length; i++) {
    // Compare adjacent bars within the same 4-bar phrase
    if (barSigs[i].b !== barSigs[i - 1].b + 1) continue;
    if (barSigs[i].b % 4 === 0) continue; // Allow intentional phrase-boundary shifts
    let l1 = 0;
    for (let d = 0; d < 4; d++) l1 += Math.abs(barStyleVecs[i][d] - barStyleVecs[i - 1][d]);
    grammarSum += clamp(1 - l1 / 2.2, 0, 1);
    grammarN++;
  }
  const patternGrammar = grammarN === 0 ? 65 : +clamp(100 * (grammarSum / grammarN), 0, 100).toFixed(1);

  const dimensions: AlignmentDimensions = {
    ergonomicFeel: +feel.score.toFixed(1),
    motifConsistency,
    visualReadability,
    dynamicContrast,
    patternGrammar,
  };

  const wSum =
    weights.ergonomicFeel +
    weights.motifConsistency +
    weights.visualReadability +
    weights.dynamicContrast +
    weights.patternGrammar;
  const alignmentScore =
    wSum > 0
      ? +(
          (dimensions.ergonomicFeel * weights.ergonomicFeel +
            dimensions.motifConsistency * weights.motifConsistency +
            dimensions.visualReadability * weights.visualReadability +
            dimensions.dynamicContrast * weights.dynamicContrast +
            dimensions.patternGrammar * weights.patternGrammar) /
          wSum
        ).toFixed(1)
      : 50;

  const distribution: ChartDistribution = {
    keys: K,
    notes: map.notes.length,
    rows: rows.length,
    columnEntropy: +entropy.toFixed(4),
    chordHistogram: [
      +(single / totalRows).toFixed(4),
      +(jump / totalRows).toFixed(4),
      +(hand / totalRows).toFixed(4),
      +(quadPlus / totalRows).toFixed(4),
    ],
    lnRatio: +(lnCount / totalNotes).toFixed(4),
    meanLnMs: lnCount > 0 ? +(lnDurSum / lnCount).toFixed(1) : 0,
    rollRate: transCount > 0 ? +(rollCount / transCount).toFixed(4) : 0,
    altRate: transCount > 0 ? +(altCount / transCount).toFixed(4) : 0,
    jackRate: transCount > 0 ? +(jackCount / transCount).toFixed(4) : 0,
    peakToCalmRatio: +peakToCalmRatio.toFixed(3),
    npsMean: +npsMean.toFixed(2),
    npsP90: +npsP90.toFixed(2),
  };

  const refDist = rankedReferenceFor(K);
  const rankedSimilarity = compareDistributions(distribution, refDist).similarity;
  const kinematics = analyzeKinematics(map);

  return {
    keys: K,
    alignmentScore,
    band: bandForScore(alignmentScore),
    rankedSimilarity,
    kinematics,
    dimensions,
    distribution,
    diagnostics: {
      barsAnalyzed: barSigs.length,
      repeatingBarPairs,
      motifMatchedPairs,
      mirroredPairs,
      pseudoRollTraps,
      lnStaggerCount,
    },
  };
}

/** Return the built-in real osu!mania Ranked/Loved aggregate reference distribution for key count K (nearest available K). */
export function rankedReferenceFor(keys: number): ChartDistribution {
  const table = rankedReferenceData.byKeys as unknown as Record<string, { sampleCount: number; distribution: ChartDistribution }>;
  const exact = table[String(keys)];
  if (exact) return exact.distribution;
  const avail = Object.keys(table).map(Number).sort((a, b) => a - b);
  let nearest = avail[0] ?? 4;
  let bestDiff = Infinity;
  for (const k of avail) {
    const d = Math.abs(k - keys);
    if (d < bestDiff) { bestDiff = d; nearest = k; }
  }
  return { ...table[String(nearest)].distribution, keys };
}

/** Average multiple charts' distributions (e.g., a reference Ranked/Tourney mappool for key count K). */
export function aggregateDistributions(list: readonly ChartDistribution[]): ChartDistribution {
  if (!list.length) {
    return {
      keys: 0,
      notes: 0,
      rows: 0,
      columnEntropy: 0,
      chordHistogram: [1, 0, 0, 0],
      lnRatio: 0,
      meanLnMs: 0,
      rollRate: 0,
      altRate: 0,
      jackRate: 0,
      peakToCalmRatio: 1,
      npsMean: 0,
      npsP90: 0,
    };
  }
  const n = list.length;
  const avg = (fn: (d: ChartDistribution) => number) => list.reduce((s, d) => s + fn(d), 0) / n;
  return {
    keys: list[0].keys,
    notes: Math.round(avg((d) => d.notes)),
    rows: Math.round(avg((d) => d.rows)),
    columnEntropy: +avg((d) => d.columnEntropy).toFixed(4),
    chordHistogram: [
      +avg((d) => d.chordHistogram[0]).toFixed(4),
      +avg((d) => d.chordHistogram[1]).toFixed(4),
      +avg((d) => d.chordHistogram[2]).toFixed(4),
      +avg((d) => d.chordHistogram[3]).toFixed(4),
    ],
    lnRatio: +avg((d) => d.lnRatio).toFixed(4),
    meanLnMs: +avg((d) => d.meanLnMs).toFixed(1),
    rollRate: +avg((d) => d.rollRate).toFixed(4),
    altRate: +avg((d) => d.altRate).toFixed(4),
    jackRate: +avg((d) => d.jackRate).toFixed(4),
    peakToCalmRatio: +avg((d) => d.peakToCalmRatio).toFixed(3),
    npsMean: +avg((d) => d.npsMean).toFixed(2),
    npsP90: +avg((d) => d.npsP90).toFixed(2),
  };
}

function jensenShannon(p: readonly number[], q: readonly number[]): number {
  const eps = 1e-9;
  let jsd = 0;
  for (let i = 0; i < p.length; i++) {
    const pi = Math.max(eps, p[i]);
    const qi = Math.max(eps, q[i]);
    const m = 0.5 * (pi + qi);
    jsd += 0.5 * (pi * Math.log2(pi / m) + qi * Math.log2(qi / m));
  }
  return clamp(jsd, 0, 1);
}

/** Measure statistical alignment between a generated chart distribution and a reference Ranked/Tourney mappool distribution. */
export function compareDistributions(candidate: ChartDistribution, reference: ChartDistribution): DistributionComparison {
  const chordJsd = jensenShannon(candidate.chordHistogram, reference.chordHistogram);
  const deltas = {
    columnEntropy: +(candidate.columnEntropy - reference.columnEntropy).toFixed(4),
    lnRatio: +(candidate.lnRatio - reference.lnRatio).toFixed(4),
    rollRate: +(candidate.rollRate - reference.rollRate).toFixed(4),
    altRate: +(candidate.altRate - reference.altRate).toFixed(4),
    jackRate: +(candidate.jackRate - reference.jackRate).toFixed(4),
    peakToCalmRatio: +(candidate.peakToCalmRatio - reference.peakToCalmRatio).toFixed(3),
    chordSingle: +(candidate.chordHistogram[0] - reference.chordHistogram[0]).toFixed(4),
    chordJump: +(candidate.chordHistogram[1] - reference.chordHistogram[1]).toFixed(4),
    chordHand: +(candidate.chordHistogram[2] - reference.chordHistogram[2]).toFixed(4),
    chordQuadPlus: +(candidate.chordHistogram[3] - reference.chordHistogram[3]).toFixed(4),
  };
  const peakDiff = Math.abs(Math.log2(Math.max(0.5, candidate.peakToCalmRatio)) - Math.log2(Math.max(0.5, reference.peakToCalmRatio)));
  const featureL1 =
    Math.abs(deltas.columnEntropy) +
    Math.abs(deltas.lnRatio) +
    Math.abs(deltas.rollRate) +
    Math.abs(deltas.altRate) +
    Math.abs(deltas.jackRate) +
    0.4 * peakDiff;
  const similarity = +clamp(100 * Math.exp(-(1.8 * chordJsd + 0.55 * featureL1)), 0, 100).toFixed(1);
  return {
    similarity,
    chordJsd: +chordJsd.toFixed(4),
    featureL1: +featureL1.toFixed(4),
    deltas,
  };
}

/**
 * Calibrate the 5 Tournament/Ranked alignment weights from lightweight A/B pairwise preference data
 * (Bradley-Terry logistic ranking trained from deterministic random init, non-negative normalized weights).
 */
export function fitTourneyPreferenceWeights(
  pairs: readonly PairwisePreferenceItem[],
  opts: { seed?: number; epochs?: number; lr?: number; l2?: number } = {},
): { weights: AlignmentWeights; trainAccuracy: number; pairsUsed: number } {
  if (!pairs.length) {
    return { weights: { ...DEFAULT_ALIGNMENT_WEIGHTS }, trainAccuracy: 0, pairsUsed: 0 };
  }
  const rand = rng(opts.seed ?? 42);
  const w = Array.from({ length: 5 }, () => 0.1 + rand() * 0.2);
  const epochs = opts.epochs ?? 400;
  const lr = opts.lr ?? 0.4;
  const l2 = opts.l2 ?? 0.02;

  for (let ep = 0; ep < epochs; ep++) {
    const grad = new Array<number>(5).fill(0);
    for (const p of pairs) {
      const pos = p.winner === 'A' ? p.dimsA : p.dimsB;
      const neg = p.winner === 'A' ? p.dimsB : p.dimsA;
      let diff = 0;
      for (let j = 0; j < 5; j++) diff += w[j] * ((pos[j] - neg[j]) / 25);
      const prob = 1 / (1 + Math.exp(-clamp(diff, -20, 20)));
      const err = prob - 1;
      for (let j = 0; j < 5; j++) grad[j] += err * ((pos[j] - neg[j]) / 25);
    }
    const scale = lr / pairs.length;
    for (let j = 0; j < 5; j++) {
      w[j] = Math.max(0.02, w[j] - scale * (grad[j] + l2 * w[j]));
    }
  }

  let correct = 0;
  for (const p of pairs) {
    const pos = p.winner === 'A' ? p.dimsA : p.dimsB;
    const neg = p.winner === 'A' ? p.dimsB : p.dimsA;
    let diff = 0;
    for (let j = 0; j < 5; j++) diff += w[j] * (pos[j] - neg[j]);
    if (diff > 0) correct++;
  }
  const sum = w.reduce((s, v) => s + v, 0) || 1;
  return {
    weights: {
      ergonomicFeel: +(w[0] / sum).toFixed(4),
      motifConsistency: +(w[1] / sum).toFixed(4),
      visualReadability: +(w[2] / sum).toFixed(4),
      dynamicContrast: +(w[3] / sum).toFixed(4),
      patternGrammar: +(w[4] / sum).toFixed(4),
    },
    trainAccuracy: +(correct / pairs.length).toFixed(4),
    pairsUsed: pairs.length,
  };
}

/**
 * Deterministic Generate-and-Rerank selector for non-strict playable generators:
 * evaluates a bounded set of candidate charts and returns the highest-aligned chart
 * alongside its Tournament/Ranked alignment report. Never used by Strict Vibe Mapping v2.
 */
export function rerankForTourneyAlignment<T extends { map: Beatmap }>(
  candidates: readonly T[],
  weights: AlignmentWeights = DEFAULT_ALIGNMENT_WEIGHTS,
): { best: T; report: TourneyAlignmentReport; index: number; scores: number[] } {
  if (!candidates.length) throw new Error('rerankForTourneyAlignment requires at least one candidate');
  let bestIdx = 0;
  let bestRep = evaluateTourneyAlignment(candidates[0].map, weights);
  const combined = (r: TourneyAlignmentReport) => 0.85 * r.alignmentScore + 0.15 * r.kinematics.kinematicsScore;
  let bestScore = combined(bestRep);
  const scores: number[] = [bestRep.alignmentScore];
  for (let i = 1; i < candidates.length; i++) {
    const rep = evaluateTourneyAlignment(candidates[i].map, weights);
    scores.push(rep.alignmentScore);
    const sc = combined(rep);
    if (sc > bestScore) {
      bestIdx = i;
      bestRep = rep;
      bestScore = sc;
    }
  }
  return { best: candidates[bestIdx], report: bestRep, index: bestIdx, scores };
}

/**
 * Build a labeled 2-choice A/B preference item from two scoped note lists (e.g. Editor current segment vs preview),
 * directly compatible with `fitTourneyPreferenceWeights()` and `scripts/bench/tourney-align.ts --fit-prefs`.
 */
export function buildPairwisePreference(
  id: string,
  notesA: readonly Note[],
  notesB: readonly Note[],
  keys: number,
  timingPoints: readonly TimingPoint[],
  winner: 'A' | 'B',
  tags: readonly string[] = [],
): PairwisePreferenceItem {
  const mk = (ns: readonly Note[]) => {
    const m = createBeatmap({ keys, bpm: 120, offset: 0 });
    if (timingPoints.length) m.timingPoints = timingPoints.map((tp) => ({ ...tp }));
    m.notes = sortNotes(ns.map((n) => ({ ...n })));
    return evaluateTourneyAlignment(m).dimensions;
  };
  const a = mk(notesA);
  const b = mk(notesB);
  return {
    id,
    keys,
    dimsA: [a.ergonomicFeel, a.motifConsistency, a.visualReadability, a.dynamicContrast, a.patternGrammar],
    dimsB: [b.ergonomicFeel, b.motifConsistency, b.visualReadability, b.dynamicContrast, b.patternGrammar],
    winner,
    ...(tags.length ? { tags: [...tags] } : {}),
  };
}
