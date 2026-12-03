/**
 * Workbench: which parameters produced a preview and what came out, side by side.
 *
 * - Every setting the generator used (engine, scope, ★ target, holds, the three weights, onset
 *   sensitivity, Sound Priority marks, voice regions, lane model, rerank), its default, whether it
 *   was changed and what it acts on.
 * - Target vs result: the ★ target against the measured stars, and the ranked playability limits
 *   for that target and key count (shortest lane repeat, shortest gap between rows, largest chord)
 *   against what the preview actually has; plus density, holds, chords and lane balance.
 *
 * Pure helpers (tested) and markup; read-only, nothing here changes notes.
 */
import { barsSvg, targetVsActualSvg, type BarRow, type TargetRow } from './svgviz';
import { limits } from '../automap/sounddriven';

export type GenEngine = 'sound' | 'instruments' | 'vibe-v1' | 'vibe-v2' | 'draft';

export interface GenParams {
  engine: GenEngine;
  keys: number;
  scope: { lo: number; hi: number };
  /** the ★ the generator was asked for (null: strict modes, which do not target stars) */
  stars: number | null;
  holds: number;
  weights: { attack: number; timbre: number; voice: number };
  sensitivity: number;
  priorityMarks: number;
  voiceRegions: number;
  learnedLanes: boolean | null;
  alignRerank: boolean;
  /** Vibe Mapping settings when a Vibe engine ran */
  vibe?: { holdMs: number; centre: string; from: string } | null;
}

export interface GenOutcome {
  name: string;
  stars: number;
  notes: readonly { time: number; endTime?: number; column: number }[];
  report: { chosen: number; directionKept: number; directionSteps: number; moved: number; dropped: number };
}

export interface Measured {
  notes: number;
  holds: number;
  holdShare: number;
  nps: number;
  peakNps: number;
  /** shortest time between two notes in one lane (ms), Infinity with < 2 notes in every lane */
  minLaneGapMs: number;
  /** shortest time between two different rows (ms) */
  minRowGapMs: number;
  maxChord: number;
  meanChord: number;
  /** share of the notes per lane */
  laneShare: number[];
  /** 1 = every lane equally used, 0 = one lane only */
  laneBalance: number;
}

export const ENGINE_LABEL: Record<GenEngine, string> = {
  sound: 'Sound-driven (the song\'s onsets)',
  instruments: 'From instruments',
  'vibe-v1': 'Vibe Mapping v1 (previous)',
  'vibe-v2': 'Strict Vibe Mapping v2',
  draft: 'Playable draft (from Strict v2)',
};

/** a row tolerance: chord rows within 2 ms count as one row */
const ROW_MS = 2;

export function measurePreview(notes: GenOutcome['notes'], keys: number, scope: { lo: number; hi: number }): Measured {
  const K = Math.max(1, keys);
  const ns = [...notes].sort((a, b) => a.time - b.time || a.column - b.column);
  const holds = ns.filter((n) => n.endTime !== undefined && n.endTime > n.time).length;
  const secs = Math.max(0.001, (scope.hi - scope.lo) / 1000);
  // lanes
  const lastInLane = new Array<number>(K).fill(NaN);
  const perLane = new Array<number>(K).fill(0);
  let minLane = Infinity;
  for (const n of ns) {
    const c = Math.max(0, Math.min(K - 1, n.column));
    perLane[c]++;
    if (!Number.isNaN(lastInLane[c])) minLane = Math.min(minLane, n.time - lastInLane[c]);
    lastInLane[c] = n.time;
  }
  // rows
  const rowStarts: number[] = [], rowSizes: number[] = [];
  for (const n of ns) {
    if (rowStarts.length && n.time - rowStarts[rowStarts.length - 1] <= ROW_MS) rowSizes[rowSizes.length - 1]++;
    else { rowStarts.push(n.time); rowSizes.push(1); }
  }
  let minRow = Infinity;
  for (let i = 1; i < rowStarts.length; i++) minRow = Math.min(minRow, rowStarts[i] - rowStarts[i - 1]);
  // 1 s peak
  let peak = 0;
  for (let i = 0, j = 0; i < ns.length; i++) { while (j < ns.length && ns[j].time < ns[i].time + 1000) j++; peak = Math.max(peak, j - i); }
  const total = ns.length;
  const laneShare = perLane.map((x) => (total ? x / total : 0));
  // normalised entropy of the lane use
  const H = laneShare.reduce((a, p) => (p > 0 ? a - p * Math.log(p) : a), 0);
  return {
    notes: total,
    holds,
    holdShare: total ? holds / total : 0,
    nps: total / secs,
    peakNps: peak,
    minLaneGapMs: minLane,
    minRowGapMs: minRow,
    maxChord: rowSizes.length ? Math.max(...rowSizes) : 0,
    meanChord: rowSizes.length ? total / rowSizes.length : 0,
    laneShare,
    laneBalance: K > 1 ? H / Math.log(K) : 1,
  };
}

export interface ParamRow { label: string; value: string; def: string; changed: boolean; acts: string; title?: string }

const f1 = (x: number) => x.toFixed(1);
const f2 = (x: number) => x.toFixed(2);
const clock = (ms: number) => { const s = Math.max(0, ms) / 1000; return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`; };

/** the settings behind a preview, with defaults and what each acts on */
export function paramRows(p: GenParams): ParamRow[] {
  const strict = p.engine === 'vibe-v1' || p.engine === 'vibe-v2' || p.engine === 'draft';
  const rows: ParamRow[] = [
    { label: 'Engine', value: ENGINE_LABEL[p.engine], def: ENGINE_LABEL.sound, changed: p.engine !== 'sound', acts: 'how notes are made' },
    { label: 'Scope', value: `${clock(p.scope.lo)}–${clock(p.scope.hi)} (${f1((p.scope.hi - p.scope.lo) / 1000)} s)`, def: '–', changed: false, acts: 'where notes are replaced' },
    { label: 'Keys', value: `${p.keys}K`, def: '–', changed: false, acts: 'lanes' },
  ];
  if (strict) {
    rows.push({ label: '★ target', value: 'not targeted', def: '–', changed: false, acts: 'Strict modes write every sound', title: 'Strict modes write every sound: the stars are a readout, not a target' });
    if (p.vibe) {
      rows.push(
        { label: 'Hold from', value: `${p.vibe.holdMs} ms`, def: '100 ms', changed: p.vibe.holdMs !== 100, acts: 'which sounds become holds' },
        { label: 'Even centre', value: p.vibe.centre, def: 'left of centre', changed: p.vibe.centre !== 'left of centre', acts: 'lane of centred sounds' },
        { label: 'Sounds from', value: p.vibe.from, def: 'the mix', changed: p.vibe.from !== 'the mix', acts: 'which audio is read' },
      );
    }
    return rows;
  }
  rows.push(
    { label: '★ target', value: p.stars === null ? '–' : f2(p.stars), def: '4.00', changed: p.stars !== null && Math.abs(p.stars - 4) > 1e-9, acts: 'how many sounds become notes; playability limits' },
    { label: 'Holds', value: f2(p.holds), def: '0.50', changed: Math.abs(p.holds - 0.5) > 1e-9, acts: `shortest sound that becomes a hold: ${Math.round(1250 - 1050 * p.holds)} ms` },
    { label: 'wA attack', value: f1(p.weights.attack), def: '1.0', changed: Math.abs(p.weights.attack - 1) > 1e-9, acts: 'how hard / how much a sound stands out' },
    { label: 'wT timbre', value: f1(p.weights.timbre), def: '1.0', changed: Math.abs(p.weights.timbre - 1) > 1e-9, acts: 'a change of the kind of sound' },
    { label: 'wV voice', value: f1(p.weights.voice), def: '1.0', changed: Math.abs(p.weights.voice - 1) > 1e-9, acts: 'pitched sounds and the singing voice' },
    { label: 'Sensitivity', value: f2(p.sensitivity), def: '0.50', changed: Math.abs(p.sensitivity - 0.5) > 1e-9, acts: 'how soft an onset may be and still count' },
    { label: 'Sound Priority', value: p.priorityMarks ? `${p.priorityMarks} mark${p.priorityMarks === 1 ? '' : 's'}` : 'none', def: 'none', changed: p.priorityMarks > 0, acts: 'inside: sounds count more, chords allowed' },
    { label: 'Voice regions', value: p.voiceRegions ? `${p.voiceRegions}` : 'none', def: 'none', changed: p.voiceRegions > 0, acts: 'where wV counts the voice' },
  );
  if (p.learnedLanes !== null) rows.push({ label: 'Ranked lanes', value: p.learnedLanes ? 'on' : 'off', def: 'on', changed: !p.learnedLanes, acts: 'lane placement (instruments)' });
  rows.push({ label: 'Align rerank', value: p.alignRerank ? 'best of 3' : 'off', def: 'off', changed: p.alignRerank, acts: 'picks among 3 weightings' });
  return rows;
}

/** target-vs-result rows for the bullet chart */
export function targetRows(p: GenParams, r: GenOutcome, m: Measured): TargetRow[] {
  const rows: TargetRow[] = [];
  if (p.stars !== null && p.engine !== 'vibe-v1' && p.engine !== 'vibe-v2' && p.engine !== 'draft') {
    rows.push({ label: '★ stars', actual: r.stars, target: p.stars, lo: p.stars - 0.1, hi: p.stars + 0.1, min: 0, max: Math.max(p.stars, r.stars) * 1.3 + 0.5, digits: 2 });
    const lim = limits(p.stars, p.keys);
    if (Number.isFinite(m.minLaneGapMs)) rows.push({ label: 'lane repeat', actual: m.minLaneGapMs, lo: lim.jackMs, min: 0, max: Math.max(lim.jackMs * 2.5, m.minLaneGapMs * 1.1), unit: ' ms', digits: 0 });
    if (Number.isFinite(m.minRowGapMs)) rows.push({ label: 'row gap', actual: m.minRowGapMs, lo: lim.rowMs, min: 0, max: Math.max(lim.rowMs * 2.5, m.minRowGapMs * 1.1), unit: ' ms', digits: 0 });
    rows.push({ label: 'largest chord', actual: m.maxChord, hi: lim.maxChord, min: 0, max: Math.max(p.keys, 1), digits: 0 });
  } else {
    rows.push({ label: '★ (readout)', actual: r.stars, min: 0, max: Math.max(1, r.stars * 1.3), digits: 2 });
  }
  return rows;
}

/** the measured shape as bars */
export function shapeBars(p: GenParams, r: GenOutcome, m: Measured): BarRow[] {
  const dirPct = r.report.directionSteps ? r.report.directionKept / r.report.directionSteps : null;
  const rows: BarRow[] = [
    { label: 'notes/s', value: m.nps, max: Math.max(m.peakNps, 1), display: f2(m.nps), title: `${m.notes} notes over the scope; busiest second ${m.peakNps}` },
    { label: 'peak 1 s', value: m.peakNps, max: Math.max(m.peakNps, 1), display: String(m.peakNps) },
    { label: 'holds', value: m.holdShare, max: 1, display: `${Math.round(m.holdShare * 100)}%`, target: p.engine === 'sound' || p.engine === 'instruments' ? p.holds : undefined, title: `${m.holds} holds; the tick is the Holds setting (0..1), not a share target` },
    { label: 'mean chord', value: m.meanChord, max: Math.max(2, m.maxChord), display: f2(m.meanChord) },
    { label: 'lane balance', value: m.laneBalance, max: 1, display: `${Math.round(m.laneBalance * 100)}%`, title: '100% = every lane equally used' },
  ];
  if (dirPct !== null) rows.push({ label: 'direction kept', value: dirPct, max: 1, display: `${Math.round(dirPct * 100)}%`, title: 'Where the sound moves up or down, the notes move the same way' });
  if (r.report.chosen) {
    rows.push({ label: 'moved lane', value: r.report.moved / r.report.chosen, max: 1, display: String(r.report.moved), tone: r.report.moved / r.report.chosen > 0.25 ? 'warn' : undefined, title: 'Notes moved off their sound\'s lane to stay playable' });
    rows.push({ label: 'left out', value: r.report.dropped / Math.max(1, r.report.chosen + r.report.dropped), max: 1, display: String(r.report.dropped), tone: r.report.dropped ? 'warn' : undefined, title: 'Sounds that got no note (no free lane, or a collision in Strict modes)' });
  }
  return rows;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function genParamsHtml(p: GenParams, r: GenOutcome): string {
  const m = measurePreview(r.notes, p.keys, p.scope);
  const rows = paramRows(p);
  const changed = rows.filter((x) => x.changed).length;
  const out: string[] = [];
  out.push(`<div class="field-head">Target vs result <span class="muted small">${esc(r.name)}</span></div>`);
  out.push(targetVsActualSvg(targetRows(p, r, m), { width: 320 }));
  out.push(barsSvg(shapeBars(p, r, m), { width: 320, labelW: 92, valueW: 46, label: 'What the preview has' }));
  if (p.keys > 1) {
    out.push(barsSvg(m.laneShare.map((v, i) => ({ label: `lane ${i + 1}`, value: v, max: Math.max(...m.laneShare, 1e-9), display: `${Math.round(v * 100)}%` })), { width: 320, rowH: p.keys > 10 ? 12 : 15, labelW: 56, valueW: 40, label: 'Notes per lane' }));
  }
  out.push(`<div class="field-head">Settings used <span class="muted small">${changed ? `${changed} changed from default` : 'all defaults'}</span></div>`);
  out.push('<div class="gp-grid">');
  for (const x of rows) out.push(`<span class="gp-k">${esc(x.label)}</span><span class="${x.changed ? 'gp-changed' : ''}"${x.title ? ` title="${esc(x.title)}"` : ''}>${esc(x.value)}${x.changed ? ` <span class="muted small">(default ${esc(x.def)})</span>` : ''}</span><span class="gp-where">${esc(x.acts)}</span>`);
  out.push('</div>');
  return out.join('');
}
