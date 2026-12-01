/**
 * Editor timing and range edits that must stay local:
 *
 * - a detected timing is a *proposal*: it is compared with the chart's red lines (kept, moved or
 *   re-tempoed, added, removed) and only applied when the mapper accepts it. Applying replaces the
 *   red lines only: inherited (SV) points, note times and each line's meter, sample and kiai settings
 *   stay as they were unless the mapper asks for the detector's meter;
 * - a generated range is merged into the chart without touching anything outside it: existing notes
 *   outside the range and holds that cross either edge win, conflicting new notes are dropped or cut
 *   short, and no chart-wide cleanup runs.
 *
 * Nothing here depends on the key count: columns are only compared with each other.
 */
import { type Beatmap, type Note, type TimingPoint, cloneBeatmap, sortNotes, getKeys } from '../core/beatmap';

export interface ProposedLine {
  time: number;
  beatLength: number;
  /** the meter the audio suggests for this line's section (meter.ts), when it could tell */
  detectedMeter?: number;
  /** the first downbeat of the section by the audio (ms) */
  downbeat?: number;
  /** how clearly the audio chose that meter (0..1) */
  meterConfidence?: number;
  /** other readings of the pulse (half or double tempo) and how close they came; the mapper picks one */
  pulse?: { factor: number; bpm: number; gap: number }[];
  ambiguous?: boolean;
  /** the detected beat length and the chosen reading (beatLength = baseBeatLength / factor) */
  baseBeatLength?: number;
  factor?: number;
}

export type TimingDiffKind = 'keep' | 'replace' | 'add' | 'remove';
export interface TimingDiffRow {
  kind: TimingDiffKind;
  /** the chart's red line (keep, replace, remove) */
  current?: TimingPoint;
  /** the detected line (keep, replace, add) */
  proposed?: ProposedLine;
}

/** a detected line within this many ms of a chart red line is the same line (moved or re-tempoed) */
export const MATCH_MS = 100;
const SAME_MS = 1, SAME_BPM = 0.01;

const bpmOf = (beatLength: number) => 60000 / beatLength;
/** the chart's valid red lines, in time order */
export function chartRedLines(map: Beatmap): TimingPoint[] {
  return map.timingPoints.filter((p) => p.uninherited && p.beatLength > 0 && Number.isFinite(p.beatLength)).sort((a, b) => a.time - b.time);
}

/**
 * The detected lines against the chart's red lines, in time order. Each detected line is paired with
 * the nearest unpaired chart line within MATCH_MS: the same time and BPM is `keep`, otherwise
 * `replace`; unpaired detected lines are `add`, unpaired chart lines `remove`.
 */
export function diffTiming(map: Beatmap, proposed: ProposedLine[]): TimingDiffRow[] {
  const cur = chartRedLines(map);
  const used = new Set<number>();
  const rows: TimingDiffRow[] = [];
  for (const p of [...proposed].sort((a, b) => a.time - b.time)) {
    let best = -1, bestD = Infinity;
    cur.forEach((c, i) => {
      const d = Math.abs(c.time - p.time);
      if (!used.has(i) && d <= MATCH_MS && d < bestD) { best = i; bestD = d; }
    });
    if (best < 0) { rows.push({ kind: 'add', proposed: p }); continue; }
    used.add(best);
    const c = cur[best];
    const same = Math.abs(c.time - p.time) <= SAME_MS && Math.abs(bpmOf(c.beatLength) - bpmOf(p.beatLength)) <= SAME_BPM;
    rows.push({ kind: same ? 'keep' : 'replace', current: c, proposed: p });
  }
  cur.forEach((c, i) => { if (!used.has(i)) rows.push({ kind: 'remove', current: c }); });
  return rows.sort((a, b) => (a.proposed ?? a.current)!.time - (b.proposed ?? b.current)!.time);
}

export interface ApplyTimingOptions {
  /** set every applied line's meter to this (the detector's 4); otherwise the chart's meter is kept */
  meter?: number;
  /**
   * use the meter the audio suggests (detectedMeter) where there is one, and start the first red
   * line on a downbeat (the earliest at or after 0 ms: osu! extends the first line backwards, so the
   * grid does not change, only where the bar lines fall). Later lines keep their time: their place
   * is the tempo change.
   */
  detected?: boolean;
}

/** the first red line's time moved onto the bar start the audio suggests (whole bars from the downbeat) */
export function barStartTime(p: ProposedLine, meter: number): number {
  if (p.downbeat === undefined) return Math.round(p.time);
  const bar = p.beatLength * meter;
  let t = p.downbeat - Math.floor(p.downbeat / bar) * bar;
  if (t < 0) t += bar;
  return Math.round(t);
}

/**
 * The chart with its red lines replaced by the proposal. Inherited points and notes are untouched.
 * A kept or replaced line keeps its own meter, samples, volume and effects; an added line takes them
 * from the chart red line in force at its time (so an imported 3/4 stays 3/4 and kiai stays on),
 * without the omit-first-barline flag. With `meter`, all applied lines get that meter.
 */
export function applyTimingProposal(map: Beatmap, proposed: ProposedLine[], opts: ApplyTimingOptions = {}): Beatmap {
  const rows = diffTiming(map, proposed);
  const cur = chartRedLines(map);
  const inForce = (t: number) => {
    let r: TimingPoint | undefined = cur[0];
    for (const c of cur) { if (c.time <= t + 0.5) r = c; else break; }
    return r;
  };
  const reds: TimingPoint[] = [];
  let first = true;
  for (const row of rows) {
    if (!row.proposed) continue;
    const p = row.proposed;
    const src = row.current ?? inForce(p.time);
    const useDetected = opts.detected && p.detectedMeter !== undefined;
    const meter = opts.meter ?? (useDetected ? p.detectedMeter! : src?.meter ?? 4);
    reds.push({
      time: useDetected && first ? barStartTime(p, meter) : Math.round(p.time),
      beatLength: p.beatLength,
      meter,
      sampleSet: src?.sampleSet ?? 0,
      sampleIndex: src?.sampleIndex ?? 0,
      volume: src?.volume ?? 100,
      uninherited: true,
      effects: row.current ? row.current.effects : (src?.effects ?? 0) & ~8,
    });
    first = false;
  }
  const next = cloneBeatmap(map);
  next.timingPoints = [...map.timingPoints.filter((p) => !p.uninherited).map((p) => ({ ...p })), ...reds]
    .sort((a, b) => a.time - b.time || Number(b.uninherited) - Number(a.uninherited));
  return next;
}

/** a short text of a diff: "2 kept, 1 changed, 1 added, 0 removed" */
export function diffSummary(rows: TimingDiffRow[]): string {
  const n = (k: TimingDiffKind) => rows.filter((r) => r.kind === k).length;
  return `${n('keep')} kept, ${n('replace')} changed, ${n('add')} added, ${n('remove')} removed`;
}

// ------------------------------------------------------------------ range merge

export interface RangeMergeResult {
  map: Beatmap;
  /** chart notes replaced (they started and ended inside the range) */
  removed: number;
  /** generated notes placed */
  added: number;
  /** generated notes dropped because they hit a note that stays */
  dropped: number;
  /** generated holds cut short (at the range end, or before a note that stays) */
  shortened: number;
}

/**
 * Merge the generated notes between lo and hi (ms, inclusive) into the chart.
 *
 * Chart notes that start and end inside the range are replaced; every other chart note stays as it
 * is, including holds that start before the range or end after it. A generated note is placed only if
 * its head is free in its column (no staying note or hold at that time); a generated hold is cut back
 * to the last 1/divisor grid tick (of the chart's red line in force there) at or before hi or before the next staying note in its column, and
 * becomes a plain note if less than one step is left. With exactHolds, incompatible holds are skipped.
 * Timing points are not touched.
 */
export function mergeRange(map: Beatmap, gen: Beatmap, lo: number, hi: number, divisor = 4, opts: { keepExisting?: boolean; exactHolds?: boolean } = {}): RangeMergeResult {
  const keys = getKeys(map);
  const step = stepAt(map, divisor), floorTick = floorToGrid(map, divisor);
  const inR = (t: number) => t >= lo && t <= hi;
  // keepExisting: the chart's notes in the range stay too (new notes only fill free spots)
  const replaced = (n: Note) => !opts.keepExisting && inR(n.time) && (n.endTime === undefined || n.endTime <= hi);
  const stay = map.notes.filter((n) => !replaced(n));
  const removed = map.notes.length - stay.length;
  const byCol: Note[][] = Array.from({ length: keys }, () => []);
  for (const n of stay) if (n.column >= 0 && n.column < keys) byCol[n.column].push(n);
  /** a staying note or hold covers time t in the column */
  const covered = (col: Note[], t: number) => col.some((n) => n.time <= t && t <= (n.endTime ?? n.time));
  /** the first staying note in the column after t */
  const nextAfter = (col: Note[], t: number) => col.reduce((m, n) => (n.time > t && n.time < m ? n.time : m), Infinity);
  let added = 0, dropped = 0, shortened = 0;
  const placed: Note[] = [];
  for (const g of sortNotes(gen.notes.filter((n) => inR(n.time)).map((n) => ({ ...n })))) {
    if (g.column < 0 || g.column >= keys) { dropped++; continue; }
    const col = byCol[g.column];
    if (covered(col, g.time)) { dropped++; continue; }
    if (g.endTime !== undefined) {
      const s = step(g.time);
      // Grid-based merges reserve a full step. Instrument holds keep their measured end.
      const limit = Math.min(hi, nextAfter(col, g.time) - (opts.exactHolds ? 1 : s));
      if (g.endTime > limit) {
        if (opts.exactHolds) { dropped++; continue; }
        const end = floorTick(limit);
        if (end - g.time >= s - 0.5) g.endTime = end;
        else delete g.endTime;
        shortened++;
      }
    }
    col.push(g);
    placed.push(g);
    added++;
  }
  const next = cloneBeatmap(map);
  next.notes = sortNotes([...stay.map((n) => ({ ...n })), ...placed]);
  return { map: next, removed, added, dropped, shortened };
}

/** the snap step (ms) at time t: beat / divisor of the chart red line in force (500 / divisor without one) */
export function stepAt(map: Beatmap, divisor: number): (t: number) => number {
  const reds = chartRedLines(map);
  return (t: number) => {
    let r = reds[0];
    for (const c of reds) { if (c.time <= t + 0.5) r = c; else break; }
    return (r?.beatLength ?? 500) / divisor;
  };
}

/** the last 1/divisor grid tick at or before t, on the grid of the chart red line in force at t */
export function floorToGrid(map: Beatmap, divisor: number): (t: number) => number {
  const reds = chartRedLines(map);
  return (t: number) => {
    let r = reds[0];
    if (!r) return Math.floor(t);
    for (const c of reds) { if (c.time <= t + 0.5) r = c; else break; }
    const s = r.beatLength / divisor;
    return Math.round(r.time + Math.floor((t - r.time) / s + 1e-6) * s);
  };
}

/**
 * A whole-song result generated on its own timing ("use the chart's timing" off): the generated red
 * lines replace the chart's, and the chart's inherited (SV) points stay.
 */
export function withRedLinesOf(map: Beatmap, gen: Beatmap): TimingPoint[] {
  return [...gen.timingPoints.filter((t) => t.uninherited).map((t) => ({ ...t })), ...map.timingPoints.filter((t) => !t.uninherited).map((t) => ({ ...t }))]
    .sort((x, y) => x.time - y.time || Number(y.uninherited) - Number(x.uninherited));
}
