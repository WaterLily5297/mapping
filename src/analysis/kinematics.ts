/**
 * Objective Hand Kinematics & Cyclic Geometric Flow Analyzer (1K..18K).
 *
 * Implements four purely objective, pattern-name-agnostic hand-motion analyses:
 * 1. Dual absolute-ms + relative-IOI hand motion classification into chord (simultaneous/mash),
 *    slur (grace/roll), and split (clean independent tap/trill), with asymmetric left-vs-right
 *    interval strain for 2-note and 3-note hand groups.
 * 2. One-hand temporal clustering: decomposes >4-note one-hand runs into atomic 2-, 3-, or 4-note
 *    micro-components at relative gap breakpoints for exhaustive small-component scoring.
 * 3. Single-column quasi-linear clustering: detects hidden anchors (even with non-uniform /
 *    similar-spacing intervals interleaved with other lanes) via sliding-window CV + R^2 linearity.
 * 4. Cyclic-replicated 2K-lane / K-width sliding window geometric flow detection: counts
 *    linear (including wrap-around unidirectional staircases), parabolic (turning arcs),
 *    logarithmic (accelerando/ritardando), and parallel (including split-edge / hollow-middle)
 *    flows in O(N * K) time.
 *
 * Strictly read-only and 100% independent of Strict Vibe Mapping v2 (`src/vibe/*`).
 */
import { type Beatmap, type Note, getKeys, sortNotes } from '../core/beatmap';

export type MotionRegime = 'chord' | 'slur' | 'split';

export interface MotionClassification {
  regime: MotionRegime;
  dtMs: number;
  relativeRatio: number;
  /** Objective strain contribution for this transition (higher when faster or strongly asymmetric). */
  strain: number;
}

export interface TripletMotion {
  hand: number;
  t0: number;
  t2: number;
  dtLeft: number;
  dtRight: number;
  leftRegime: MotionRegime;
  rightRegime: MotionRegime;
  /** > 1 when the right interval is tighter (higher right-side strain); < 1 when left is tighter. */
  asymmetryRatio: number;
  leftStrain: number;
  rightStrain: number;
  label: 'double-chord' | 'double-slur' | 'slur-split' | 'split-slur' | 'clean-split' | 'chord-split' | 'split-chord';
}

export interface HandMicroComponent {
  hand: number;
  size: 2 | 3 | 4;
  t0: number;
  t1: number;
  columns: number[];
  gapsMs: number[];
  regimes: MotionRegime[];
  /** Asymmetric local strain across the component's internal gaps. */
  asymmetricStrain: number;
  kind: 'chord-group' | 'slur-roll' | 'split-trill' | 'mixed-asymmetric' | 'same-finger-jack';
}

export interface HiddenAnchor {
  column: number;
  hand: number;
  t0: number;
  t1: number;
  count: number;
  meanGapMs: number;
  /** Coefficient of variation of inter-note gaps in this column (<= 0.24 = quasi-linear). */
  cv: number;
  /** Linear regression R^2 of note timestamps vs index (>= 0.96 = quasi-linear). */
  r2: number;
  /** True when other lanes occur between the anchor hits (i.e. visually hidden inside a stream). */
  hidden: boolean;
  /** Severity score in [0, 1] combining speed, length, and linearity. */
  severity: number;
}

export interface GeometricFlowSegment {
  kind: 'linear' | 'parabolic' | 'logarithmic' | 'parallel';
  t0: number;
  t1: number;
  /** Raw lane centroids (in [0, K-1]) for each row in this flow segment, ready for canvas overlay rendering. */
  points: { time: number; column: number }[];
  cyclicWrap?: boolean;
  splitEdge?: boolean;
}

export interface GeometricFlowSummary {
  linearCount: number;
  parabolicCount: number;
  logarithmicCount: number;
  parallelCount: number;
  /** Flows discovered only via cyclic 2K replication (e.g. wrap-around staircases). */
  cyclicWrapLinearCount: number;
  /** Parallel/split-edge configurations (hollow middle, notes on outer edges) exposed by cyclic window shift. */
  splitEdgeParallelCount: number;
  /** Best cyclic window shift [0..K-1] maximizing geometric flow visibility. */
  bestWindowShift: number;
  /** Fraction of chart transitions participating in at least one clear objective geometric flow (0..1). */
  flowCoverage: number;
  /** Concrete detected geometric flow segments for read-only visualization & inspection. */
  segments: GeometricFlowSegment[];
}

export interface KinematicsSpot {
  timeMs: number;
  endMs: number;
  kind: 'asym-right' | 'asym-left' | 'hidden-anchor' | 'same-finger-jack';
  hand: number;
  columns: number[];
  /** Normalized severity in [0, 1]. */
  severity: number;
  detail: string;
}

export interface KinematicsReport {
  keys: number;
  hands: number;
  /** 0..100 objective hand-kinematics clarity & flow score. */
  kinematicsScore: number;
  /** 0..100 geometric flow clarity score (linear/parabolic/logarithmic/parallel). */
  flowScore: number;
  /** Regime shares across all one-hand transitions (sum to 1 when transitions > 0). */
  regimeShare: { chord: number; slur: number; split: number };
  /** Mean asymmetric local strain across 2- and 3-note hand groups (0..1+ scale). */
  asymmetricStrain: number;
  /** 0..1 normalized hidden quasi-linear anchor load across all columns. */
  hiddenAnchorLoad: number;
  microComponents: {
    total: number;
    bySize: { size2: number; size3: number; size4: number };
    byKind: Record<HandMicroComponent['kind'], number>;
    sample: HandMicroComponent[];
  };
  hiddenAnchors: HiddenAnchor[];
  geometricFlows: GeometricFlowSummary;
  triplets: {
    total: number;
    rightHeavierCount: number;
    leftHeavierCount: number;
    meanAsymmetry: number;
  };
  /** Clickable highest-impact kinematic spots (asymmetric squeeze, hidden anchors, tight same-finger jacks). */
  strainSpots: KinematicsSpot[];
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function ergoHandOf(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const pSplit = Math.floor(K / 2);
  if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
  return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
}

/**
 * Classify a single one-hand interval `dtMs` using BOTH absolute timing (ms) and
 * relative spacing `dtMs / localIoiMs` into:
 *   - 'chord' (simultaneous / mash)
 *   - 'slur'  (grace / fast roll / oblique hit)
 *   - 'split' (clean independent tap / trill)
 */
export function classifyHandInterval(
  dtMs: number,
  localIoiMs: number,
  sameFinger: boolean,
): MotionClassification {
  const safeIoi = Math.max(40, localIoiMs);
  const rel = dtMs / safeIoi;

  // Absolute boundaries (ms) combined with relative spacing thresholds:
  //   - <= 28 ms (or rel <= 0.16 & dt <= 42 ms) -> chord (mash/simultaneous)
  //   - <= 88 ms (or rel <= 0.42 & dt <= 115 ms) -> slur (oblique roll/grace)
  //   - otherwise -> split (clean independent tap/trill)
  let regime: MotionRegime;
  if (dtMs <= 28 || (dtMs <= 42 && rel <= 0.16)) {
    regime = 'chord';
  } else if (dtMs <= 88 || (dtMs <= 115 && rel <= 0.42)) {
    regime = 'slur';
  } else {
    regime = 'split';
  }

  // Objective physical strain rises smoothly as absolute dt shrinks and relative compression sharpens
  const absLoad = 120 / Math.max(20, dtMs + 25);
  const relBoost = rel < 0.75 ? 1 + (0.75 - rel) * 1.15 : 1;
  const fingerMult = sameFinger ? 1.85 : regime === 'chord' ? 0.85 : regime === 'slur' ? 1.15 : 0.75;
  const strain = +(absLoad * relBoost * fingerMult).toFixed(4);
  return { regime, dtMs, relativeRatio: +rel.toFixed(4), strain };
}

/**
 * Evaluate a 3-note hand sequence (t0, t1, t2) with explicit left-vs-right asymmetric strain:
 * when `dtRight < dtLeft`, the right transition strictly carries higher strain scaled by the
 * relative interval ratio `dtLeft / dtRight` (and symmetrically when `dtLeft < dtRight`).
 */
export function classifyHandTriplet(
  hand: number,
  t0: number,
  t1: number,
  t2: number,
  c0: number,
  c1: number,
  c2: number,
  localIoiMs: number,
): TripletMotion {
  const dtLeft = Math.max(0, t1 - t0);
  const dtRight = Math.max(0, t2 - t1);
  const leftCls = classifyHandInterval(dtLeft, localIoiMs, c0 === c1);
  const rightCls = classifyHandInterval(dtRight, localIoiMs, c1 === c2);

  // Relative interval asymmetry: tighter side carries strictly amplified physical intensity
  const denomR = Math.max(15, dtRight);
  const denomL = Math.max(15, dtLeft);
  const asymmetryRatio = +(denomL / denomR).toFixed(4);
  const rightBoost = dtRight < dtLeft ? 1 + Math.min(2.5, Math.log2(Math.max(1, denomL / denomR)) * 0.65) : 1;
  const leftBoost = dtLeft < dtRight ? 1 + Math.min(2.5, Math.log2(Math.max(1, denomR / denomL)) * 0.65) : 1;

  const leftStrain = +(leftCls.strain * leftBoost).toFixed(4);
  const rightStrain = +(rightCls.strain * rightBoost).toFixed(4);

  const l = leftCls.regime, r = rightCls.regime;
  let label: TripletMotion['label'];
  if (l === 'chord' && r === 'chord') label = 'double-chord';
  else if (l === 'slur' && r === 'slur') label = 'double-slur';
  else if (l === 'slur' && r === 'split') label = 'slur-split';
  else if (l === 'split' && r === 'slur') label = 'split-slur';
  else if (l === 'chord' && r !== 'chord') label = 'chord-split';
  else if (l !== 'chord' && r === 'chord') label = 'split-chord';
  else label = 'clean-split';

  return {
    hand,
    t0,
    t2,
    dtLeft,
    dtRight,
    leftRegime: l,
    rightRegime: r,
    asymmetryRatio,
    leftStrain,
    rightStrain,
    label,
  };
}

/**
 * Recursively split a >4-note one-hand run at its largest internal relative gap into
 * atomic 2-, 3-, or 4-note micro-components.
 */
function splitRunIntoAtomic(run: Note[]): Note[][] {
  const n = run.length;
  if (n <= 4) return n >= 2 ? [run] : [];
  // Choose split point `cut` in [2..n-2] maximizing the relative gap at the boundary
  // while keeping both sides >= 2 notes (so every piece ends up size 2, 3, or 4)
  let bestCut = Math.floor(n / 2);
  let bestScore = -Infinity;
  for (let cut = 2; cut <= n - 2; cut++) {
    const gap = run[cut].time - run[cut - 1].time;
    const prevGap = Math.max(15, run[cut - 1].time - run[cut - 2].time);
    const nextGap = Math.max(15, run[cut + 1].time - run[cut].time);
    const localAvg = 0.5 * (prevGap + nextGap);
    // Prefer splitting at clear relative pauses; tie-break gently toward balanced 2/3/4 chunks
    const balanceBonus = 1 - Math.abs(cut - n / 2) / n * 0.15;
    const score = (gap / localAvg) * balanceBonus;
    if (score > bestScore) {
      bestScore = score;
      bestCut = cut;
    }
  }
  return [...splitRunIntoAtomic(run.slice(0, bestCut)), ...splitRunIntoAtomic(run.slice(bestCut))];
}

function classifyMicroComponent(hand: number, chunk: Note[], localIoi: number): HandMicroComponent {
  const cols = chunk.map((n) => n.column);
  const gapsMs: number[] = [];
  const regimes: MotionRegime[] = [];
  let maxStrain = 0;
  let minStrain = Infinity;
  let hasJack = false;

  for (let i = 1; i < chunk.length; i++) {
    const dt = Math.max(0, chunk[i].time - chunk[i - 1].time);
    const sameFinger = cols[i] === cols[i - 1];
    if (sameFinger && dt < 165) hasJack = true;
    const cls = classifyHandInterval(dt, localIoi, sameFinger);
    gapsMs.push(dt);
    regimes.push(cls.regime);
    if (cls.strain > maxStrain) maxStrain = cls.strain;
    if (cls.strain < minStrain) minStrain = cls.strain;
  }

  // Asymmetric strain measures both peak strain and internal gap imbalance across the 2/3/4-note group
  let asym = maxStrain;
  if (gapsMs.length >= 2) {
    const gMin = Math.max(15, Math.min(...gapsMs));
    const gMax = Math.max(15, Math.max(...gapsMs));
    const ratio = gMax / gMin;
    asym = maxStrain * (1 + Math.min(1.5, Math.log2(ratio) * 0.35));
  }

  let kind: HandMicroComponent['kind'];
  if (hasJack) kind = 'same-finger-jack';
  else if (regimes.every((r) => r === 'chord')) kind = 'chord-group';
  else if (regimes.every((r) => r === 'slur')) kind = 'slur-roll';
  else if (regimes.every((r) => r === 'split')) kind = 'split-trill';
  else kind = 'mixed-asymmetric';

  return {
    hand,
    size: chunk.length as 2 | 3 | 4,
    t0: chunk[0].time,
    t1: chunk[chunk.length - 1].time,
    columns: cols,
    gapsMs,
    regimes,
    asymmetricStrain: +asym.toFixed(4),
    kind,
  };
}

/**
 * Single-column quasi-linear clustering to detect hidden anchors:
 * finds runs of >= 4 notes in the same column whose timestamps fit a quasi-linear
 * progression (CV <= 0.24 and linear R^2 >= 0.96), even when spacing is only
 * approximately uniform and other columns are interleaved between anchor hits.
 */
export function detectHiddenAnchors(notes: readonly Note[], keys: number): HiddenAnchor[] {
  const sorted = sortNotes([...notes]);
  const perCol: Note[][] = Array.from({ length: keys }, () => []);
  for (const n of sorted) {
    if (n.column >= 0 && n.column < keys) perCol[n.column].push(n);
  }
  const allTimes = sorted.map((n) => n.time);

  const anchors: HiddenAnchor[] = [];
  for (let c = 0; c < keys; c++) {
    const colNotes = perCol[c];
    if (colNotes.length < 4) continue;
    const h = ergoHandOf(c, keys);

    let i = 0;
    while (i + 3 < colNotes.length) {
      // Grow maximal quasi-linear run starting at i
      const gaps: number[] = [];
      let end = i;
      for (let j = i + 1; j < colNotes.length; j++) {
        const dt = colNotes[j].time - colNotes[j - 1].time;
        if (dt < 55 || dt > 520) break;
        if (gaps.length >= 2) {
          const curMean = gaps.reduce((s, x) => s + x, 0) / gaps.length;
          // Allow similar spacing (~+-35% local tolerance) to capture quasi-linear anchors
          if (Math.abs(dt - curMean) / curMean > 0.36) break;
        }
        gaps.push(dt);
        end = j;
      }

      const len = end - i + 1;
      if (len >= 4) {
        const meanGap = gaps.reduce((s, x) => s + x, 0) / gaps.length;
        const variance = gaps.reduce((s, x) => s + (x - meanGap) ** 2, 0) / gaps.length;
        const cv = Math.sqrt(variance) / Math.max(1, meanGap);

        // Compute linear regression R^2 of t_k vs k
        const meanK = (len - 1) / 2;
        let meanT = 0;
        for (let k = 0; k < len; k++) meanT += colNotes[i + k].time;
        meanT /= len;
        let sxx = 0, sxy = 0, syy = 0;
        for (let k = 0; k < len; k++) {
          const dk = k - meanK;
          const dt = colNotes[i + k].time - meanT;
          sxx += dk * dk;
          sxy += dk * dt;
          syy += dt * dt;
        }
        const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;

        if (cv <= 0.24 && r2 >= 0.96) {
          const t0 = colNotes[i].time;
          const t1 = colNotes[end].time;
          // Check if other columns fire inside [t0, t1] (making this anchor visually "hidden")
          let totalInSpan = 0;
          // Binary search first time >= t0
          let lo = 0, hi = allTimes.length;
          while (lo < hi) { const mid = (lo + hi) >> 1; if (allTimes[mid] < t0) lo = mid + 1; else hi = mid; }
          for (let p = lo; p < allTimes.length && allTimes[p] <= t1; p++) totalInSpan++;
          const hidden = totalInSpan > len + 1;

          const speedFactor = clamp((320 - meanGap) / 220, 0.15, 1);
          const lengthFactor = clamp((len - 3) / 6, 0.25, 1);
          const linearityFactor = clamp(1 - cv / 0.28, 0.2, 1);
          const severity = +clamp(speedFactor * lengthFactor * linearityFactor, 0, 1).toFixed(3);

          anchors.push({
            column: c,
            hand: h,
            t0,
            t1,
            count: len,
            meanGapMs: +meanGap.toFixed(1),
            cv: +cv.toFixed(4),
            r2: +r2.toFixed(5),
            hidden,
            severity,
          });
          i = end + 1;
          continue;
        }
      }
      i++;
    }
  }
  return anchors.sort((a, b) => b.severity - a.severity || a.t0 - b.t0);
}

/**
 * Cyclic-replicated 2K-lane / K-width sliding window geometric flow detector:
 * Replicates columns cyclically `[0..K-1 | 0..K-1]` and evaluates all `K` window shifts
 * `x_shift(c) = (c - shift + K) % K` in O(N * K) time to detect:
 *  - Linear flows (monotonic constant-step staircases, including wrap-around staircases),
 *  - Parabolic flows (smooth turning arcs, e.g. 0->1->2->3->2->1->0),
 *  - Logarithmic flows (geometric accelerando / ritardando interval progressions),
 *  - Parallel flows (constant-offset multi-lane progressions, including split-edge / hollow-middle).
 */
export function analyzeCyclicGeometricFlow(notes: readonly Note[], keys: number): GeometricFlowSummary {
  if (keys < 2 || notes.length < 4) {
    return {
      linearCount: 0,
      parabolicCount: 0,
      logarithmicCount: 0,
      parallelCount: 0,
      cyclicWrapLinearCount: 0,
      splitEdgeParallelCount: 0,
      bestWindowShift: 0,
      flowCoverage: 0,
      segments: [],
    };
  }
  const sorted = sortNotes([...notes]);
  const rows: { t: number; cols: number[] }[] = [];
  for (const n of sorted) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - n.time) <= 3) {
      if (!prev.cols.includes(n.column)) prev.cols.push(n.column);
    } else {
      rows.push({ t: n.time, cols: [n.column] });
    }
  }
  for (const r of rows) r.cols.sort((a, b) => a - b);
  const rawCentre = rows.map((r) => r.cols.reduce((s, c) => s + c, 0) / r.cols.length);
  const segPoints = (lo: number, hi: number) => {
    const pts: { time: number; column: number }[] = [];
    for (let k = lo; k <= hi; k++) pts.push({ time: rows[k].t, column: +rawCentre[k].toFixed(2) });
    return pts;
  };
  const segments: GeometricFlowSegment[] = [];
  const pushSegment = (seg: GeometricFlowSegment) => {
    if (segments.length < 160) segments.push(seg);
  };

  // Track covered rows and covered transitions (edge k = transition k -> k+1) across cyclic shifts
  const linearRows = new Set<number>();
  const linearEdges = new Set<number>();
  const linearBaseEdges = new Set<number>();
  const parabolicRows = new Set<number>();
  const logRows = new Set<number>();
  const parallelRows = new Set<number>();

  let linearCount = 0;
  let cyclicWrapLinearCount = 0;
  let parabolicCount = 0;
  let logarithmicCount = 0;
  let parallelCount = 0;
  let splitEdgeParallelCount = 0;
  let bestWindowShift = 0;
  let bestShiftFlowScore = -1;

  // Evaluate each cyclic window shift s in [0..K-1] over the replicated 2K-lane space
  for (let shift = 0; shift < keys; shift++) {
    let shiftScore = 0;

    // Map row columns into the K-width cyclic window [0..K-1] starting at `shift`
    const mapCol = (c: number) => (c - shift + keys) % keys;
    const mappedCentre = rows.map((r) => {
      let sum = 0;
      for (const c of r.cols) sum += mapCol(c);
      return sum / r.cols.length;
    });

    // 1. Linear flow (4+ consecutive rows monotonic constant-velocity line in (t, x))
    let i = 0;
    while (i + 3 < rows.length) {
      const dx0 = mappedCentre[i + 1] - mappedCentre[i];
      const dt0 = rows[i + 1].t - rows[i].t;
      if (Math.abs(dx0) >= 0.45 && Math.abs(dx0) <= 2.2 && dt0 >= 25 && dt0 <= 380) {
        const dir = Math.sign(dx0);
        let j = i + 1;
        while (j + 1 < rows.length) {
          const dx = mappedCentre[j + 1] - mappedCentre[j];
          const dt = rows[j + 1].t - rows[j].t;
          if (Math.sign(dx) !== dir || Math.abs(dx - dx0) > 0.55 || dt < 25 || dt > 380) break;
          if (Math.abs(dt - dt0) / Math.max(25, dt0) > 0.35) break;
          j++;
        }
        const len = j - i + 1;
        if (len >= 4) {
          shiftScore += len;
          let newEdge = false;
          let hasWrappedEdge = false;
          for (let k = i; k <= j; k++) linearRows.add(k);
          for (let k = i; k < j; k++) {
            if (shift === 0) linearBaseEdges.add(k);
            if (!linearEdges.has(k)) newEdge = true;
            if (shift > 0 && !linearBaseEdges.has(k)) hasWrappedEdge = true;
            linearEdges.add(k);
          }
          if (newEdge) {
            linearCount++;
            if (hasWrappedEdge) cyclicWrapLinearCount++;
            pushSegment({
              kind: 'linear',
              t0: rows[i].t,
              t1: rows[j].t,
              points: segPoints(i, j),
              cyclicWrap: hasWrappedEdge || undefined,
            });
          }
          i = j;
          continue;
        }
      }
      i++;
    }

    // 2. Parabolic flow (5+ rows forming a smooth single-turning-point quadratic arc: x(t) ~ a*u^2 + b*u + c)
    i = 0;
    while (i + 4 < rows.length) {
      const d1 = mappedCentre[i + 1] - mappedCentre[i];
      const d2 = mappedCentre[i + 2] - mappedCentre[i + 1];
      const d3 = mappedCentre[i + 3] - mappedCentre[i + 2];
      const d4 = mappedCentre[i + 4] - mappedCentre[i + 3];
      const dtOk =
        rows[i + 1].t - rows[i].t <= 360 &&
        rows[i + 2].t - rows[i + 1].t <= 360 &&
        rows[i + 3].t - rows[i + 2].t <= 360 &&
        rows[i + 4].t - rows[i + 3].t <= 360;
      // Smooth turning arc: two steps in one direction followed by two steps returning in the opposite direction
      if (
        dtOk &&
        Math.abs(d1) >= 0.45 && Math.abs(d2) >= 0.45 && Math.abs(d3) >= 0.45 && Math.abs(d4) >= 0.45 &&
        Math.sign(d1) === Math.sign(d2) &&
        Math.sign(d3) === Math.sign(d4) &&
        Math.sign(d1) === -Math.sign(d3)
      ) {
        shiftScore += 4;
        let newlyFound = false;
        for (let k = i; k <= i + 4; k++) {
          if (!parabolicRows.has(k)) newlyFound = true;
          parabolicRows.add(k);
        }
        if (newlyFound) {
          parabolicCount++;
          pushSegment({
            kind: 'parabolic',
            t0: rows[i].t,
            t1: rows[i + 4].t,
            points: segPoints(i, i + 4),
          });
        }
        i += 4;
        continue;
      }
      i++;
    }

    // 3. Parallel flow (3+ consecutive multi-note rows preserving constant lane offset, OR cyclic split-edge pairs)
    i = 0;
    while (i + 2 < rows.length) {
      const r0 = rows[i], r1 = rows[i + 1], r2 = rows[i + 2];
      if (
        r0.cols.length >= 2 && r1.cols.length >= 2 && r2.cols.length >= 2 &&
        r1.t - r0.t <= 420 && r2.t - r1.t <= 420
      ) {
        const m0 = r0.cols.map(mapCol).sort((a, b) => a - b);
        const m1 = r1.cols.map(mapCol).sort((a, b) => a - b);
        const m2 = r2.cols.map(mapCol).sort((a, b) => a - b);
        const span0 = m0[m0.length - 1] - m0[0];
        const span1 = m1[m1.length - 1] - m1[0];
        const span2 = m2[m2.length - 1] - m2[0];
        // Parallel progression: identical chord interval width across consecutive rows
        if (span0 >= 1 && span0 === span1 && span1 === span2) {
          shiftScore += 3;
          let newlyFound = false;
          for (let k = i; k <= i + 2; k++) {
            if (!parallelRows.has(k)) newlyFound = true;
            parallelRows.add(k);
          }
          // Detect split-edge / hollow-middle layout: raw columns sit on opposite outer edges (span = K-1),
          // while under a cyclic shift they collapse to adjacent/compact parallel lanes (span <= 2)!
          const rawSpan0 = r0.cols[r0.cols.length - 1] - r0.cols[0];
          const isSplitEdge = shift > 0 && keys >= 4 && rawSpan0 === keys - 1 && span0 <= 2;
          if (newlyFound) {
            parallelCount++;
            pushSegment({
              kind: 'parallel',
              t0: rows[i].t,
              t1: rows[i + 2].t,
              points: segPoints(i, i + 2),
              splitEdge: isSplitEdge || undefined,
            });
          }
          if (isSplitEdge) {
            splitEdgeParallelCount++;
            const existing = segments.find((s) => s.kind === 'parallel' && s.t0 === rows[i].t && s.t1 === rows[i + 2].t);
            if (existing) existing.splitEdge = true;
            else if (!newlyFound) {
              pushSegment({
                kind: 'parallel',
                t0: rows[i].t,
                t1: rows[i + 2].t,
                points: segPoints(i, i + 2),
                splitEdge: true,
              });
            }
          }
          i += 2;
          continue;
        }
      }
      i++;
    }

    // Also count single-note split-edge hollow-middle alternation (e.g. 0 <-> K-1) exposed by cyclic shift
    if (shift > 0 && keys >= 4) {
      let run = 0;
      for (let r = 1; r < rows.length; r++) {
        if (rows[r].cols.length === 1 && rows[r - 1].cols.length === 1 && rows[r].t - rows[r - 1].t <= 360) {
          const rawDiff = Math.abs(rows[r].cols[0] - rows[r - 1].cols[0]);
          const cycDiff = Math.abs(mapCol(rows[r].cols[0]) - mapCol(rows[r - 1].cols[0]));
          if (rawDiff === keys - 1 && cycDiff === 1) {
            run++;
            if (run === 3) {
              splitEdgeParallelCount++;
              parallelCount++;
              shiftScore += 3;
              for (let k = r - 3; k <= r; k++) parallelRows.add(k);
              pushSegment({
                kind: 'parallel',
                t0: rows[r - 3].t,
                t1: rows[r].t,
                points: segPoints(r - 3, r),
                splitEdge: true,
              });
            } else if (run > 3) {
              parallelRows.add(r);
            }
          } else {
            run = 0;
          }
        } else {
          run = 0;
        }
      }
    }

    if (shiftScore > bestShiftFlowScore) {
      bestShiftFlowScore = shiftScore;
      bestWindowShift = shift;
    }
  }

  // 4. Logarithmic / accelerando-ritardando flow (shift-invariant on inter-row timing ratios)
  let i = 0;
  while (i + 3 < rows.length) {
    const dt0 = rows[i + 1].t - rows[i].t;
    const dt1 = rows[i + 2].t - rows[i + 1].t;
    const dt2 = rows[i + 3].t - rows[i + 2].t;
    if (dt0 >= 30 && dt1 >= 30 && dt2 >= 30 && dt0 <= 500 && dt1 <= 500 && dt2 <= 500) {
      const r1 = dt1 / dt0;
      const r2 = dt2 / dt1;
      // Consistent geometric acceleration (0.55..0.86) or deceleration (1.16..1.80)
      const accel = r1 >= 0.55 && r1 <= 0.86 && r2 >= 0.55 && r2 <= 0.86 && Math.abs(r1 - r2) <= 0.14;
      const ritard = r1 >= 1.16 && r1 <= 1.8 && r2 >= 1.16 && r2 <= 1.8 && Math.abs(r1 - r2) <= 0.2;
      if (accel || ritard) {
        logarithmicCount++;
        for (let k = i; k <= i + 3; k++) logRows.add(k);
        pushSegment({
          kind: 'logarithmic',
          t0: rows[i].t,
          t1: rows[i + 3].t,
          points: segPoints(i, i + 3),
        });
        i += 3;
        continue;
      }
    }
    i++;
  }

  const covered = new Set<number>([...linearRows, ...parabolicRows, ...logRows, ...parallelRows]);
  const flowCoverage = rows.length > 1 ? +(covered.size / rows.length).toFixed(4) : 0;
  segments.sort((a, b) => a.t0 - b.t0);

  return {
    linearCount,
    parabolicCount,
    logarithmicCount,
    parallelCount,
    cyclicWrapLinearCount,
    splitEdgeParallelCount,
    bestWindowShift,
    flowCoverage,
    segments,
  };
}

/**
 * Run the complete objective hand-kinematics and cyclic geometric flow analysis on any 1K..18K chart.
 */
export function analyzeKinematics(map: Beatmap): KinematicsReport {
  const K = getKeys(map);
  const nHands = K > 10 ? 4 : K === 1 ? 1 : 2;
  const sorted = sortNotes([...map.notes]);

  // Estimate global & local row IOI for relative spacing classification
  const rowTimes: number[] = [];
  for (const n of sorted) {
    if (!rowTimes.length || n.time - rowTimes[rowTimes.length - 1] > 3) rowTimes.push(n.time);
  }
  const iois: number[] = [];
  for (let i = 1; i < rowTimes.length; i++) {
    const dt = rowTimes[i] - rowTimes[i - 1];
    if (dt >= 30 && dt <= 600) iois.push(dt);
  }
  iois.sort((a, b) => a - b);
  const medianIoi = iois.length ? iois[Math.floor(iois.length / 2)] : 150;

  // Partition notes by anatomical hand
  const handNotes: Note[][] = Array.from({ length: nHands }, () => []);
  for (const n of sorted) {
    const h = ergoHandOf(n.column, K);
    handNotes[h].push(n);
  }

  let chordCnt = 0, slurCnt = 0, splitCnt = 0;
  let asymStrainSum = 0, asymStrainN = 0;
  let tripletTotal = 0, rightHeavier = 0, leftHeavier = 0, asymRatioSum = 0;
  const components: HandMicroComponent[] = [];
  const rawSpots: KinematicsSpot[] = [];

  for (let h = 0; h < nHands; h++) {
    const ns = handNotes[h];
    if (ns.length < 2) continue;

    // 1. Pair & triplet classification using local relative IOI
    for (let i = 1; i < ns.length; i++) {
      const dt = Math.max(0, ns[i].time - ns[i - 1].time);
      if (dt > 600) continue;
      const prevDt = i >= 2 ? ns[i - 1].time - ns[i - 2].time : medianIoi;
      const nextDt = i + 1 < ns.length ? ns[i + 1].time - ns[i].time : medianIoi;
      const localRef = clamp(0.5 * (clamp(prevDt, 40, 500) + clamp(nextDt, 40, 500)), 50, 450);
      const cls = classifyHandInterval(dt, localRef, ns[i].column === ns[i - 1].column);
      if (cls.regime === 'chord') chordCnt++;
      else if (cls.regime === 'slur') slurCnt++;
      else splitCnt++;
    }

    // Collapse exact simultaneous chord hits (<= 6 ms) on the same hand into single hand-drop events for triplet asymmetry
    const handDrops: { time: number; col: number }[] = [];
    for (const n of ns) {
      const prev = handDrops[handDrops.length - 1];
      if (!prev || n.time - prev.time > 6) handDrops.push({ time: n.time, col: n.column });
    }
    const tripletMaxGap = Math.min(340, Math.max(200, medianIoi * 2.4));
    for (let i = 2; i < handDrops.length; i++) {
      const dtL = handDrops[i - 1].time - handDrops[i - 2].time;
      const dtR = handDrops[i].time - handDrops[i - 1].time;
      // Skip hand-rest phrase boundaries (e.g. while the other hand sweeps a long roll)
      if (dtL > tripletMaxGap || dtR > tripletMaxGap) continue;
      const tri = classifyHandTriplet(
        h,
        handDrops[i - 2].time,
        handDrops[i - 1].time,
        handDrops[i].time,
        handDrops[i - 2].col,
        handDrops[i - 1].col,
        handDrops[i].col,
        medianIoi,
      );
      tripletTotal++;
      if (tri.dtRight < tri.dtLeft - 4) rightHeavier++;
      else if (tri.dtLeft < tri.dtRight - 4) leftHeavier++;
      const peakAsym = Math.max(tri.asymmetryRatio, 1 / Math.max(1e-4, tri.asymmetryRatio));
      const peakStrain = Math.max(tri.leftStrain, tri.rightStrain);
      asymRatioSum += peakAsym;
      asymStrainSum += peakStrain;
      asymStrainN++;
      if (peakAsym >= 1.5 && peakStrain >= 1.15) {
        const rightTighter = tri.dtRight < tri.dtLeft;
        const sev = +clamp((peakStrain - 0.9) / 3.5 + (peakAsym - 1.4) * 0.14, 0.15, 1).toFixed(3);
        const cols = [handDrops[i - 2].col, handDrops[i - 1].col, handDrops[i].col];
        rawSpots.push({
          timeMs: tri.t0,
          endMs: tri.t2,
          kind: rightTighter ? 'asym-right' : 'asym-left',
          hand: h,
          columns: cols,
          severity: sev,
          detail: `${rightTighter ? 'right squeeze' : 'left squeeze'} ${Math.round(dtL)}→${Math.round(dtR)}ms (${peakAsym.toFixed(1)}× · ${tri.label})`,
        });
      }
    }

    // 2. One-hand temporal clustering: segment by long pauses (> max(360ms, 2.2 * medianIoi)),
    // then decompose >4-note segments into atomic 2-, 3-, or 4-note micro-components
    const pauseThreshold = Math.max(320, medianIoi * 2.2);
    let segStart = 0;
    for (let i = 1; i <= ns.length; i++) {
      const atEnd = i === ns.length;
      const isPause = !atEnd && ns[i].time - ns[i - 1].time > pauseThreshold;
      if (atEnd || isPause) {
        const seg = ns.slice(segStart, i);
        if (seg.length >= 2) {
          for (const atomic of splitRunIntoAtomic(seg)) {
            components.push(classifyMicroComponent(h, atomic, medianIoi));
          }
        }
        segStart = i;
      }
    }
  }

  const totalTrans = chordCnt + slurCnt + splitCnt;
  const regimeShare = totalTrans > 0
    ? {
        chord: +(chordCnt / totalTrans).toFixed(4),
        slur: +(slurCnt / totalTrans).toFixed(4),
        split: +(splitCnt / totalTrans).toFixed(4),
      }
    : { chord: 0, slur: 0, split: 0 };

  const bySize = { size2: 0, size3: 0, size4: 0 };
  const byKind: Record<HandMicroComponent['kind'], number> = {
    'chord-group': 0,
    'slur-roll': 0,
    'split-trill': 0,
    'mixed-asymmetric': 0,
    'same-finger-jack': 0,
  };
  for (const comp of components) {
    if (comp.size === 2) bySize.size2++;
    else if (comp.size === 3) bySize.size3++;
    else bySize.size4++;
    byKind[comp.kind]++;
  }

  // 3. Single-column quasi-linear hidden anchor detection
  const hiddenAnchors = detectHiddenAnchors(sorted, K);
  const anchorNotesTotal = hiddenAnchors.reduce((s, a) => s + a.count * a.severity, 0);
  const hiddenAnchorLoad = sorted.length > 0 ? +clamp(anchorNotesTotal / Math.max(12, sorted.length * 0.35), 0, 1).toFixed(4) : 0;

  for (const a of hiddenAnchors) {
    if (a.hidden || a.severity >= 0.45) {
      rawSpots.push({
        timeMs: a.t0,
        endMs: a.t1,
        kind: 'hidden-anchor',
        hand: a.hand,
        columns: [a.column],
        severity: +clamp(a.severity, 0.2, 1).toFixed(3),
        detail: `${a.hidden ? 'hidden' : 'quasi-linear'} anchor col ${a.column + 1} (${a.count} hits · ~${Math.round(a.meanGapMs)}ms · R²=${a.r2.toFixed(2)})`,
      });
    }
  }
  for (const comp of components) {
    if (comp.kind === 'same-finger-jack' && comp.asymmetricStrain >= 1.5) {
      rawSpots.push({
        timeMs: comp.t0,
        endMs: comp.t1,
        kind: 'same-finger-jack',
        hand: comp.hand,
        columns: comp.columns,
        severity: +clamp(comp.asymmetricStrain / 3.8, 0.2, 1).toFixed(3),
        detail: `same-finger jack col ${comp.columns[0] + 1} (${comp.size} notes · min ${Math.round(Math.min(...comp.gapsMs))}ms)`,
      });
    }
  }
  // Deduplicate overlapping spots of the same kind within 350 ms, keeping the highest-severity instance
  rawSpots.sort((a, b) => b.severity - a.severity || a.timeMs - b.timeMs);
  const strainSpots: KinematicsSpot[] = [];
  for (const s of rawSpots) {
    if (strainSpots.length >= 16) break;
    const dup = strainSpots.some((k) => k.kind === s.kind && k.hand === s.hand && Math.abs(k.timeMs - s.timeMs) < 350);
    if (!dup) strainSpots.push(s);
  }
  strainSpots.sort((a, b) => a.timeMs - b.timeMs);

  // 4. Cyclic-replicated 2K-lane / K-width geometric flow analysis
  const geometricFlows = analyzeCyclicGeometricFlow(sorted, K);

  // Objective kinematics & geometric flow scores (0..100)
  const meanAsymStrain = asymStrainN > 0 ? +(asymStrainSum / asymStrainN).toFixed(4) : 0;
  const flowScore = +clamp(
    35 + geometricFlows.flowCoverage * 60 + Math.min(15, (geometricFlows.cyclicWrapLinearCount + geometricFlows.splitEdgeParallelCount) * 3),
    0,
    100,
  ).toFixed(1);
  const strainComfort = clamp(100 * Math.exp(-0.22 * Math.max(0, meanAsymStrain - 0.65)), 0, 100);
  const anchorComfort = clamp(100 * (1 - 0.85 * hiddenAnchorLoad), 0, 100);
  const jackFrac = components.length ? byKind['same-finger-jack'] / components.length : 0;
  const jackComfort = clamp(100 * (1 - 1.3 * jackFrac), 0, 100);
  const kinematicsScore = +clamp(
    0.35 * flowScore + 0.25 * strainComfort + 0.20 * anchorComfort + 0.20 * jackComfort,
    0,
    100,
  ).toFixed(1);

  return {
    keys: K,
    hands: nHands,
    kinematicsScore,
    flowScore,
    regimeShare,
    asymmetricStrain: meanAsymStrain,
    hiddenAnchorLoad,
    microComponents: {
      total: components.length,
      bySize,
      byKind,
      sample: components.slice(0, 12),
    },
    hiddenAnchors: hiddenAnchors.slice(0, 16),
    geometricFlows,
    triplets: {
      total: tripletTotal,
      rightHeavierCount: rightHeavier,
      leftHeavierCount: leftHeavier,
      meanAsymmetry: tripletTotal > 0 ? +(asymRatioSum / tripletTotal).toFixed(3) : 1,
    },
    strainSpots,
  };
}
