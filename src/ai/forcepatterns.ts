/**
 * Force patterns: the AI chart keeps its rhythm (row times, chord sizes, holds: what it heard in
 * the song) and gets the user's patterns. Every row's columns are placed again by the pattern engine
 * that Quick rules uses (patternize.ts) with the style and pattern mix the user set; chord sizes
 * follow the style's own rules (chordjack: at least two notes; jumpstream: beat rows inside fast
 * runs become chords; stream: chords thinned). The requested style tags are then checked with the
 * pattern classifier, so the report says whether each one is now in the chart.
 */
import { type Beatmap, type Note, cloneBeatmap, getKeys, sortNotes } from '../core/beatmap';
import { fixOverlaps } from '../tools/transforms';
import { redLineAt } from '../core/timing';
import { placeColumns, STYLES, type PlannedRow, type Style } from '../automap/patternize';
import { shapeFamilyWeights } from '../automap/generate';
import { analyzeShapes, type Shape, type ShapeMix } from '../analysis/shapes';
import { classifyPatterns } from '../analysis/patterns';
import { analyzeKinematics } from '../analysis/kinematics';
import { varyRepetition } from '../automap/repetition';

export interface PatternForce {
  /** the style to force (default: inferred from the tags, else balanced) */
  style?: Style;
  /** a pattern mix (shape shares) to force; families that fit each passage take these weights */
  mix?: Partial<ShapeMix>;
  /** requested style tags, checked afterwards (and used to infer the style) */
  tags?: string[];
  seed?: number;
  /** ask for the AI's chord sizes, not the style's thinner ones (used when thinner chords would miss the star target) */
  keepChords?: boolean;
}

export interface PatternForceReport {
  style: Style;
  rows: number;
  chordsChanged: number;
  notesBefore: number;
  notesAfter: number;
  overlapsRemoved: number;
  kinematicsBefore: number;
  kinematicsAfter: number;
  /** chord sizes were kept at least as the AI made them, because the thinner version fell short of the stars */
  keptChords?: boolean;
  /** star rating before and after forcing (set by the AI session, which knows the target) */
  stars?: { before: number; after: number; target: number };
  /** each requested tag: found in the chart before and after. A tag the classifier judges on rhythm
   *  (skillset/tech: rhythm variety and gap changes) cannot change here, because forcing keeps the
   *  AI's rhythm; for such a tag `judgedOn` is 'rhythm' and `shapes` gives the share of rows with
   *  the tag's column shapes before and after, which is what forcing does change. */
  tags: { tag: string; before: boolean; after: boolean; judgedOn?: 'rhythm'; shapes?: { before: number; after: number } }[];
}

/** the style a set of tags asks for, if any */
export function styleFromTags(tags: readonly string[] = []): Style | undefined {
  const t = new Set(tags.map((x) => x.trim()));
  if (t.has('style/chordjack') || t.has('style/longjack') || t.has('skillset/wristjack') || t.has('skillset/speedjack')) return 'chordjack';
  if (t.has('style/jumpstream') || t.has('style/handstream') || t.has('style/chordstream') || t.has('style/quadstream')) return 'jumpstream';
  if ([...t].some((x) => x.startsWith('tech/') || x === 'skillset/tech')) return 'tech';
  if ([...t].some((x) => /LN|hybrid/.test(x))) return 'ln';
  if ([...t].some((x) => x.startsWith('streams/') || x === 'skillset/streams')) return 'stream';
  return undefined;
}

const tagFound = (m: Beatmap, tag: string) => {
  const r = classifyPatterns(m);
  return r.suggestedTags.some((x) => x.tag === tag) || (r.tagScores[tag] ?? 0) >= 0.5;
};

/** tags the classifier judges on rhythm only, with the column shapes that belong to them
 *  (the same groups Studio's pattern mix uses for its AI tags) */
export const RHYTHM_JUDGED_TAGS: Readonly<Record<string, readonly Shape[]>> = {
  'skillset/tech': ['jumptrill', 'splittrill', 'bracket', 'anchor', 'chordroll'],
};

const shapeShare = (m: Beatmap, shapes: readonly Shape[]) => {
  const share = analyzeShapes(m).share;
  return +shapes.reduce((s, k) => s + (share[k] ?? 0), 0).toFixed(3);
};

function seeded(seed: number) {
  let s = (seed >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

export function forcePatterns(map: Beatmap, o: PatternForce): { map: Beatmap; report: PatternForceReport } {
  const K = getKeys(map);
  const style = o.style ?? styleFromTags(o.tags) ?? 'balanced';
  const def = STYLES[style];
  const notes = sortNotes(map.notes.map((n) => ({ ...n })));
  const rowsN: Note[][] = [];
  for (const n of notes) { const r = rowsN[rowsN.length - 1]; if (r && Math.abs(r[0].time - n.time) <= 1) r.push(n); else rowsN.push([n]); }
  const red0 = redLineAt(map, rowsN[0]?.[0].time ?? 0);
  const beatAt = (t: number) => redLineAt(map, t)?.beatLength ?? red0?.beatLength ?? 500;
  const rand = seeded(o.seed ?? 7);
  let chordsChanged = 0;
  const plan: PlannedRow[] = rowsN.map((r, i) => {
    const t = r[0].time, red = redLineAt(map, t), beat = beatAt(t);
    const beats = red ? (t - red.time) / beat : t / beat;
    const idx = Math.round(beats * 4) / 4, beatIndex = Math.floor(idx + 1e-6), beatFrac = +(idx - beatIndex).toFixed(2);
    const fast = (rowsN[i - 1] && t - rowsN[i - 1][0].time <= beat / 4 + 2) || (rowsN[i + 1] && rowsN[i + 1][0].time - t <= beat / 4 + 2);
    let size = Math.round(r.length * def.chordScale);
    if (def.minChord) size = Math.max(size, def.minChord);
    if (fast && beatFrac === 0 && size < 2 && rand() < def.fastChords) size = 2;
    if (o.keepChords) size = Math.max(size, r.length);
    size = Math.max(1, Math.min(K >= 3 ? K - 1 : K, size));
    if (size !== r.length) chordsChanged++;
    return { t, size, centroid: (r.reduce((s, n) => s + n.column, 0) / r.length + 0.5) / K, beatFrac, beatIndex };
  });
  const placed = plan.length ? placeColumns(plan, {
    keys: K, beatLen: beatAt(rowsN[0][0].time), beatAt, style: def, rand, pitchFollow: 0.5,
    ...(o.mix ? { coherent: true, shapeMix: shapeFamilyWeights(o.mix) } : {}),
  }) : [];
  const out: Note[] = [];
  // Track next note start per column so transferred holds never overlap subsequent notes on the same column
  const nextStartAt = (rowIdx: number, col: number): number => {
    for (let k = rowIdx + 1; k < rowsN.length; k++) {
      if (placed[k].includes(col)) return rowsN[k][0].time;
    }
    return Infinity;
  };
  rowsN.forEach((r, i) => {
    const holds = r.filter((n) => n.endTime !== undefined).map((n) => n.endTime!).sort((a, b) => b - a);
    const beat = beatAt(r[0].time);
    const minGap = Math.max(40, Math.round(beat / 8));
    placed[i].forEach((col, j) => {
      let endTime: number | undefined = holds[j];
      if (endTime !== undefined) {
        const limEnd = nextStartAt(i, col) - minGap;
        if (endTime > limEnd) endTime = limEnd;
        if (endTime - r[0].time < 60) endTime = undefined;
      }
      out.push({ ...r[Math.min(j, r.length - 1)], column: col, endTime });
    });
  });
  // the pattern engine replays shapes for repeated rhythms: past the second play a loop gets other lanes
  if (red0 && K >= 2) {
    const b0 = red0.beatLength;
    varyRepetition(out, { keys: K, barMs: b0 * Math.max(1, Math.round(red0.meter || 4)), offset: red0.time, jackMs: Math.max(b0 / 2 - 3, b0 / 4 + 3, 91), seed: o.seed ?? 7 });
  }
  const next = cloneBeatmap(map);
  next.notes = sortNotes(out.map((n) => (n.endTime === undefined ? (({ endTime: _e, ...x }) => x)(n) as Note : n)));
  const fixed = fixOverlaps(next);
  const tags: PatternForceReport['tags'] = (o.tags ?? []).map((tag) => {
    const shapes = RHYTHM_JUDGED_TAGS[tag];
    return {
      tag, before: tagFound(map, tag), after: tagFound(fixed, tag),
      ...(shapes ? { judgedOn: 'rhythm' as const, shapes: { before: shapeShare(map, shapes), after: shapeShare(fixed, shapes) } } : {}),
    };
  });
  return {
    map: fixed,
    report: {
      style, rows: rowsN.length, chordsChanged, ...(o.keepChords ? { keptChords: true } : {}), notesBefore: map.notes.length, notesAfter: fixed.notes.length,
      overlapsRemoved: next.notes.length - fixed.notes.length,
      kinematicsBefore: +analyzeKinematics(map).kinematicsScore.toFixed(1), kinematicsAfter: +analyzeKinematics(fixed).kinematicsScore.toFixed(1), tags,
    },
  };
}
