/**
 * Pattern mix targets for Quick rules: the player sets how much of the chart should be stream,
 * jumpstream, handstream, chordstream, jackspeed, chordjack and technical (the skill groups of
 * analysis/patterns.ts, the same ones the result screen shows). The generator's own controls are its
 * styles, which do not map one to one onto those groups (a 7K "jumpstream" style is mostly classified
 * as chordstream, for example), so:
 *   1. MIX_YIELD measures, per key count and star range, the skill mix that whole charts made in
 *      each style get (scripts/bench/mix-calibrate.ts);
 *   2. solveStyleShares finds the style shares whose combined yield is closest to the target
 *      (and says how close that can get: some mixes are out of reach for some key counts);
 *   3. assignStyles gives each measure a style, the measures the style model rates highest for a
 *      style first, so the music still decides where each style goes.
 * MIX_RANKED holds the ranked charts' own mix per key count and star range: the default target.
 */
import type { SkillGroup } from '../analysis/patterns';
import type { Style } from './patternize';

/** the groups a mix target is made of (LN has its own setting; Slow is what is left when it is sparse) */
export const MIX_GROUPS = ['Stream', 'Jumpstream', 'Handstream', 'Chordstream', 'Jackspeed', 'Chordjack', 'Technical'] as const satisfies readonly SkillGroup[];
export type MixGroup = (typeof MIX_GROUPS)[number];
/** the styles the generator can give a measure */
export const MIX_STYLES = ['balanced', 'stream', 'jumpstream', 'chordjack', 'tech'] as const satisfies readonly Style[];
export type MixStyle = (typeof MIX_STYLES)[number];
/** lower edges of the star ranges (Star Rating Rebirth) */
export const MIX_STAR_BINS = [0, 3, 5, 7];
/** the stars each range is calibrated at */
export const MIX_CALIBRATION_STARS = [2.5, 4, 6, 8];
/** key counts with a yield calibration */
export const MIX_KEYS = [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18];

export type Mix = Record<MixGroup, number>;

/** a chart's skill mix (patterns.ts byGroup) as shares of MIX_GROUPS, summing to 1 (all 0 if none) */
export function mixOf(byGroup: Partial<Record<SkillGroup, number>>): number[] {
  const v = MIX_GROUPS.map((g) => byGroup[g] ?? 0);
  const s = v.reduce((a, b) => a + b, 0);
  return s > 0 ? v.map((x) => x / s) : v;
}
export const toMix = (v: number[]): Mix => Object.fromEntries(MIX_GROUPS.map((g, i) => [g, v[i] ?? 0])) as Mix;
export const fromMix = (m: Partial<Mix>): number[] => { const v = MIX_GROUPS.map((g) => Math.max(0, m[g] ?? 0)); const s = v.reduce((a, b) => a + b, 0); return s > 0 ? v.map((x) => x / s) : v; };

const binOf = (stars: number) => { let b = 0; for (let i = 0; i < MIX_STAR_BINS.length; i++) if (stars >= MIX_STAR_BINS[i]) b = i; return b; };
const nearestKeys = (keys: number, have: number[]) => [...have].sort((a, b) => Math.abs(a - keys) - Math.abs(b - keys) || a - b)[0];

/** the ranked charts' mix for these keys and stars: the nearest key count and star range with data */
export function rankedMix(keys: number, stars: number): { mix: Mix; fromKeys: number; fromBin: number } | null {
  const rows = Object.keys(MIX_RANKED).map((k) => k.split('|').map(Number));
  if (!rows.length) return null;
  const k = nearestKeys(keys, [...new Set(rows.map((r) => r[0]))]);
  const bins = rows.filter((r) => r[0] === k).map((r) => r[1]);
  const b = bins.sort((x, y) => Math.abs(x - binOf(stars)) - Math.abs(y - binOf(stars)))[0];
  return { mix: toMix(MIX_RANKED[`${k}|${b}`]), fromKeys: k, fromBin: b };
}

/** the yield rows (one per style, MIX_STYLES order) for these keys and stars, or null */
export function yieldRows(keys: number, stars: number): number[][] | null {
  const k = nearestKeys(keys, MIX_KEYS), b = binOf(stars);
  const rows = MIX_STYLES.map((s) => MIX_YIELD[`${k}|${b}|${s}`]);
  return rows.every(Boolean) ? rows : null;
}

/** the mix that these style shares are expected to give */
export function predictedMix(rows: number[][], shares: number[]): number[] {
  return MIX_GROUPS.map((_, g) => rows.reduce((s, r, i) => s + r[g] * (shares[i] ?? 0), 0));
}

/** Euclidean projection onto the probability simplex */
function simplex(v: number[]): number[] {
  const u = [...v].sort((a, b) => b - a);
  let css = 0, theta = 0;
  for (let i = 0; i < u.length; i++) { css += u[i]; const t = (css - 1) / (i + 1); if (u[i] - t > 0) theta = t; }
  return v.map((x) => Math.max(0, x - theta));
}

/**
 * Style shares (MIX_STYLES order) whose combined yield is closest to `target` (MIX_GROUPS order):
 * least squares on the simplex by projected gradient. `distance` is the remaining total-variation
 * distance between the predicted and the wanted mix (0 = reachable, 1 = nothing in common).
 */
export function solveStyleShares(rows: number[][], target: number[]): { shares: number[]; predicted: number[]; distance: number } {
  let s = MIX_STYLES.map(() => 1 / MIX_STYLES.length);
  const lr = 0.5;
  for (let it = 0; it < 400; it++) {
    const p = predictedMix(rows, s);
    const grad = rows.map((r) => r.reduce((acc, y, g) => acc + 2 * y * (p[g] - target[g]), 0));
    s = simplex(s.map((x, i) => x - lr * grad[i]));
  }
  const predicted = predictedMix(rows, s);
  const distance = predicted.reduce((acc, v, g) => acc + Math.abs(v - target[g]), 0) / 2;
  return { shares: s, predicted, distance };
}

/**
 * One style per measure: each style gets round(share * measures) measures, filled with the measures
 * whose preference for it (the style model's probability, `prefs[m][style]`) stands out most, so the
 * music still decides where each style goes. Measures left over get their preferred style.
 */
export function assignStyles(prefs: number[][], shares: number[]): number[] {
  const M = prefs.length;
  const quota = shares.map((s) => Math.round(s * M));
  const out = new Array<number>(M).fill(-1);
  // how much more a measure prefers a style than its own average: the best fits first
  const cand: { m: number; s: number; v: number }[] = [];
  prefs.forEach((p, m) => { const mean = p.reduce((a, b) => a + b, 0) / p.length; p.forEach((v, s) => cand.push({ m, s, v: v - mean })); });
  cand.sort((x, y) => y.v - x.v);
  for (const c of cand) if (out[c.m] < 0 && quota[c.s] > 0) { out[c.m] = c.s; quota[c.s]--; }
  prefs.forEach((p, m) => { if (out[m] < 0) out[m] = p.indexOf(Math.max(...p)); });
  return out;
}

// ---- generated by scripts/bench/mix-calibrate.ts (not generated yet)
export const MIX_YIELD: Record<string, number[]> = {};
export const MIX_RANKED: Record<string, number[]> = {};
