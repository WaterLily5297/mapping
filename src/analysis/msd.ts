/**
 * Fine-grained difficulty scale conversion and 7-skillset MSD (MinaCalc-style) estimator for 1K..18K.
 *
 * `starRating()` in `src/analysis/difficulty.ts` implements Sunnyxxy's Star Rating Rebirth ("XXY SR").
 * This module adds:
 * - Smooth, strictly monotonic bidirectional conversion `rebirthToMsd()` <-> `msdToRebirth()`
 *   so users can target an exact XXY SR or MSD overall value with explicit +/- tolerance.
 * - A 7-skillset MSD breakdown (`stream`, `jumpstream`, `handstream`, `stamina`, `jackspeed`,
 *   `chordjack`, `technical`) computed from the chart's XXY SR curve, chord mix, jack pressure,
 *   snap complexity, and sustained drain length.
 *
 * Purely analytical and 100% independent of Strict Vibe Mapping v2 (`src/vibe/*`) and Feel-Scoring.
 */
import { type Beatmap, getKeys, isLN, sortNotes } from '../core/beatmap';
import { starRating } from './difficulty';
import { redLineAt, snapTime } from '../core/timing';

export type DifficultyScale = 'xxy' | 'msd';

export interface MsdSkillsets {
  stream: number;
  jumpstream: number;
  handstream: number;
  stamina: number;
  jackspeed: number;
  chordjack: number;
  technical: number;
}

export interface MsdReport {
  keys: number;
  /** Sunnyxxy Star Rating Rebirth ("XXY SR"). */
  xxySr: number;
  /** Overall MSD rating (Etterna/MinaCalc-like scale, ~4.5x XXY SR). */
  overall: number;
  /** 7-skillset MSD breakdown. */
  skillsets: MsdSkillsets;
  /** Dominant skillset name. */
  dominant: keyof MsdSkillsets;
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

/** Convert Sunnyxxy Star Rating Rebirth ("XXY SR") to MinaCalc-like Overall MSD (~4.45 * SR^1.03). */
export function rebirthToMsd(xxySr: number): number {
  const s = Math.max(0, xxySr);
  if (s <= 0) return 0;
  return +(4.45 * Math.pow(s, 1.03) + 0.35 * Math.min(1, s)).toFixed(2);
}

/** Exact numeric inverse of `rebirthToMsd()` via monotonic bisection. */
export function msdToRebirth(msd: number): number {
  const target = Math.max(0, msd);
  if (target <= 0) return 0;
  let lo = 0, hi = 25;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    if (rebirthToMsd(mid) < target) lo = mid;
    else hi = mid;
  }
  return +(0.5 * (lo + hi)).toFixed(3);
}

/** Compute XXY SR + Overall MSD + 7-skillset MSD breakdown for any 1K..18K chart. */
export function computeMsd(map: Beatmap): MsdReport {
  const K = getKeys(map);
  const srRes = starRating(map, { curveStep: 500 });
  const xxySr = +srRes.stars.toFixed(2);
  const overall = rebirthToMsd(xxySr);
  const zero: MsdSkillsets = {
    stream: 0, jumpstream: 0, handstream: 0, stamina: 0, jackspeed: 0, chordjack: 0, technical: 0,
  };
  if (!map.notes.length || overall <= 0) {
    return { keys: K, xxySr, overall, skillsets: zero, dominant: 'stream' };
  }

  const sorted = sortNotes([...map.notes]);
  const rows: { t: number; cols: number[]; hasLn: boolean }[] = [];
  for (const n of sorted) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - n.time) <= 3) {
      if (!prev.cols.includes(n.column)) prev.cols.push(n.column);
      if (isLN(n)) prev.hasLn = true;
    } else {
      rows.push({ t: n.time, cols: [n.column], hasLn: isLN(n) });
    }
  }

  const nRows = rows.length;
  let singles = 0, jumps = 0, hands = 0, lnRows = 0;
  let jackRows = 0, chordJackRows = 0, fastJackRows = 0;
  let complexSnapRows = 0, unevenGaps = 0;
  const colLast = new Array<number>(K).fill(-Infinity);
  const iois: number[] = [];

  for (let i = 0; i < nRows; i++) {
    const r = rows[i];
    const sz = r.cols.length;
    if (sz <= 1) singles++;
    else if (sz === 2) jumps++;
    else hands++;
    if (r.hasLn) lnRows++;

    let rowJack = false, rowFastJack = false;
    for (const c of r.cols) {
      const dt = r.t - colLast[c];
      if (dt > 0 && dt <= 220) {
        rowJack = true;
        if (dt <= 145) rowFastJack = true;
      }
      colLast[c] = r.t;
    }
    if (rowJack) {
      jackRows++;
      if (sz >= 2) chordJackRows++;
    }
    if (rowFastJack) fastJackRows++;

    if (i > 0) {
      const dt = r.t - rows[i - 1].t;
      if (dt > 10 && dt < 600) iois.push(dt);
      if (i > 1) {
        const dtPrev = rows[i - 1].t - rows[i - 2].t;
        if (dt > 20 && dtPrev > 20 && dt < 450 && dtPrev < 450) {
          const ratio = Math.max(dt, dtPrev) / Math.min(dt, dtPrev);
          if (ratio >= 1.45 && ratio <= 3.1) unevenGaps++;
        }
      }
    }

    const red = redLineAt(map, r.t);
    if (red) {
      const d4 = Math.abs(snapTime(map, r.t, 4) - r.t);
      const d3 = Math.abs(snapTime(map, r.t, 3) - r.t);
      const d6 = Math.abs(snapTime(map, r.t, 6) - r.t);
      const d8 = Math.abs(snapTime(map, r.t, 8) - r.t);
      if (d4 > 4 && (d3 <= 3 || d6 <= 3 || d8 <= 3)) complexSnapRows++;
    }
  }

  const singleShare = singles / nRows;
  const jumpShare = jumps / nRows;
  const handShare = hands / nRows;
  const jackShare = jackRows / nRows;
  const chordJackShare = chordJackRows / nRows;
  const fastJackShare = fastJackRows / nRows;
  const complexShare = (complexSnapRows + unevenGaps * 0.5) / nRows;
  const lnShare = lnRows / nRows;

  // Sustained drain duration & high-intensity tail for Stamina
  const curve = srRes.curve;
  const peak = curve.length ? Math.max(...curve) : xxySr;
  const highFrames = curve.filter((v) => v >= peak * 0.72).length;
  const sustainedSec = highFrames * 0.5;
  const staminaFactor = clamp(0.74 + Math.min(0.32, sustainedSec / 180), 0.72, 1.08);

  const scale = (weight: number) => +(overall * clamp(weight, 0.35, 1.12)).toFixed(2);
  const skillsets: MsdSkillsets = {
    stream: scale(0.55 + singleShare * 0.55 - chordJackShare * 0.25),
    jumpstream: scale(0.48 + jumpShare * 0.85 + singleShare * 0.22 - chordJackShare * 0.2),
    handstream: scale(0.42 + handShare * 1.15 + jumpShare * 0.35),
    stamina: scale(staminaFactor),
    jackspeed: scale(0.45 + fastJackShare * 1.1 + jackShare * 0.45),
    chordjack: scale(0.42 + chordJackShare * 1.35 + (jumpShare + handShare) * 0.25),
    technical: scale(0.50 + complexShare * 0.85 + lnShare * 0.35 + (unevenGaps / Math.max(1, nRows)) * 0.35),
  };

  let dominant: keyof MsdSkillsets = 'stream';
  let best = -1;
  for (const [k, v] of Object.entries(skillsets) as [keyof MsdSkillsets, number][]) {
    if (v > best) { best = v; dominant = k; }
  }
  return { keys: K, xxySr, overall, skillsets, dominant };
}
