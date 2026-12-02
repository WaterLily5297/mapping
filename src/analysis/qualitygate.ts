/**
 * Multi-metric chart scores and the quality gate that picks training charts for a LoRA dataset.
 *
 * The scores are the ones `maniamap feel --batch-csv` writes (same columns, same computation):
 * Feel-Scoring, tournament / Ranked alignment, hand kinematics and flow, mod structure and audio
 * sync, Ranked similarity, and MSD / XXY SR. The gate only reads them: it keeps or drops whole
 * charts and never changes a note. Every decision carries its reasons, so a dataset says why each
 * chart is in or out.
 *
 * A threshold whose metric was not measured (audio sync without the song's audio, a column empty
 * in a precomputed CSV) fails closed: the chart cannot show it meets the bar, so it is left out,
 * with "not measured" as the reason.
 */
import type { Beatmap } from '../core/beatmap';
import { getKeys } from '../core/beatmap';
import { scoreFeel } from './feel';
import { evaluateTourneyAlignment, type TourneyAlignmentReport } from './tourneyalign';
import type { KinematicsReport } from './kinematics';
import { computeMsd, type MsdReport } from './msd';
import { auditChartMod, type ModAuditReport } from './modcheck';

export interface ChartMetrics {
  keys: number;
  notes: number;
  xxySr?: number;
  msd?: number;
  dominantSkillset?: string;
  feel: number;
  align?: number;
  band?: string;
  kinematics?: number;
  flow?: number;
  mod?: number;
  /** audio sync score; undefined when the chart was scored without its audio */
  sync?: number;
  rankedSim?: number;
}

/** the same columns as `maniamap feel --batch-csv` */
export const METRICS_CSV_HEADER = 'file,keys,notes,xxy_sr,msd,dominant_skillset,feel,align,band,kinematics,flow,mod_score,sync_score,ranked_sim';

/** metrics from already computed reports (the CLI's feel rows) */
export function metricsFrom(
  m: Beatmap,
  feel: number,
  r: { alignment?: TourneyAlignmentReport; kinematics?: KinematicsReport; msd?: MsdReport; mod?: ModAuditReport },
): ChartMetrics {
  const kin = r.alignment?.kinematics ?? r.kinematics;
  return {
    keys: getKeys(m), notes: m.notes.length, feel,
    xxySr: r.msd?.xxySr, msd: r.msd?.overall, dominantSkillset: r.msd?.dominant,
    align: r.alignment?.alignmentScore, band: r.alignment?.band,
    kinematics: kin?.kinematicsScore, flow: kin?.flowScore,
    mod: r.mod?.modScore, sync: r.mod?.syncScore ?? undefined,
    rankedSim: r.alignment?.rankedSimilarity,
  };
}

/** every gate metric of one chart; `audio` (mono PCM of its song) enables the sync score */
export function chartMetrics(m: Beatmap, audio?: { pcm: Float32Array; rate: number } | null): ChartMetrics {
  return metricsFrom(m, scoreFeel(m).score, { alignment: evaluateTourneyAlignment(m), msd: computeMsd(m), mod: auditChartMod(m, audio ?? null) });
}

const fx = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? '' : v.toFixed(d));

export function metricsCsvRow(file: string, x: ChartMetrics): string {
  return [
    JSON.stringify(file), x.keys, x.notes, fx(x.xxySr, 2), fx(x.msd, 2), x.dominantSkillset ?? '',
    fx(x.feel, 1), fx(x.align, 1), x.band ?? '', fx(x.kinematics, 1), fx(x.flow, 1), fx(x.mod, 1), fx(x.sync, 1), fx(x.rankedSim, 1),
  ].join(',');
}

/** split one CSV line, honouring double-quoted fields with "" escapes */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      // a JSON escape (\" or \\) stays as written and is decoded below; "" is a CSV-escaped quote
      if (c === '\\') { cur += c + (line[i + 1] ?? ''); i++; } else if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') quoted = false; else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * Rows of a `feel --batch-csv` file, by file key. The file column is JSON-quoted (backslashes
 * escaped); both that and plain CSV quoting are read.
 */
export function parseMetricsCsv(text: string): Map<string, ChartMetrics> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const head = csvFields(lines[0] ?? '');
  const col = (name: string) => head.indexOf(name);
  for (const need of ['file', 'feel']) if (col(need) < 0) throw new Error(`not a feel --batch-csv file: no "${need}" column`);
  const num = (f: string[], name: string) => { const i = col(name); const v = i >= 0 ? f[i]?.trim() : ''; return v ? Number(v) : undefined; };
  const out = new Map<string, ChartMetrics>();
  for (const line of lines.slice(1)) {
    const f = csvFields(line);
    let file = f[col('file')] ?? '';
    try { if (/\\/.test(file)) file = JSON.parse(`"${file}"`); } catch { /* keep as read */ }
    out.set(file, {
      keys: num(f, 'keys') ?? 0, notes: num(f, 'notes') ?? 0, xxySr: num(f, 'xxy_sr'), msd: num(f, 'msd'),
      dominantSkillset: f[col('dominant_skillset')] || undefined, feel: num(f, 'feel') ?? NaN,
      align: num(f, 'align'), band: f[col('band')] || undefined, kinematics: num(f, 'kinematics'), flow: num(f, 'flow'),
      mod: num(f, 'mod_score'), sync: num(f, 'sync_score'), rankedSim: num(f, 'ranked_sim'),
    });
  }
  return out;
}

/**
 * A chart's identity across tools: its set folder (or .osz name without the extension) and its
 * .osu file name. `feel` names charts by path ("dir/Set/x.osu") or "Set.osz:x.osu".
 */
export function chartKey(name: string): string {
  const p = name.replace(/\\/g, '/');
  const osz = /([^/]+)\.osz:(.+)$/i.exec(p);
  if (osz) return `${osz[1]}/${osz[2].split('/').pop()}`;
  const parts = p.split('/');
  return parts.slice(-2).join('/');
}

export interface QualityGate {
  minFeel?: number;
  minAlign?: number;
  minKinematics?: number;
  minFlow?: number;
  minMod?: number;
  minSync?: number;
  minRankedSim?: number;
  minMsd?: number;
  maxMsd?: number;
}

const GATE_FIELDS: [keyof QualityGate, keyof ChartMetrics, 'min' | 'max', string][] = [
  ['minFeel', 'feel', 'min', 'feel'], ['minAlign', 'align', 'min', 'alignment'], ['minKinematics', 'kinematics', 'min', 'kinematics'],
  ['minFlow', 'flow', 'min', 'flow'], ['minMod', 'mod', 'min', 'mod'], ['minSync', 'sync', 'min', 'audio sync'],
  ['minRankedSim', 'rankedSim', 'min', 'Ranked similarity'], ['minMsd', 'msd', 'min', 'MSD'], ['maxMsd', 'msd', 'max', 'MSD'],
];

export const gateActive = (g: QualityGate) => GATE_FIELDS.some(([k]) => g[k] !== undefined);

export function checkGate(x: ChartMetrics | undefined, g: QualityGate): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  for (const [k, field, dir, label] of GATE_FIELDS) {
    const bar = g[k];
    if (bar === undefined) continue;
    const v = x?.[field] as number | undefined;
    if (v === undefined || !Number.isFinite(v)) { reasons.push(`${label} not measured`); continue; }
    if (dir === 'min' && v < bar) reasons.push(`${label} ${v.toFixed(1)} < ${bar}`);
    if (dir === 'max' && v > bar) reasons.push(`${label} ${v.toFixed(1)} > ${bar}`);
  }
  return { pass: reasons.length === 0, reasons };
}

/** the gate from CLI-style options (--min-feel 70 ...); undefined entries stay off */
export function gateFromArgs(get: (name: string) => number | undefined): QualityGate {
  return {
    minFeel: get('min-feel'), minAlign: get('min-align'), minKinematics: get('min-kinematics'), minFlow: get('min-flow'),
    minMod: get('min-mod'), minSync: get('min-sync'), minRankedSim: get('min-ranked-sim'), minMsd: get('min-msd'), maxMsd: get('max-msd'),
  };
}
