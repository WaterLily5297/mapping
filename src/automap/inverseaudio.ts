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
import { type Beatmap, type Note, cloneBeatmap, getKeys, isLN, makeNote, sortNotes } from '../core/beatmap';
import { redLineAt, snapTime } from '../core/timing';
import { detectOnsets, type Analysis } from './analysis';
import { analyzeKinematics } from '../analysis/kinematics';
import { dirt } from '../tools/cleanliness';
import { fixOverlaps } from '../tools/transforms';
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
  /** 0..1 note-count / chord-size consistency across acoustically identical bars (column form free). */
  noteCountConsistency: number;
}

export interface AudioBarMatch {
  anchorStartMs: number;
  repeatStartMs: number;
  barMs: number;
  similarity: number;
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

export interface AudioResidualSource {
  profile?: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'> | null;
  analysis?: Analysis | null;
}

export interface AudioResiduals {
  ghosts: ReadonlyMap<Note, number>;
  missedAccents: ReadonlyMap<number, number>;
}

function nearestDistance(sorted: readonly number[], time: number): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(Math.abs(time - (sorted[lo - 1] ?? -Infinity)), Math.abs(time - (sorted[lo] ?? Infinity)));
}

/** Per-note quiet-pocket residuals and uncovered attack residuals on playable beat slots. */
export function diagnoseAudioResiduals(map: Beatmap, source: AudioResidualSource): AudioResiduals {
  const { profile, analysis } = source;
  const ghosts = new Map<Note, number>(), missedAccents = new Map<number, number>();
  const duration = analysis?.durationMs ?? profile?.durationMs ?? 0;
  if (!(duration > 0)) return { ghosts, missedAccents };
  const binMs = profile?.bins ? profile.durationMs / profile.bins : Infinity;
  const onsets = analysis ? detectOnsets(analysis) : [];
  const onsetTimes = onsets.map((o) => o.time);
  const salience = profile ? inverseSalienceTimeline(profile) : [];
  const tracks = profile?.tracks;
  const energyAt = (time: number) => {
    const bin = Math.floor(time / binMs);
    const frame = analysis ? Math.floor(time / (analysis.frameDur * 1000)) : -1;
    return Math.max(analysis?.rms[frame] ?? 0, tracks?.energy[bin] ?? 0, tracks?.percussive[bin] ?? 0,
      0.5 * (tracks?.harmonic[bin] ?? 0), 0.5 * (tracks?.vocalMid[bin] ?? 0));
  };
  for (const note of map.notes) {
    if (note.time < 0 || note.time >= duration || nearestDistance(onsetTimes, note.time) <= 40) continue;
    const local = Math.max(energyAt(note.time - 25), energyAt(note.time), energyAt(note.time + 25));
    if (local >= 0.14) continue;
    const sustain = isLN(note) ? Math.max(energyAt((note.time + note.endTime!) / 2), energyAt(note.endTime! - 20)) : 0;
    const residual = (1 - local / 0.14) * (1 - clamp01(sustain * 2));
    if (residual > 0) ghosts.set(note, residual);
  }
  const heads = map.notes.map((n) => n.time).sort((a, b) => a - b);
  const recordAccent = (time: number, prominence: number, tolerance: number) => {
    if (prominence <= 0 || time < 0 || time >= duration || nearestDistance(heads, time) <= tolerance) return;
    const line = redLineAt(map, time);
    if (!(line && line.beatLength > 0)) return;
    // Prefer the plain grid when it is close, with triplets as a fallback.
    const straight = snapTime(map, time, 4);
    const slot = Math.abs(straight - time) <= tolerance * 0.6 ? straight : snapTime(map, time, 12);
    const error = Math.abs(slot - time);
    if (slot < 0 || slot >= duration || error > tolerance || nearestDistance(heads, slot) <= 2) return;
    const residual = prominence * (1 - 0.5 * error / tolerance);
    missedAccents.set(slot, Math.max(missedAccents.get(slot) ?? 0, residual));
  };
  if (analysis) {
    for (const onset of onsets) {
      const bin = Math.floor(onset.time / binMs);
      const prominence = 0.75 * onset.strength + 0.25 * (salience[bin] ?? onset.strength);
      if (onset.strength >= 0.2) recordAccent(onset.time, prominence, 45);
    }
  } else if (binMs <= 100) {
    // Coarser profiles can identify quiet pockets but cannot localize an attack to a beat slot.
    for (let i = 0; i < salience.length; i++) {
      const peak = salience[i];
      if (peak >= 0.68 && peak > (salience[i - 1] ?? 0) && peak >= (salience[i + 1] ?? 0)
        && Math.max(tracks?.percussive[i] ?? 0, tracks?.novelty[i] ?? 0) >= 0.2) {
        recordAccent((i + 0.5) * binMs, peak, Math.max(35, binMs / 2));
      }
    }
  }
  return { ghosts, missedAccents };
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
    return { score: 50, attackSync: 0.5, sustainSync: 0.5, contrastAlignment: 0.5, ghostPenalty: 0, missedAccentPenalty: 0, noteCountConsistency: 1 };
  }

  const lo = range ? Math.max(0, Math.floor((range.lo / dur) * n)) : 0;
  const hi = range ? Math.min(n, Math.ceil((range.hi / dur) * n)) : n;
  if (hi - lo < 3) {
    return { score: 50, attackSync: 0.5, sustainSync: 0.5, contrastAlignment: 0.5, ghostPenalty: 0, missedAccentPenalty: 0, noteCountConsistency: 1 };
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

  const noteCountConsistency = measureSameAudioNoteCountConsistency(map, profile, range);

  const rawScore =
    30 * attackSync +
    24 * contrastAlignment +
    14 * sustainSync +
    18 * (1 - 0.65 * ghostPenalty - 0.35 * missedAccentPenalty) +
    14 * noteCountConsistency;

  return {
    score: +clamp01(rawScore / 100) * 100,
    attackSync: +attackSync.toFixed(4),
    sustainSync: +sustainSync.toFixed(4),
    contrastAlignment: +contrastAlignment.toFixed(4),
    ghostPenalty: +ghostPenalty.toFixed(4),
    missedAccentPenalty: +missedAccentPenalty.toFixed(4),
    noteCountConsistency: +noteCountConsistency.toFixed(4),
  };
}

// ------------------------------------------------------------------ Same-audio note-count consistency (form-free)

function handIndex(col: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) {
    if (K % 2 === 1 && K < 10 && col === (K - 1) / 2) return -1;
    return col < K / 2 ? 0 : 1;
  }
  const half = Math.floor(K / 2);
  if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
  return col - half < Math.floor((K - half) / 2) ? 2 : 3;
}

/**
 * Find bars whose multi-band acoustic fingerprint and overall loudness are nearly identical
 * (so the exact same musical phrase at the same dynamic level maps to consistent note counts /
 * chord sizes, while louder layered repeats remain free to escalate naturally).
 */
export function findMatchingAudioBars(
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>,
  barMs: number,
  offset = 0,
  opts: { minSimilarity?: number; minEnergyRatio?: number } = {},
): AudioBarMatch[] {
  const n = profile.bins;
  const dur = profile.durationMs;
  if (!n || dur <= 0 || !(barMs >= 400)) return [];
  const minSim = opts.minSimilarity ?? 0.92;
  const minEnergyRatio = opts.minEnergyRatio ?? 0.85;

  const { subBass, lowMid, vocalMid, highAir, percussive, harmonic, energy } = profile.tracks;
  const sampleAt = (arr: readonly number[] | undefined, ms: number): number => {
    if (!arr?.length) return 0;
    const f = Math.max(0, Math.min(arr.length - 1, (ms / dur) * arr.length));
    const i0 = Math.floor(f);
    const i1 = Math.min(arr.length - 1, i0 + 1);
    const frac = f - i0;
    return (arr[i0] ?? 0) * (1 - frac) + (arr[i1] ?? 0) * frac;
  };

  const SLOTS = 8;
  const bars: { startMs: number; vec: number[]; meanEnergy: number }[] = [];
  for (let t = Math.max(0, offset); t + barMs <= dur + 5; t += barMs) {
    const vec: number[] = [];
    let eSum = 0;
    for (let s = 0; s < SLOTS; s++) {
      const ms = t + ((s + 0.5) / SLOTS) * barMs;
      const e = sampleAt(energy, ms);
      eSum += e;
      vec.push(
        sampleAt(subBass, ms),
        sampleAt(lowMid, ms),
        sampleAt(vocalMid, ms),
        sampleAt(highAir, ms),
        sampleAt(percussive, ms),
        sampleAt(harmonic, ms),
        e,
      );
    }
    const meanEnergy = eSum / SLOTS;
    if (meanEnergy < 0.08) continue; // skip silent/break bars
    bars.push({ startMs: t, vec, meanEnergy });
  }

  const matches: AudioBarMatch[] = [];
  for (let j = 1; j < bars.length; j++) {
    const cur = bars[j];
    let bestIdx = -1;
    let bestSim = minSim;
    for (let i = 0; i < j; i++) {
      const prev = bars[i];
      const hiE = Math.max(prev.meanEnergy, cur.meanEnergy);
      const loE = Math.min(prev.meanEnergy, cur.meanEnergy);
      if (hiE <= 1e-6 || loE / hiE < minEnergyRatio) continue;
      const sim = cosine01(prev.vec, cur.vec);
      if (sim >= bestSim) {
        bestSim = sim;
        bestIdx = i;
        break; // anchor to earliest matching occurrence so all repeats align cleanly
      }
    }
    if (bestIdx >= 0) {
      matches.push({
        anchorStartMs: bars[bestIdx].startMs,
        repeatStartMs: cur.startMs,
        barMs,
        similarity: +bestSim.toFixed(4),
      });
    }
  }
  return matches;
}

/** Quantize a bar's note counts (chord sizes, column-agnostic) onto a 16-slot (1/4-beat) grid. */
function barSlotNoteCounts(notes: readonly Note[], startMs: number, barMs: number): number[] {
  const counts = new Array<number>(16).fill(0);
  const endMs = startMs + barMs;
  for (const nt of notes) {
    if (nt.time < startMs - 10 || nt.time >= endMs - 10) continue;
    const slot = Math.max(0, Math.min(15, Math.round(((nt.time - startMs) / barMs) * 16)));
    counts[slot] += 1;
  }
  return counts;
}

/**
 * Measure 0..1 note-count / chord-size consistency across acoustically identical bars.
 * Completely invariant to column layout / arrangement form: `[0,2]` and `[1,3]` both count as 2.
 */
export function measureSameAudioNoteCountConsistency(
  map: Beatmap,
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>,
  range?: { lo: number; hi: number },
): number {
  const red = map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  if (!red || !map.notes.length) return 1;
  const barMs = red.beatLength * Math.max(1, Math.round(red.meter || 4));
  let matches = findMatchingAudioBars(profile, barMs, red.time);
  if (range) {
    matches = matches.filter((m) => m.repeatStartMs >= range.lo - 20 && m.repeatStartMs < range.hi);
  }
  if (!matches.length) return 1;

  let agreeSum = 0;
  let counted = 0;
  for (const m of matches) {
    const a = barSlotNoteCounts(map.notes, m.anchorStartMs, m.barMs);
    const b = barSlotNoteCounts(map.notes, m.repeatStartMs, m.barMs);
    let diff = 0;
    let denom = 0;
    for (let s = 0; s < 16; s++) {
      diff += Math.abs(a[s] - b[s]);
      denom += Math.max(a[s], b[s]);
    }
    if (denom <= 0) continue;
    agreeSum += Math.max(0, 1 - diff / denom);
    counted++;
  }
  return counted > 0 ? clamp01(agreeSum / counted) : 1;
}

export interface NoteCountHarmonizeReport {
  barsChecked: number;
  barsAdjusted: number;
  notesAdded: number;
  notesTrimmed: number;
}

/**
 * Silently harmonize row note counts (chord sizes) on acoustically identical bars without copying
 * column shapes — so identical audio moments carry the same rhythmic weight / chord count while
 * their lane patterns stay free and varied across 1K–18K. Guarded by cleanliness + kinematics.
 */
export function harmonizeSameAudioNoteCounts(
  map: Beatmap,
  profile: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'>,
  opts: { range?: { lo: number; hi: number }; jackMs?: number } = {},
): { map: Beatmap; report: NoteCountHarmonizeReport } {
  const K = getKeys(map);
  const red = map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const empty: NoteCountHarmonizeReport = { barsChecked: 0, barsAdjusted: 0, notesAdded: 0, notesTrimmed: 0 };
  if (!red || map.notes.length < 16 || K < 1) return { map, report: empty };

  const barMs = red.beatLength * Math.max(1, Math.round(red.meter || 4));
  let matches = findMatchingAudioBars(profile, barMs, red.time);
  if (opts.range) {
    matches = matches.filter((m) => m.repeatStartMs >= opts.range!.lo - 20 && m.repeatStartMs < opts.range!.hi);
  }
  if (!matches.length) return { map, report: empty };

  const jackMs = opts.jackMs ?? 135;
  let cur = cloneBeatmap(map);
  const report: NoteCountHarmonizeReport = { barsChecked: matches.length, barsAdjusted: 0, notesAdded: 0, notesTrimmed: 0 };

  const groupBarRows = (notes: Note[], startMs: number, endMs: number): Note[][] => {
    const inside = sortNotes(notes.filter((n) => n.time >= startMs - 6 && n.time < endMs - 6));
    const rows: Note[][] = [];
    for (const nt of inside) {
      const last = rows[rows.length - 1];
      if (last && Math.abs(last[0].time - nt.time) <= 6) last.push(nt);
      else rows.push([nt]);
    }
    return rows;
  };

  for (const m of matches) {
    const aRows = groupBarRows(cur.notes, m.anchorStartMs, m.anchorStartMs + m.barMs);
    const bRows = groupBarRows(cur.notes, m.repeatStartMs, m.repeatStartMs + m.barMs);
    if (!aRows.length || !bRows.length) continue;

    // Build relative-time lookup for anchor row sizes & anchor columns
    const anchorInfo = aRows.map((r) => ({
      rel: r[0].time - m.anchorStartMs,
      size: Math.min(K, r.length),
      cols: new Set(r.map((n) => n.column)),
    }));

    const cand = cloneBeatmap(cur);
    const candBRows = groupBarRows(cand.notes, m.repeatStartMs, m.repeatStartMs + m.barMs);
    const toRemove = new Set<Note>();
    const toAdd: Note[] = [];

    // Precompute column load inside the repeat bar for balanced additions/trims
    const colLoad = new Array<number>(K).fill(0);
    for (const r of candBRows) for (const nt of r) colLoad[nt.column]++;

    for (const br of candBRows) {
      const rowT = br[0].time;
      const rel = rowT - m.repeatStartMs;
      // Match to closest anchor row within 28 ms
      let matched: (typeof anchorInfo)[number] | undefined;
      let bestDt = 29;
      for (const ai of anchorInfo) {
        const dt = Math.abs(ai.rel - rel);
        if (dt < bestDt) { bestDt = dt; matched = ai; }
      }
      if (!matched || br.length === matched.size) continue;

      if (br.length > matched.size) {
        // Trim extra notes while keeping LNs and hand-balanced non-jack columns
        const dropCount = br.length - matched.size;
        const ranked = [...br].sort((x, y) => {
          // Prefer keeping LNs over plain taps
          const lnDiff = Number(isLN(x)) - Number(isLN(y));
          if (lnDiff !== 0) return lnDiff;
          // Prefer dropping columns that jack with nearby notes or have higher load
          const xJack = cand.notes.some((o) => o !== x && o.column === x.column && Math.abs(o.time - rowT) > 6 && Math.abs(o.time - rowT) < jackMs);
          const yJack = cand.notes.some((o) => o !== y && o.column === y.column && Math.abs(o.time - rowT) > 6 && Math.abs(o.time - rowT) < jackMs);
          if (xJack !== yJack) return xJack ? -1 : 1;
          return colLoad[y.column] - colLoad[x.column];
        });
        for (let k = 0; k < dropCount && k < ranked.length; k++) {
          toRemove.add(ranked[k]);
          colLoad[ranked[k].column] = Math.max(0, colLoad[ranked[k].column] - 1);
        }
      } else {
        // Add notes on free, non-LN-occupied, jack-free, hand-balanced columns (preferring varied columns != anchor)
        const need = matched.size - br.length;
        const used = new Set(br.map((n) => n.column));
        for (let k = 0; k < need; k++) {
          let bestCol = -1;
          let bestScore = Infinity;
          for (let c = 0; c < K; c++) {
            if (used.has(c)) continue;
            // Never overlap an active LN or existing note on column c
            const clash = cand.notes.some(
              (o) => !toRemove.has(o) && o.column === c && (o.endTime ?? o.time) >= rowT - 30 && o.time <= rowT + 30,
            );
            if (clash) continue;
            let sc = colLoad[c] * 0.6;
            // Penalize fast jacks with neighboring notes
            const nearJack = cand.notes.some(
              (o) => !toRemove.has(o) && o.column === c && Math.abs(o.time - rowT) > 6 && Math.abs(o.time - rowT) < jackMs,
            );
            if (nearJack) sc += 80;
            // Balance hands across the row (avoid 3+ notes on one hand)
            if (K >= 4) {
              const h = handIndex(c, K);
              const sameHand = [...used].filter((u) => handIndex(u, K) === h).length;
              if (sameHand >= 2) sc += 65;
              else if (sameHand === 1) sc += 10;
            }
            // Gently prefer a DIFFERENT column from the anchor so the form stays fresh & varied!
            if (matched.cols.has(c)) sc += 6;
            if (sc < bestScore) { bestScore = sc; bestCol = c; }
          }
          if (bestCol < 0) break;
          used.add(bestCol);
          colLoad[bestCol]++;
          toAdd.push(makeNote(rowT, bestCol));
        }
      }
    }

    if (!toRemove.size && !toAdd.length) continue;

    const nextNotes = cand.notes.filter((n) => !toRemove.has(n));
    nextNotes.push(...toAdd);
    cand.notes = sortNotes(nextNotes);
    const fixed = fixOverlaps(cand);
    if (fixed.notes.length !== cand.notes.length) continue;

    const dirtBefore = dirt(cur);
    const dirtAfter = dirt(fixed);
    const kinBefore = analyzeKinematics(cur).kinematicsScore;
    const kinAfter = analyzeKinematics(fixed).kinematicsScore;
    if (
      dirtAfter.fastJacks <= dirtBefore.fastJacks + 1 &&
      dirtAfter.handImbalance <= dirtBefore.handImbalance + 0.05 &&
      kinAfter >= kinBefore - 1.5
    ) {
      cur = fixed;
      report.barsAdjusted++;
      report.notesAdded += toAdd.length;
      report.notesTrimmed += toRemove.size;
    }
  }

  return { map: cur, report };
}
