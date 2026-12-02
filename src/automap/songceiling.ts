/**
 * Song-Agnostic Genre Classification, Expected Difficulty Ceiling, Per-Section Ceilings,
 * Inter-Section Relationship Graph, and Anti-Overstuffing ("Anti-Tera") Enforcement (1K–18K).
 *
 * Pure TypeScript (runs in browser, Web Worker, and Node). Never imports `src/vibe/*` or
 * standalone `src/analysis/feel*.ts` so Strict Vibe v2 and read-only Feel-Scoring stay isolated.
 */
import { type Beatmap, type Note, cloneBeatmap, getKeys, sortNotes } from '../core/beatmap';
import type { AudioProfile, AudioSection, SectionMood } from './audiofeatures';
import { rebirthToMsd } from '../analysis/msd';

export type SongGenre =
  | 'Ambient / Ballad'
  | 'Melodic Pop / Vocal'
  | 'Electronic / Synth'
  | 'Artcore / Piano'
  | 'DnB / Breakbeat'
  | 'J-Rock / Metal'
  | 'Hardcore / Speedcore'
  | 'Tech / Experimental';

export type SectionRelation =
  | 'opening'
  | 'ramp-up'
  | 'drop-impact'
  | 'release-drop'
  | 'escalate-repeat'
  | 'consistent-repeat'
  | 'contrast-shift';

export interface SectionCeiling {
  index: number;
  t0: number;
  t1: number;
  mood: SectionMood;
  /** Structural label linking recurring sections (e.g. "Calm A1", "Chorus B2 (+10%)"). */
  label: string;
  /** Cluster ID shared by musically similar sections across the song. */
  clusterId: number;
  /** 1-based occurrence index inside this cluster (1 = first time, 2 = repeat, ...). */
  occurrence: number;
  /** Relationship to the immediately preceding section. */
  relationToPrev: SectionRelation;
  /** Mean normalized audio energy (0..1) and percussive activity (0..1). */
  energy: number;
  percussive: number;
  /** Natural per-section XXY SR and MSD difficulty ceiling. */
  maxSr: number;
  maxMsd: number;
  /** Physical max notes-per-second ceiling for this section (prevents empty-bar stuffing). */
  maxNps: number;
  /** Maximum simultaneous chord size cleanly justified in this section. */
  maxChordSize: number;
  /** Relative density target vs song climax (0.22..1.05). */
  densityScale: number;
  /** Controlled escalation factor for recurring climaxes (0 for verses/calm, +0.06..+0.12 for repeat chorus). */
  escalation: number;
}

export interface SongCeilingProfile {
  bpm: number;
  keys: number;
  genre: SongGenre;
  genreConfidence: number;
  /** Human-readable description of the nearest Ranked archetype. */
  similarArchetype: string;
  /** Recommended pattern language for this song (e.g. "Jacks / Splits / Mini-Bursts"). */
  recommendedStyle: string;
  /** Suggested positive & negative Mapperatorinator V32 descriptors. */
  suggestedAiTags: string[];
  avoidAiTags: string[];
  /** Natural sweet-spot and upper ceiling in XXY SR (Star Rating Rebirth) and MSD. */
  recommendedMinSr: number;
  recommendedMaxSr: number;
  recommendedMaxMsd: number;
  /** Per-section ceilings and inter-section relationship graph. */
  sections: SectionCeiling[];
  /** Compact one-line summary of the macro difficulty arc across sections. */
  arcSummary: string;
}

export interface EnforceCeilingOptions {
  bpm?: number;
  keys?: number;
  /** Requested target XXY SR. When `respectCeiling` is true, sections clamp to their natural ceiling. */
  targetStars?: number;
  /** Enforce song-level natural ceiling (default true). When false, still enforces quiet-section anti-stuffing. */
  respectCeiling?: boolean;
  /** When true, only trim genuinely over-stuffed Calm/quiet sections (leaves neural AI Groove/Build/Climax patterns intact). */
  calmOnly?: boolean;
  /** Optional time window [lo, hi) to restrict enforcement to a single generated section. */
  range?: { lo: number; hi: number };
  /** Strength multiplier in [0.5, 1.5] (default 1.0). */
  strength?: number;
}

export interface EnforceCeilingResult {
  map: Beatmap;
  ceiling: SongCeilingProfile;
  trimmedNotes: number;
  trimmedChords: number;
  thinnedQuietRows: number;
  sectionStats: Array<{
    label: string;
    mood: SectionMood;
    maxNps: number;
    beforeNps: number;
    afterNps: number;
    maxChordSize: number;
  }>;
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const round2 = (x: number) => Math.round(x * 100) / 100;

interface GenreArchetype {
  genre: SongGenre;
  bpmCenter: number;
  bpmSpread: number;
  percTarget: number;
  subBassTarget: number;
  vocalTarget: number;
  brightTarget: number;
  fastTarget: number;
  drTarget: number;
  /** Base 4K XXY SR ceiling multiplier around tempo/density baseline. */
  ceilingBias: number;
  similarArchetype: string;
  recommendedStyle: string;
  suggestedAiTags: string[];
  avoidAiTags: string[];
}

const ARCHETYPES: GenreArchetype[] = [
  {
    genre: 'Ambient / Ballad',
    bpmCenter: 96,
    bpmSpread: 34,
    percTarget: 0.24,
    subBassTarget: 0.22,
    vocalTarget: 0.36,
    brightTarget: 0.28,
    fastTarget: 0.08,
    drTarget: 11.5,
    ceilingBias: -0.75,
    similarArchetype: 'Calm vocal/piano ballads (~75–125 BPM): breathing phrases, sparse holds, low peak density',
    recommendedStyle: 'Clean melodic rice + sustained LNs',
    suggestedAiTags: ['style/LN mixed', 'style/mixed rice'],
    avoidAiTags: ['style/chordjack', 'style/dump', 'skillset/speedjack'],
  },
  {
    genre: 'Melodic Pop / Vocal',
    bpmCenter: 132,
    bpmSpread: 26,
    percTarget: 0.44,
    subBassTarget: 0.24,
    vocalTarget: 0.38,
    brightTarget: 0.42,
    fastTarget: 0.14,
    drTarget: 7.5,
    ceilingBias: -0.20,
    similarArchetype: 'Melodic vocal pop / anime OP (~115–155 BPM): clear verse-chorus lift, readable jumps & short bursts',
    recommendedStyle: 'Readable rice + jump accents + light LNs',
    suggestedAiTags: ['style/generic hybrid', 'style/jumpstream'],
    avoidAiTags: ['style/dump'],
  },
  {
    genre: 'Electronic / Synth',
    bpmCenter: 142,
    bpmSpread: 28,
    percTarget: 0.56,
    subBassTarget: 0.36,
    vocalTarget: 0.26,
    brightTarget: 0.48,
    fastTarget: 0.24,
    drTarget: 9.2,
    ceilingBias: 0.05,
    similarArchetype: 'Melodic electronic / bass drops (~124–162 BPM): crisp jack/split/mini-burst drops + quiet breakdowns',
    recommendedStyle: 'Jacks / splits / mini-burst mix + breathing breakdowns',
    suggestedAiTags: ['skillset/tech', 'style/generic hybrid'],
    avoidAiTags: ['style/dump'],
  },
  {
    genre: 'Artcore / Piano',
    bpmCenter: 176,
    bpmSpread: 26,
    percTarget: 0.48,
    subBassTarget: 0.22,
    vocalTarget: 0.32,
    brightTarget: 0.58,
    fastTarget: 0.28,
    drTarget: 8.5,
    ceilingBias: 0.45,
    similarArchetype: 'Artcore / fast piano (~155–205 BPM): flowing streams, melodic phrasing, dramatic calm-to-climax contrast',
    recommendedStyle: 'Flowing streams + jumpstream + expressive LN breaks',
    suggestedAiTags: ['skillset/streams', 'style/jumpstream'],
    avoidAiTags: ['style/chordjack'],
  },
  {
    genre: 'DnB / Breakbeat',
    bpmCenter: 174,
    bpmSpread: 18,
    percTarget: 0.68,
    subBassTarget: 0.38,
    vocalTarget: 0.22,
    brightTarget: 0.50,
    fastTarget: 0.34,
    drTarget: 7.0,
    ceilingBias: 0.35,
    similarArchetype: 'Drum & Bass / Breakbeat (~160–190 BPM): syncopated break bursts, agile rolls & handstream drops',
    recommendedStyle: 'Syncopated bursts + agile streams / tech',
    suggestedAiTags: ['skillset/tech', 'skillset/streams'],
    avoidAiTags: ['style/longjack'],
  },
  {
    genre: 'J-Rock / Metal',
    bpmCenter: 170,
    bpmSpread: 28,
    percTarget: 0.62,
    subBassTarget: 0.24,
    vocalTarget: 0.34,
    brightTarget: 0.56,
    fastTarget: 0.24,
    drTarget: 5.5,
    ceilingBias: 0.30,
    similarArchetype: 'J-Rock / Metal (~145–205 BPM): driving snare/guitar energy, jumpstream choruses & clean fills',
    recommendedStyle: 'Jumpstream / handstream + punchy chord accents',
    suggestedAiTags: ['style/jumpstream', 'style/handstream'],
    avoidAiTags: ['style/LN density'],
  },
  {
    genre: 'Hardcore / Speedcore',
    bpmCenter: 196,
    bpmSpread: 32,
    percTarget: 0.76,
    subBassTarget: 0.38,
    vocalTarget: 0.20,
    brightTarget: 0.62,
    fastTarget: 0.42,
    drTarget: 6.2,
    ceilingBias: 0.75,
    similarArchetype: 'Hardcore / J-Core / Speedcore (175+ BPM): relentless kicks, high-speed streams & dense chordjack drops',
    recommendedStyle: 'High-speed streams / chordjack / heavy bursts',
    suggestedAiTags: ['skillset/streams', 'style/chordjack'],
    avoidAiTags: [],
  },
  {
    genre: 'Tech / Experimental',
    bpmCenter: 148,
    bpmSpread: 36,
    percTarget: 0.58,
    subBassTarget: 0.28,
    vocalTarget: 0.28,
    brightTarget: 0.52,
    fastTarget: 0.34,
    drTarget: 10.5,
    ceilingBias: 0.15,
    similarArchetype: 'Tech / syncopated electronic (~120–175 BPM): irregular accents, triplets, splits & sharp dynamic shifts',
    recommendedStyle: 'Tech splits / triplets / controlled mini-jacks',
    suggestedAiTags: ['skillset/tech', 'style/generic hybrid'],
    avoidAiTags: ['style/dump'],
  },
];

/** Key-count capacity multiplier relative to 4K (1K–18K). */
export function keyCapacityFactor(keys: number): number {
  const k = clamp(Math.round(keys), 1, 18);
  if (k === 1) return 0.48;
  if (k === 2) return 0.68;
  if (k === 3) return 0.86;
  if (k === 4) return 1.00;
  if (k <= 7) return 1.00 + (k - 4) * 0.085; // 7K ≈ 1.255
  if (k <= 10) return 1.255 + (k - 7) * 0.065; // 10K ≈ 1.45
  return 1.45 + (k - 10) * 0.032; // 18K ≈ 1.71 (4-hand coop)
}

/** Classify musical genre/style archetype from BPM + 6-direction AudioProfile. */
export function classifySongGenre(profile: AudioProfile, bpm: number): {
  archetype: GenreArchetype;
  confidence: number;
} {
  const s = profile.summary;
  const effBpm = clamp(bpm || 140, 60, 260);
  const fastMetric = clamp(s.subdivision.fastBurst + 0.65 * s.subdivision.triplet + 0.35 * s.subdivision.quarterBeat, 0, 1);

  const scores = ARCHETYPES.map((a) => {
    const dBpm = Math.abs(effBpm - a.bpmCenter) / Math.max(12, a.bpmSpread);
    const dPerc = Math.abs(s.percussiveShare - a.percTarget) / 0.28;
    const dSub = Math.abs(s.bandShare.subBass - a.subBassTarget) / 0.22;
    const dVoc = Math.abs(s.bandShare.vocalMid - a.vocalTarget) / 0.22;
    const dBright = Math.abs(s.brightness - a.brightTarget) / 0.28;
    const dFast = Math.abs(fastMetric - a.fastTarget) / 0.26;
    const dDr = Math.abs(clamp(s.dynamicRangeDb, 2, 18) - a.drTarget) / 5.5;
    // Extra nudge for Tech / Experimental only when actual percussive/rhythmic transients are syncopated or triplet-heavy
    let techBonus = 0;
    if (a.genre === 'Tech / Experimental' && s.percussiveShare >= 0.35) {
      if (s.subdivision.triplet >= 0.26 || s.subdivision.syncopation >= 0.66) techBonus = 0.20;
    }
    const dist2 =
      1.35 * dBpm * dBpm +
      1.15 * dPerc * dPerc +
      0.55 * dSub * dSub +
      0.55 * dVoc * dVoc +
      0.45 * dBright * dBright +
      0.85 * dFast * dFast +
      0.45 * dDr * dDr;
    return Math.exp(-dist2 / 4.2) + techBonus;
  });

  let bestIdx = 0;
  let sum = 0;
  for (let i = 0; i < scores.length; i++) {
    sum += scores[i];
    if (scores[i] > scores[bestIdx]) bestIdx = i;
  }
  const conf = clamp(scores[bestIdx] / Math.max(1e-6, sum) * 2.2, 0.35, 0.96);
  return { archetype: ARCHETYPES[bestIdx], confidence: round2(conf) };
}

/** Extract a 6D normalized feature vector for a section from AudioProfile tracks. */
function sectionVector(profile: AudioProfile, sec: AudioSection): number[] {
  const N = profile.bins;
  const dur = Math.max(1, profile.durationMs);
  const i0 = clamp(Math.floor((sec.t0 / dur) * N), 0, Math.max(0, N - 1));
  const i1 = clamp(Math.ceil((sec.t1 / dur) * N), i0 + 1, N);
  const tr = profile.tracks;
  let sub = 0, low = 0, mid = 0, air = 0, perc = 0, en = 0;
  const cnt = Math.max(1, i1 - i0);
  for (let i = i0; i < i1; i++) {
    sub += tr.subBass[i] ?? 0;
    low += tr.lowMid[i] ?? 0;
    mid += tr.vocalMid[i] ?? 0;
    air += tr.highAir[i] ?? 0;
    perc += tr.percussive[i] ?? 0;
    en += tr.energy[i] ?? 0;
  }
  return [sub / cnt, low / cnt, mid / cnt, air / cnt, perc / cnt, en / cnt];
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / Math.max(1e-9, Math.sqrt(na * nb));
}

function chordCapForSection(keys: number, mood: SectionMood, maxSr: number): number {
  const k = clamp(Math.round(keys), 1, 18);
  if (k <= 1) return 1;
  if (k === 2) return mood === 'Climax' && maxSr >= 3.0 ? 2 : 1;
  if (k === 3) return mood === 'Calm' ? 1 : 2;
  if (k === 4) {
    if (mood === 'Calm') return 1;
    if (mood === 'Groove') return maxSr >= 4.2 ? 2 : 1;
    if (mood === 'Build') return 2;
    return maxSr >= 5.2 ? 3 : 2;
  }
  if (k <= 7) {
    if (mood === 'Calm') return Math.min(2, k);
    if (mood === 'Groove') return Math.min(2, k);
    if (mood === 'Build') return Math.min(3, k);
    return Math.min(maxSr >= 5.8 ? 4 : 3, k);
  }
  if (k <= 10) {
    if (mood === 'Calm') return 2;
    if (mood === 'Groove') return 3;
    if (mood === 'Build') return 3;
    return Math.min(maxSr >= 6.4 ? 5 : 4, Math.floor(k / 2) + 1);
  }
  // 11K–18K 4-hand coop: bounded per hand (<= 2 per hand in climax, <= 1 per hand in calm)
  if (mood === 'Calm') return 2;
  if (mood === 'Groove') return 3;
  if (mood === 'Build') return 4;
  return Math.min(6, Math.max(4, Math.floor(k / 3)));
}

/** Estimate realistic notes-per-second ceiling for a section given XXY SR, keys, and mood. */
function npsCapForSection(maxSr: number, keys: number, mood: SectionMood, bpm: number): number {
  // Empirical Ranked relationship: 4K 4.8★ ≈ 13–15 peak NPS, 2.5★ ≈ 5–6 NPS; multi-K holds higher NPS
  const kBoost = 1 + Math.max(0, keys - 4) * 0.09;
  const moodMul = mood === 'Calm' ? 0.62 : mood === 'Groove' ? 0.84 : mood === 'Build' ? 0.94 : 1.06;
  const raw = (1.8 + Math.pow(Math.max(0.6, maxSr), 1.38) * 1.32) * kBoost * moodMul;
  const tempoFloor = (bpm / 60) * (mood === 'Calm' ? 1.15 : 2.0);
  return round2(clamp(Math.max(tempoFloor, raw), 1.4, keys <= 4 ? 26 : 44));
}

/**
 * Estimate song-level expected difficulty ceiling, per-section difficulty ceilings,
 * and inter-section structural relationships from BPM + 6-direction AudioProfile.
 */
export function estimateSongCeiling(profile: AudioProfile, bpm: number, keys = 4): SongCeilingProfile {
  const k = clamp(Math.round(keys), 1, 18);
  const effBpm = clamp(bpm || 140, 60, 260);
  const { archetype, confidence } = classifySongGenre(profile, effBpm);
  const s = profile.summary;

  // Measure active musical energy & peak burst intensity from the timeline
  const en = profile.tracks.energy;
  const pc = profile.tracks.percussive;
  const sortedE = [...en].sort((a, b) => a - b);
  const p85Energy = sortedE[Math.floor(sortedE.length * 0.85)] ?? 0.6;
  const p50Energy = sortedE[Math.floor(sortedE.length * 0.50)] ?? 0.45;
  const sortedP = [...pc].sort((a, b) => a - b);
  const p85Perc = sortedP[Math.floor(sortedP.length * 0.85)] ?? 0.5;

  // Song-level 4K natural ceiling from BPM + rhythmic subdivision density + transient intensity + archetype
  const tempoBase = 2.05 + clamp((effBpm - 80) / 42, 0, 3.25); // 120->3.0, 150->3.7, 180->4.4, 210->5.15
  const rhythmBoost =
    s.subdivision.fastBurst * 1.45 +
    s.subdivision.triplet * 0.75 +
    s.subdivision.quarterBeat * 0.65 +
    s.subdivision.syncopation * 0.25;
  const intensityBoost = (p85Energy * 0.75 + p85Perc * 0.85) - 0.55;
  // High dynamic contrast (big quiet breakdowns) slightly lowers whole-song average SR ceiling vs relentless walls
  const contrastPenalty = clamp((s.dynamicRangeDb - 9.0) * 0.045, 0, 0.45);
  const base4kMax = clamp(
    tempoBase + rhythmBoost + intensityBoost + archetype.ceilingBias - contrastPenalty,
    2.2,
    8.2,
  );

  const recommendedMaxSr = round2(clamp(base4kMax * keyCapacityFactor(k), 1.4, 11.2));
  const recommendedMinSr = round2(clamp(recommendedMaxSr * 0.58, 1.0, recommendedMaxSr - 0.4));
  const recommendedMaxMsd = round2(rebirthToMsd(recommendedMaxSr));

  // Build inter-section relationship graph via cosine similarity of 6D section vectors
  const rawSecs = profile.sections.length
    ? profile.sections
    : [{ t0: 0, t1: profile.durationMs, mood: 'Groove' as SectionMood, energy: p50Energy, percussive: p85Perc }];
  const vecs = rawSecs.map((sec) => sectionVector(profile, sec));
  const clusterCentroids: { vec: number[]; mood: SectionMood; count: number }[] = [];
  const clusterIds: number[] = [];
  const occurrences: number[] = [];

  for (let i = 0; i < rawSecs.length; i++) {
    let matched = -1;
    let bestSim = 0;
    for (let c = 0; c < clusterCentroids.length; c++) {
      const sim = cosineSim(vecs[i], clusterCentroids[c].vec);
      const moodCompat =
        clusterCentroids[c].mood === rawSecs[i].mood ||
        (clusterCentroids[c].mood !== 'Calm' && rawSecs[i].mood !== 'Calm' && sim >= 0.95);
      if (moodCompat && sim >= 0.89 && sim > bestSim) {
        bestSim = sim;
        matched = c;
      }
    }
    if (matched >= 0) {
      clusterCentroids[matched].count++;
      clusterIds.push(matched);
      occurrences.push(clusterCentroids[matched].count);
    } else {
      clusterCentroids.push({ vec: vecs[i], mood: rawSecs[i].mood, count: 1 });
      clusterIds.push(clusterCentroids.length - 1);
      occurrences.push(1);
    }
  }

  const moodRank: Record<SectionMood, number> = { Calm: 0, Groove: 1, Build: 2, Climax: 3 };
  const letterOf = (cid: number) => String.fromCharCode(65 + (cid % 26));

  const sections: SectionCeiling[] = rawSecs.map((sec, idx) => {
    const cid = clusterIds[idx];
    const occ = occurrences[idx];
    const prev = idx > 0 ? rawSecs[idx - 1] : null;
    const prevRank = prev ? moodRank[prev.mood] : -1;
    const curRank = moodRank[sec.mood];

    let relationToPrev: SectionRelation = 'opening';
    if (prev) {
      if (prev.mood !== 'Climax' && sec.mood === 'Climax') relationToPrev = 'drop-impact';
      else if (prev.mood === 'Climax' && (sec.mood === 'Calm' || sec.mood === 'Groove')) relationToPrev = 'release-drop';
      else if (curRank > prevRank) relationToPrev = 'ramp-up';
      else if (occ > 1 && sec.mood === 'Climax') relationToPrev = 'escalate-repeat';
      else if (occ > 1) relationToPrev = 'consistent-repeat';
      else relationToPrev = 'contrast-shift';
    }

    // Controlled escalation for recurring climaxes (+8% on 2nd chorus, +12% cap) without bloating verses
    const escalation = sec.mood === 'Climax' && occ >= 2 ? Math.min(0.12, 0.08 + (occ - 2) * 0.03) : 0;

    // Base density scale per mood, modulated smoothly by section's real energy & percussive activity
    const relEnergy = clamp(sec.energy / Math.max(0.25, p85Energy), 0.15, 1.15);
    const relPerc = clamp(sec.percussive / Math.max(0.25, p85Perc), 0.15, 1.15);
    const localDrive = 0.58 * relEnergy + 0.42 * relPerc;

    let baseScale: number;
    if (sec.mood === 'Calm') {
      baseScale = clamp(0.24 + 0.24 * localDrive, 0.22, 0.48);
    } else if (sec.mood === 'Groove') {
      baseScale = clamp(0.50 + 0.24 * localDrive, 0.48, 0.76);
    } else if (sec.mood === 'Build') {
      baseScale = clamp(0.68 + 0.20 * localDrive, 0.65, 0.88);
    } else {
      baseScale = clamp(0.88 + 0.12 * localDrive + escalation, 0.86, 1.06);
    }

    // Per-section XXY SR ceiling
    const secSrRaw = recommendedMaxSr * clamp(0.32 + 0.68 * baseScale, 0.38, 1.04);
    const maxSr = round2(clamp(secSrRaw, 0.9, recommendedMaxSr * (1 + escalation * 0.35)));
    const maxMsd = round2(rebirthToMsd(maxSr));
    const maxChordSize = chordCapForSection(k, sec.mood, maxSr);
    const maxNps = npsCapForSection(maxSr, k, sec.mood, effBpm);

    const roleTag = `${sec.mood} ${letterOf(cid)}${occ}${escalation > 0 ? ` (+${Math.round(escalation * 100)}%)` : ''}`;
    return {
      index: idx,
      t0: sec.t0,
      t1: sec.t1,
      mood: sec.mood,
      label: roleTag,
      clusterId: cid,
      occurrence: occ,
      relationToPrev,
      energy: sec.energy,
      percussive: sec.percussive,
      maxSr,
      maxMsd,
      maxNps,
      maxChordSize,
      densityScale: round2(baseScale),
      escalation: round2(escalation),
    };
  });

  // Compact macro summary across distinct mood roles
  const arcParts = sections.slice(0, 5).map((sc) => `${sc.mood} ≤${sc.maxSr.toFixed(1)}★`);
  const arcSummary = arcParts.join(' → ') + (sections.length > 5 ? ` (+${sections.length - 5})` : '');

  return {
    bpm: round2(effBpm),
    keys: k,
    genre: archetype.genre,
    genreConfidence: confidence,
    similarArchetype: archetype.similarArchetype,
    recommendedStyle: archetype.recommendedStyle,
    suggestedAiTags: [...archetype.suggestedAiTags],
    avoidAiTags: [...archetype.avoidAiTags],
    recommendedMinSr,
    recommendedMaxSr,
    recommendedMaxMsd,
    sections,
    arcSummary,
  };
}

/** Sample a timeline array from AudioProfile at time `tMs`. */
function sampleTrack(track: number[], tMs: number, durationMs: number): number {
  if (!track.length) return 0.5;
  const u = clamp(tMs / Math.max(1, durationMs), 0, 1);
  const idx = Math.min(track.length - 1, Math.floor(u * track.length));
  return track[idx] ?? 0.5;
}

/**
 * Section-aware Anti-Overstuffing ("Anti-Tera") & Inter-Section Contrast Enforcer (1K–18K).
 *
 * Surgically trims ONLY excess chord bloat and over-stuffed quiet-section filler notes
 * that exceed each section's audio-justified ceiling, while preserving strong accents,
 * outer melody/bass anchors, LNs, and climax bursts.
 *
 * Works uniformly on QuickRules, SoundDriven, and Mapperatorinator V32 outputs.
 * Never touches Strict Vibe Mapping v2 (`src/vibe/*`).
 */
export function enforceSectionCeilings(
  source: Beatmap,
  profile: AudioProfile,
  opts: EnforceCeilingOptions = {},
): EnforceCeilingResult {
  const keys = clamp(Math.round(opts.keys ?? getKeys(source)), 1, 18);
  const firstRed = source.timingPoints.find((p) => p.uninherited && p.beatLength > 0);
  const bpm = opts.bpm ?? (firstRed ? 60000 / firstRed.beatLength : 140);
  const ceiling = estimateSongCeiling(profile, bpm, keys);
  const respectCeiling = opts.respectCeiling ?? true;
  const strength = clamp(opts.strength ?? 1.0, 0.5, 1.5);
  const targetStars = opts.targetStars ?? ceiling.recommendedMaxSr;

  // Ceiling guard (never double-scales below-ceiling Groove/Build/Climax sections):
  // when respectCeiling is on, each section is capped at its own natural ceiling (1.0x);
  // when off, only Calm quiet sections stay strictly capped while loud sections keep headroom.
  const quietScale = clamp(targetStars / Math.max(0.8, ceiling.recommendedMaxSr), 0.55, 1.0);
  const loudScale = respectCeiling ? 1.0 : clamp(targetStars / Math.max(0.8, ceiling.recommendedMaxSr), 1.0, 1.35);

  const map = cloneBeatmap(source);
  const beatMs = firstRed?.beatLength ?? 60000 / Math.max(60, bpm);
  const offsetMs = firstRed?.time ?? 0;

  // Group notes into rows (notes within 5 ms)
  const sorted = sortNotes(map.notes);
  interface Row { t: number; notes: Note[]; secIdx: number; energy: number; perc: number; onBeat: boolean }
  const findSecIdx = (t: number): number => {
    for (let i = 0; i < ceiling.sections.length; i++) {
      const s = ceiling.sections[i];
      if (t >= s.t0 && (t < s.t1 || i === ceiling.sections.length - 1)) return i;
    }
    return 0;
  };

  const rows: Row[] = [];
  for (const n of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(n.time - last.t) <= 5) {
      last.notes.push(n);
    } else {
      const ph = (((n.time - offsetMs) % beatMs) + beatMs) % beatMs;
      const onBeat = Math.min(ph, beatMs - ph) <= Math.max(22, beatMs * 0.08);
      rows.push({
        t: n.time,
        notes: [n],
        secIdx: findSecIdx(n.time),
        energy: sampleTrack(profile.tracks.energy, n.time, profile.durationMs),
        perc: sampleTrack(profile.tracks.percussive, n.time, profile.durationMs),
        onBeat,
      });
    }
  }

  // Record before-NPS per section
  const beforeCounts = new Array<number>(ceiling.sections.length).fill(0);
  for (const r of rows) beforeCounts[r.secIdx] += r.notes.length;

  let trimmedChords = 0;
  let thinnedQuietRows = 0;

  // Jack-aware, hand-balanced chord note picker (works for 1K..18K, 4-hand coop on 11K..18K).
  // Never blindly keeps notes[0] (which caused left-hand jack spam).
  const handCount = keys > 10 ? 4 : keys === 1 ? 1 : 2;
  const handOf = (col: number) => {
    if (handCount === 1) return 0;
    if (handCount === 2) return col < keys / 2 ? 0 : 1;
    const half = Math.floor(keys / 2);
    if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
    return (col - half) < Math.floor((keys - half) / 2) ? 2 : 3;
  };
  const handLoad = new Array<number>(handCount).fill(0);
  const colLoad = new Array<number>(keys).fill(0);
  const pickSurviving = (rNotes: Note[], cap: number, prevCols: Set<number>, nextCols: Set<number>): Note[] => {
    const chosen: Note[] = [];
    const pool = [...rNotes];
    const usedHands = new Set<number>();
    while (chosen.length < cap && pool.length) {
      let bestIdx = 0;
      let bestScore = -Infinity;
      const minLoad = Math.min(...handLoad);
      const minCol = Math.min(...colLoad);
      for (let i = 0; i < pool.length; i++) {
        const n = pool[i];
        const h = handOf(n.column);
        let sc = 0;
        if (n.endTime !== undefined) sc += 5.0; // always keep holds
        if (prevCols.has(n.column)) sc -= 4.0; // avoid creating a jack with previous row
        if (nextCols.has(n.column)) sc -= 2.5; // avoid creating a jack with next row
        if (!usedHands.has(h)) sc += 1.4; // spread surviving chord across hands
        sc -= (handLoad[h] - minLoad) * 0.25; // keep long-run hand balance even
        sc -= (colLoad[n.column] - minCol) * 0.35; // spread surviving columns cleanly across lanes
        if (sc > bestScore) { bestScore = sc; bestIdx = i; }
      }
      const pick = pool.splice(bestIdx, 1)[0];
      chosen.push(pick);
      const h = handOf(pick.column);
      usedHands.add(h);
      handLoad[h]++;
      colLoad[pick.column]++;
    }
    return chosen.sort((a, b) => a.column - b.column);
  };

  const inRange = (t: number) => !opts.range || (t >= opts.range.lo && t < opts.range.hi);

  // Pass 1: Chord-bloat ("Anti-Tera") & quiet-section chord cap enforcement
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri];
    if (!inRange(r.t)) continue;
    const sec = ceiling.sections[r.secIdx];
    if (!sec) continue;
    if (opts.calmOnly && sec.mood !== 'Calm') {
      for (const n of r.notes) handLoad[handOf(n.column)]++;
      continue;
    }
    let cap = sec.maxChordSize;
    // Right after a Climax -> Calm release transition (first 2 beats), keep it crisp & open
    if (sec.relationToPrev === 'release-drop' && r.t - sec.t0 <= beatMs * 2.2) {
      cap = 1;
    }
    // On non-climax weak frames, trim bloated 3+ chords down to singles/jumps
    const localDrive = 0.55 * r.energy + 0.45 * r.perc;
    if (sec.mood !== 'Climax' && localDrive < 0.46 && !r.onBeat) {
      cap = Math.min(cap, Math.max(1, cap - 1));
    }
    if (sec.mood === 'Calm' && localDrive < 0.34) {
      cap = 1;
    }
    if (r.notes.length > cap) {
      const prevRow = ri > 0 && r.t - rows[ri - 1].t <= 220 ? rows[ri - 1] : null;
      const nextRow = ri + 1 < rows.length && rows[ri + 1].t - r.t <= 220 ? rows[ri + 1] : null;
      const prevCols = new Set(prevRow ? prevRow.notes.map((n) => n.column) : []);
      const nextCols = new Set(nextRow ? nextRow.notes.map((n) => n.column) : []);
      trimmedChords += r.notes.length - cap;
      r.notes = pickSurviving(r.notes, cap, prevCols, nextCols);
    } else {
      for (const n of r.notes) handLoad[handOf(n.column)]++;
    }
  }

  // Pass 2: Per-section NPS budget enforcement (prevents quiet/low-energy stuffing & Tera walls)
  const keptRows: Row[] = [];
  for (let si = 0; si < ceiling.sections.length; si++) {
    const sec = ceiling.sections[si];
    const secRows = rows.filter((r) => r.secIdx === si);
    if (opts.calmOnly && sec.mood !== 'Calm') {
      for (const r of secRows) keptRows.push(r);
      continue;
    }
    const activeRows = secRows.filter((r) => inRange(r.t));
    const outsideRows = secRows.filter((r) => !inRange(r.t));
    for (const r of outsideRows) keptRows.push(r);
    const durSec = Math.max(0.5, (sec.t1 - sec.t0) / 1000);
    // Calm sections ALWAYS enforce a strict ceiling; Groove/Build/Climax enforce their natural upper ceiling
    const secBudgetMul = sec.mood === 'Calm' ? quietScale : loudScale;
    const targetNps = Math.max(1.2, (sec.maxNps * secBudgetMul) / strength);
    const maxNotesInSec = Math.max(1, Math.round(targetNps * durSec));
    let curNotes = activeRows.reduce((s, r) => s + r.notes.length, 0);

    // Only thin if meaningfully above the section's justified budget (> +15%)
    if (curNotes > maxNotesInSec * 1.15 && (sec.mood === 'Calm' || respectCeiling)) {
      // Score each row by musical importance: strong percussive/energy + on-beat + LNs stay
      const scored = activeRows.map((r, idx) => {
        const hasLn = r.notes.some((n) => n.endTime !== undefined);
        const importance =
          (r.onBeat ? 0.42 : 0) +
          (hasLn ? 0.35 : 0) +
          r.perc * 0.65 +
          r.energy * 0.45 +
          (r.notes.length > 1 ? 0.12 : 0);
        return { r, idx, importance };
      });
      // First trim remaining non-LN multi-note chords to singles using jack-free, hand-balanced selection
      if (sec.mood === 'Calm' || sec.mood === 'Groove') {
        for (const item of scored) {
          if (curNotes <= maxNotesInSec) break;
          if (item.r.notes.length > 1 && !item.r.onBeat) {
            const prevR = item.idx > 0 ? activeRows[item.idx - 1] : null;
            const nextR = item.idx + 1 < activeRows.length ? activeRows[item.idx + 1] : null;
            const prevCols = new Set(prevR && item.r.t - prevR.t <= 220 ? prevR.notes.map((n) => n.column) : []);
            const nextCols = new Set(nextR && nextR.t - item.r.t <= 220 ? nextR.notes.map((n) => n.column) : []);
            const drop = item.r.notes.length - 1;
            item.r.notes = pickSurviving(item.r.notes, 1, prevCols, nextCols);
            curNotes -= drop;
            trimmedChords += drop;
          }
        }
      }
      // Next drop weakest filler rows until within section budget
      const dropSet = new Set<number>();
      if (curNotes > maxNotesInSec) {
        const weakestFirst = [...scored].sort((a, b) => a.importance - b.importance);
        for (const item of weakestFirst) {
          if (curNotes <= maxNotesInSec) break;
          // Never wipe out a strong beat accent or LN unless severely over-budget (> 2x)
          if (item.importance >= 1.15 && curNotes <= maxNotesInSec * 1.6) continue;
          dropSet.add(item.idx);
          curNotes -= item.r.notes.length;
          thinnedQuietRows += item.r.notes.length;
        }
      }
      for (let i = 0; i < activeRows.length; i++) {
        if (!dropSet.has(i)) keptRows.push(activeRows[i]);
      }
    } else {
      for (const r of activeRows) keptRows.push(r);
    }
  }

  map.notes = sortNotes(keptRows.flatMap((r) => r.notes));

  const afterCounts = new Array<number>(ceiling.sections.length).fill(0);
  for (const r of keptRows) afterCounts[r.secIdx] += r.notes.length;
  const sectionStats = ceiling.sections.map((sec, i) => {
    const durSec = Math.max(0.5, (sec.t1 - sec.t0) / 1000);
    return {
      label: sec.label,
      mood: sec.mood,
      maxNps: sec.maxNps,
      beforeNps: round2(beforeCounts[i] / durSec),
      afterNps: round2(afterCounts[i] / durSec),
      maxChordSize: sec.maxChordSize,
    };
  });

  return {
    map,
    ceiling,
    trimmedNotes: trimmedChords + thinnedQuietRows,
    trimmedChords,
    thinnedQuietRows,
    sectionStats,
  };
}

export interface SectionAuditRow {
  index: number;
  label: string;
  mood: SectionMood;
  t0: number;
  t1: number;
  actualNps: number;
  maxNps: number;
  actualMaxChord: number;
  maxChordSize: number;
  overmapped: boolean;
  status: 'ok' | 'over-nps' | 'over-chord' | 'flat-contrast';
}

export interface SectionContrastAudit {
  ceiling: SongCeilingProfile;
  rows: SectionAuditRow[];
  overmappedCount: number;
  flatContrast: boolean;
  contrastOk: boolean;
}

/**
 * Read-only audit comparing an existing chart's actual per-section NPS & chord sizes against
 * the song's natural section ceilings and Calm-vs-Climax dynamic contrast.
 */
export function auditSectionContrast(
  map: Beatmap,
  profile: AudioProfile,
  opts: { bpm?: number; keys?: number } = {},
): SectionContrastAudit {
  const keys = clamp(Math.round(opts.keys ?? getKeys(map)), 1, 18);
  const firstRed = map.timingPoints.find((p) => p.uninherited && p.beatLength > 0);
  const bpm = opts.bpm ?? (firstRed ? 60000 / firstRed.beatLength : 140);
  const ceiling = estimateSongCeiling(profile, bpm, keys);

  const sorted = sortNotes(map.notes);
  const counts = new Array<number>(ceiling.sections.length).fill(0);
  const maxChords = new Array<number>(ceiling.sections.length).fill(0);
  const findSecIdx = (t: number) => {
    for (let i = 0; i < ceiling.sections.length; i++) {
      const s = ceiling.sections[i];
      if (t >= s.t0 && (t < s.t1 || i === ceiling.sections.length - 1)) return i;
    }
    return 0;
  };
  let curT = -Infinity;
  let curChord = 0;
  let curSec = 0;
  for (const n of sorted) {
    const si = findSecIdx(n.time);
    counts[si]++;
    if (Math.abs(n.time - curT) <= 5) {
      curChord++;
    } else {
      if (curChord > maxChords[curSec]) maxChords[curSec] = curChord;
      curT = n.time;
      curChord = 1;
      curSec = si;
    }
  }
  if (curChord > maxChords[curSec]) maxChords[curSec] = curChord;

  let calmNpsSum = 0, calmCnt = 0;
  let climaxNpsSum = 0, climaxCnt = 0;
  const rows: SectionAuditRow[] = ceiling.sections.map((sec, i) => {
    const durSec = Math.max(0.5, (sec.t1 - sec.t0) / 1000);
    const actualNps = round2(counts[i] / durSec);
    const actualMaxChord = maxChords[i];
    if (sec.mood === 'Calm') { calmNpsSum += actualNps; calmCnt++; }
    if (sec.mood === 'Climax') { climaxNpsSum += actualNps; climaxCnt++; }
    const overNps = actualNps > sec.maxNps * (sec.mood === 'Calm' ? 1.15 : 1.28);
    const overChord = actualMaxChord > sec.maxChordSize + (sec.mood === 'Calm' ? 0 : 1);
    const status: SectionAuditRow['status'] = overNps ? 'over-nps' : overChord ? 'over-chord' : 'ok';
    return {
      index: i,
      label: sec.label,
      mood: sec.mood,
      t0: sec.t0,
      t1: sec.t1,
      actualNps,
      maxNps: sec.maxNps,
      actualMaxChord,
      maxChordSize: sec.maxChordSize,
      overmapped: overNps || overChord,
      status,
    };
  });

  const flatContrast =
    calmCnt > 0 &&
    climaxCnt > 0 &&
    climaxNpsSum / climaxCnt >= 3.0 &&
    calmNpsSum / calmCnt >= 0.85 * (climaxNpsSum / climaxCnt);
  if (flatContrast) {
    for (const r of rows) {
      if (r.mood === 'Calm' && r.status === 'ok') {
        r.status = 'flat-contrast';
        r.overmapped = true;
      }
    }
  }
  const overmappedCount = rows.filter((r) => r.overmapped).length;
  return { ceiling, rows, overmappedCount, flatContrast, contrastOk: overmappedCount === 0 && !flatContrast };
}
