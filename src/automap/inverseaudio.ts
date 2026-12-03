/**
 * Implicit chart-to-audio inverse reconstruction & multi-band salience analysis (1K–18K).
 *
 * Synthesizes predicted attack and sustain envelopes directly from a candidate chart's notes,
 * chords, and long notes, then measures how faithfully those envelopes reconstruct the real audio's
 * multi-band percussive, harmonic/vocal, sub-bass, novelty, and dynamic-energy timelines.
 *
 * Designed as a silent, under-the-hood objective signal for Best-of-N selection and constraint
 * accent picking — pure, song-agnostic, zero UI surface, never touches `src/vibe/*` and never
 * imports `src/analysis/feel*`.
 */
import { type Beatmap, getKeys, isLN } from '../core/beatmap';
import type { AudioProfile } from './audiofeatures';

export interface SynthesizedChartEnvelopes {
  bins: number;
  /** Predicted percussive/onset impulse energy per bin (0..1 normalized). */
  attack: number[];
  /** Predicted sustained hold coverage per bin (0..1). */
  sustain: number[];
  /** Raw note density per bin (0..1 normalized). */
  density: number[];
}

export interface InverseAudioFit {
  /** Combined 0..100 inverse reconstruction fidelity score. */
  score: number;
  /** 0..1 agreement between predicted note impulses and real audio attack energy. */
  attackSync: number;
  /** 0..1 agreement between predicted LN sustains and real harmonic/vocal energy. */
  sustainSync: number;
  /** 0..1 dynamic-range contrast alignment between chart density and audio energy. */
  contrastAlignment: number;
  /** 0..1 share of chart energy falling into genuinely quiet audio pockets (lower is better). */
  ghostPenalty: number;
  /** 0..1 share of prominent audio peaks missed by the chart (lower is better). */
  missedAccentPenalty: number;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

function normMax(xs: number[]): number[] {
  let hi = 0;
  for (let i = 0; i < xs.length; i++) if (xs[i] > hi) hi = xs[i];
  if (hi <= 1e-9) return xs.map(() => 0);
  return xs.map((v) => v / hi);
}

/** Smooth a 1D timeline slightly with a [0.2, 0.6, 0.2] kernel to tolerate sub-bin timing jitter. */
function smooth3(xs: readonly number[]): number[] {
  const n = xs.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const a = xs[Math.max(0, i - 1)] ?? 0;
    const b = xs[i] ?? 0;
    const c = xs[Math.min(n - 1, i + 1)] ?? 0;
    out[i] = 0.2 * a + 0.6 * b + 0.2 * c;
  }
  return out;
}

function cosine01(a: readonly number[], b: readonly number[], lo = 0, hi = a.length): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = lo; i < hi; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 1e-9 || nb <= 1e-9) return 0.5;
  return clamp01(dot / (Math.sqrt(na) * Math.sqrt(nb)));
}

function pearson01(a: readonly number[], b: readonly number[], lo = 0, hi = a.length): number {
  const n = Math.max(0, hi - lo);
  if (n < 3) return 0.5;
  let ma = 0, mb = 0;
  for (let i = lo; i < hi; i++) { ma += a[i] ?? 0; mb += b[i] ?? 0; }
  ma /= n; mb /= n;
  let cov = 0, va = 0, vb = 0;
  for (let i = lo; i < hi; i++) {
    const da = (a[i] ?? 0) - ma;
    const db = (b[i] ?? 0) - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  if (va <= 1e-9 || vb <= 1e-9) return 0.5;
  const r = cov / (Math.sqrt(va) * Math.sqrt(vb));
  return clamp01((r + 1) * 0.5);
}

/**
 * Reconstruct forward attack, sustain, and density envelopes from a Beatmap's note geometry.
 * Chord weight scales sub-linearly (`1 + 0.55 * (rowSize - 1)`) so multi-note accents project
 * proportionally stronger impulses without drowning out single-note melodic runs.
 */
export function synthesizeChartEnvelopes(
  map: Beatmap,
  bins: number,
  durationMs: number,
): SynthesizedChartEnvelopes {
  const n = Math.max(1, Math.round(bins));
  const dur = Math.max(1, durationMs);
  const K = Math.max(1, getKeys(map));
  const rawAttack = new Array<number>(n).fill(0);
  const rawDensity = new Array<number>(n).fill(0);
  const rawSustain = new Array<number>(n).fill(0);

  // Group rows within 4ms so chord sizes weight impulses accurately
  const rows = new Map<number, number>();
  for (const nt of map.notes) {
    const q = Math.round(nt.time / 4);
    rows.set(q, (rows.get(q) ?? 0) + 1);
  }
  const seenRow = new Set<number>();
  const binMs = dur / n;

  for (const nt of map.notes) {
    if (nt.time < 0 || nt.time >= dur) continue;
    const b0 = Math.max(0, Math.min(n - 1, Math.floor((nt.time / dur) * n)));
    rawDensity[b0] += 1;

    const q = Math.round(nt.time / 4);
    if (!seenRow.has(q)) {
      seenRow.add(q);
      const chordSize = rows.get(q) ?? 1;
      rawAttack[b0] += 1 + 0.55 * Math.min(K - 1, chordSize - 1);
    }

    if (isLN(nt) && nt.endTime !== undefined && nt.endTime > nt.time) {
      const b1 = Math.max(b0, Math.min(n - 1, Math.floor((Math.min(dur - 1, nt.endTime) / dur) * n)));
      for (let b = b0; b <= b1; b++) {
        // Weight by fractional overlap with the bin
        const tA = b * binMs;
        const tB = (b + 1) * binMs;
        const ov = Math.max(0, Math.min(tB, nt.endTime) - Math.max(tA, nt.time)) / Math.max(1, binMs);
        rawSustain[b] += ov / Math.min(4, K);
      }
    }
  }

  return {
    bins: n,
    attack: normMax(smooth3(rawAttack)),
    sustain: rawSustain.map((v) => clamp01(v)),
    density: normMax(smooth3(rawDensity)),
  };
}

/**
 * Multi-band, local-prominence audio salience timeline (0..1):
 * Combines percussive attacks, timbral novelty, rising harmonic/vocal phrases, sub-bass punches,
 * and positive local prominence above a rolling 5-bin baseline.
 */
export function inverseSalienceTimeline(
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>,
): number[] {
  const n = Math.max(0, profile.bins);
  if (!n) return [];
  const { percussive, novelty, energy, harmonic, vocalMid, subBass } = profile.tracks;
  const raw = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    const p = percussive?.[i] ?? 0;
    const nv = novelty?.[i] ?? 0;
    const e = energy?.[i] ?? 0;
    const h = harmonic?.[i] ?? 0;
    const v = vocalMid?.[i] ?? 0;
    const sb = subBass?.[i] ?? 0;
    const hPrev = harmonic?.[Math.max(0, i - 1)] ?? h;
    const vPrev = vocalMid?.[Math.max(0, i - 1)] ?? v;
    const melodicRise = Math.max(0, (h - hPrev) * 0.6 + (v - vPrev) * 0.6);

    // Local 5-bin neighborhood baseline for peak prominence
    let nb = 0;
    let cnt = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      nb += energy?.[j] ?? 0;
      cnt++;
    }
    const localProminence = Math.max(0, e - nb / Math.max(1, cnt));

    raw[i] =
      0.36 * p +
      0.24 * nv +
      0.16 * e +
      0.12 * sb +
      0.08 * v +
      0.22 * melodicRise +
      0.20 * localProminence;
  }

  return normMax(raw);
}

/** Point-lookup of the silent multi-band audio salience at timestamp `ms` (0..1). */
export function inverseAudioSalienceAt(
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'> | null | undefined,
  ms: number,
): number {
  if (!profile || !(profile.durationMs > 0) || !(profile.bins > 0)) return 0.5;
  const tl = inverseSalienceTimeline(profile);
  const idx = Math.max(0, Math.min(tl.length - 1, Math.floor((ms / profile.durationMs) * tl.length)));
  return tl[idx] ?? 0;
}

/**
 * Evaluate how cleanly a Beatmap's implied attack, sustain, and dynamic contrast envelopes
 * reconstruct the real audio profile. Pure, fast, song-agnostic across 1K–18K.
 */
export function scoreInverseAudioFit(
  map: Beatmap,
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>,
  range?: { lo: number; hi: number },
): InverseAudioFit {
  const n = profile.bins;
  const dur = profile.durationMs;
  if (!n || dur <= 0 || !map.notes.length) {
    return { score: 50, attackSync: 0.5, sustainSync: 0.5, contrastAlignment: 0.5, ghostPenalty: 0, missedAccentPenalty: 0 };
  }

  const lo = range ? Math.max(0, Math.floor((range.lo / dur) * n)) : 0;
  const hi = range ? Math.min(n, Math.ceil((range.hi / dur) * n)) : n;
  if (hi - lo < 3) {
    return { score: 50, attackSync: 0.5, sustainSync: 0.5, contrastAlignment: 0.5, ghostPenalty: 0, missedAccentPenalty: 0 };
  }

  const env = synthesizeChartEnvelopes(map, n, dur);
  const salience = smooth3(inverseSalienceTimeline(profile));
  const audioEnergy = smooth3(profile.tracks.energy ?? new Array<number>(n).fill(0));
  const audioSustain = smooth3(
    Array.from({ length: n }, (_, i) => clamp01(0.6 * (profile.tracks.harmonic?.[i] ?? 0) + 0.4 * (profile.tracks.vocalMid?.[i] ?? 0))),
  );

  const attackSync = cosine01(env.attack, salience, lo, hi);
  const contrastAlignment = pearson01(env.density, audioEnergy, lo, hi);

  // Sustain sync: only penalize/reward strongly when LNs are present
  let lnEnergySum = 0;
  let lnGoodSum = 0;
  for (let i = lo; i < hi; i++) {
    const s = env.sustain[i] ?? 0;
    if (s <= 0.02) continue;
    lnEnergySum += s;
    // Good when audio has sustained harmonic/vocal energy; poor when holding over a silent valley
    lnGoodSum += s * clamp01((audioSustain[i] ?? 0) * 1.45);
  }
  const sustainSync = lnEnergySum > 0.15 ? clamp01(lnGoodSum / lnEnergySum) : 0.72;

  // Ghost penalty: chart activity in genuinely quiet audio pockets
  let totalAct = 0;
  let ghostAct = 0;
  for (let i = lo; i < hi; i++) {
    const act = env.attack[i] ?? 0;
    if (act <= 0.03) continue;
    totalAct += act;
    const e = profile.tracks.energy?.[i] ?? 0;
    const p = profile.tracks.percussive?.[i] ?? 0;
    if (e < 0.14 && p < 0.14) ghostAct += act;
  }
  const ghostPenalty = totalAct > 1e-6 ? clamp01(ghostAct / totalAct) : 0;

  // Missed accent penalty: prominent audio peaks with near-zero chart attack nearby
  let peakCount = 0;
  let missedPeaks = 0;
  for (let i = lo; i < hi; i++) {
    const sal = salience[i] ?? 0;
    if (sal < 0.68) continue;
    peakCount++;
    const localChart = Math.max(
      env.attack[Math.max(lo, i - 1)] ?? 0,
      env.attack[i] ?? 0,
      env.attack[Math.min(hi - 1, i + 1)] ?? 0,
    );
    if (localChart < 0.08) missedPeaks++;
  }
  const missedAccentPenalty = peakCount > 0 ? clamp01(missedPeaks / peakCount) : 0;

  const rawScore =
    36 * attackSync +
    28 * contrastAlignment +
    16 * sustainSync +
    20 * (1 - 0.65 * ghostPenalty - 0.35 * missedAccentPenalty);

  return {
    score: +clamp01(rawScore / 100) * 100,
    attackSync: +attackSync.toFixed(4),
    sustainSync: +sustainSync.toFixed(4),
    contrastAlignment: +contrastAlignment.toFixed(4),
    ghostPenalty: +ghostPenalty.toFixed(4),
    missedAccentPenalty: +missedAccentPenalty.toFixed(4),
  };
}
