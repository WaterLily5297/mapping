/** Chart report for the Generate screen (stars, difficulty curve, pattern mix, clean check). */
import { writeOsu, type Beatmap, isLN, cloneBeatmap } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import { classifyPatterns, PATTERN_INFO, type PatternType, type PatternResult } from '../analysis/patterns';
import { dirt } from '../tools/cleanliness';
import { stats } from '../tools/transforms';
import { rebirthToOfficial } from '../tools/difficultyfit';
import { analyzeShapes, shapeMixOf, type ShapeMix, type ShapeDimensions } from '../analysis/shapes';
import { feelSummary, type FeelSummary } from '../analysis/feelsummary';
import { evaluateTourneyAlignment, type TourneyAlignmentReport } from '../analysis/tourneyalign';
import { computeMsd, type MsdReport } from '../analysis/msd';

export interface Report {
  osu: string;
  stars: number;
  osuStars: number;
  curve: number[];
  notes: number;
  lns: number;
  nps: number;
  peakNps: number;
  lengthMs: number;
  keys: number;
  mix: Record<string, number>;
  /** pattern sections over time: skill group per stretch of the chart */
  timeline: { start: number; end: number; group: string; name: string; color: string }[];
  /** every pattern type in the chart, most time first: the precise names behind the skill groups */
  patterns: PatternRow[];
  category: string;
  dirt: { fastJacks: number; jacks: number; handImbalance: number; tightReleases: number; score: number };
  /** how the notes move (analysis/shapes.ts): shape mix and movement / hand / chord dimensions */
  shapes: { mix: ShapeMix; jacks: number; slow: number; dims: ShapeDimensions };
  /** co-op layout: each player's half and its stars (the whole chart's rating means nothing there) */
  stages?: { keys: number; stars: number }[];
  layout?: string;
  /** standalone Feel-Scoring of the finished chart (read-only: computed after generation, never used to pick notes) */
  feel: FeelSummary;
  /** standalone Ranked/Tourney alignment & Hand Kinematics summary (read-only) */
  alignment: {
    alignmentScore: number;
    band: TourneyAlignmentReport['band'];
    rankedSimilarity: number;
    dimensions: TourneyAlignmentReport['dimensions'];
    kinematicsScore: number;
    flowScore: number;
    hiddenAnchorCount: number;
    regimeShare: TourneyAlignmentReport['kinematics']['regimeShare'];
    flows: Pick<TourneyAlignmentReport['kinematics']['geometricFlows'], 'linearCount' | 'parabolicCount' | 'logarithmicCount' | 'parallelCount'>;
  };
  /** 7-skillset MSD rating & XXY SR summary */
  msd: MsdReport;
}

export interface PatternRow {
  type: PatternType;
  name: string;
  /** the skill group it counts toward in the pattern mix (Chordstream, Jumpstream, ...) */
  group: string;
  color: string;
  description: string;
  /** share of the chart's time and of its notes */
  time: number;
  noteShare: number;
  sections: number;
  /** longest single stretch, ms */
  longestMs: number;
  peakNps: number;
  /** the most used snap, e.g. "1/4 @ 180" */
  speed: string;
  /** anchors, minijacks, longest jack, hands, complex snaps: what stands out, as short phrases */
  details: string[];
}

/** per pattern type: how much of the chart it is and how it is played */
export function patternRows(pr: PatternResult): PatternRow[] {
  const by = new Map<PatternType, PatternResult['sections']>();
  for (const sec of pr.sections) (by.get(sec.type) ?? by.set(sec.type, []).get(sec.type)!).push(sec);
  const rows: PatternRow[] = [];
  for (const [type, secs] of by) {
    const info = PATTERN_INFO[type];
    const dur = (x: (typeof secs)[number]) => Math.max(0, x.end - x.start);
    const speedTime = new Map<string, number>();
    for (const x of secs) speedTime.set(x.speed, (speedTime.get(x.speed) ?? 0) + dur(x));
    const speed = [...speedTime.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    const anchored = secs.filter((x) => x.tags.anchors.length).length;
    const minijacks = secs.reduce((n, x) => n + x.tags.minijacks, 0);
    const longestJack = Math.max(0, ...secs.map((x) => x.tags.longestJack));
    const hands = new Set(secs.map((x) => x.tags.hands).filter(Boolean));
    const complex = secs.filter((x) => x.tags.complexSnap).length;
    const details: string[] = [];
    if (anchored) details.push(`anchored in ${anchored} of ${secs.length}`);
    if (minijacks && !['jack', 'longjack', 'chordjack'].includes(type) && info.core !== 'LN') details.push(`${minijacks} ${minijacks === 1 ? 'minijack' : 'minijacks'}`);
    if (['jack', 'longjack', 'chordjack'].includes(type) && longestJack >= 3) details.push(`jacks up to ${longestJack} in a row`);
    if (hands.size) details.push([...hands].join(' / '));
    if (complex) details.push(`${complex} with mixed snaps`);
    rows.push({
      type, name: info.name, group: info.group, color: info.color, description: info.description,
      time: pr.byTime[type] ?? 0, noteShare: pr.byNotes[type] ?? 0, sections: secs.length,
      longestMs: Math.max(...secs.map(dur)), peakNps: Math.max(...secs.map((x) => x.nps)), speed, details,
    });
  }
  return rows.filter((r) => r.time >= 0.005).sort((a, b) => b.time - a.time);
}

export function report(map: Beatmap, opts: { layout?: string } = {}): Report {
  const sr = starRating(map, { curveStep: 250 });
  const s = stats(map);
  const pr = classifyPatterns(map);
  const d = dirt(map);
  const ln = map.notes.length ? map.notes.filter(isLN).length / map.notes.length : 0;
  const al = evaluateTourneyAlignment(map);
  const gf = al.kinematics.geometricFlows;
  return {
    osu: writeOsu(map), stars: sr.stars, osuStars: rebirthToOfficial(sr.stars, ln), curve: [...sr.curve],
    notes: s.notes, lns: s.lns, nps: s.avgNps, peakNps: s.peakNps, lengthMs: s.lastTime, keys: s.keys,
    mix: pr.byGroup as Record<string, number>, category: pr.category,
    timeline: pr.sections.map((sec) => ({ start: sec.start, end: sec.end, group: PATTERN_INFO[sec.type].group, name: PATTERN_INFO[sec.type].name, color: PATTERN_INFO[sec.type].color })),
    patterns: patternRows(pr),
    dirt: { fastJacks: d.fastJacks, jacks: d.jacks, handImbalance: d.handImbalance, tightReleases: d.tightReleases, score: d.score },
    shapes: (() => { const sh = analyzeShapes(map); return { mix: shapeMixOf(sh.share), jacks: sh.share.jack, slow: sh.share.slow, dims: sh.dims }; })(),
    layout: opts.layout,
    feel: feelSummary(map),
    alignment: {
      alignmentScore: al.alignmentScore,
      band: al.band,
      rankedSimilarity: al.rankedSimilarity,
      dimensions: al.dimensions,
      kinematicsScore: al.kinematics.kinematicsScore,
      flowScore: al.kinematics.flowScore,
      hiddenAnchorCount: al.kinematics.hiddenAnchors.length,
      regimeShare: al.kinematics.regimeShare,
      flows: { linearCount: gf.linearCount, parabolicCount: gf.parabolicCount, logarithmicCount: gf.logarithmicCount, parallelCount: gf.parallelCount },
    },
    msd: computeMsd(map),
    stages: opts.layout === 'coop' ? (() => {
      const K = s.keys, half = K / 2;
      return [0, 1].map((p) => {
        const part = cloneBeatmap(map);
        part.notes = map.notes.filter((n) => (p ? n.column >= half : n.column < half)).map((n) => ({ ...n, column: n.column - p * half }));
        part.difficulty.set('CircleSize', String(half));
        return { keys: half, stars: starRating(part).stars };
      });
    })() : undefined,
  };
}

