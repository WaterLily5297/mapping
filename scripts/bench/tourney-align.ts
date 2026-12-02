#!/usr/bin/env npx tsx
/**
 * Tournament / Ranked quality alignment & pairwise preference CLI benchmark.
 *
 * Usage:
 *   # Evaluate charts (.osu/.osz or directory) and optionally compare distributions against a local Ranked/Tourney mappool:
 *   npx tsx scripts/bench/tourney-align.ts --charts <dir-or-file> [--ref <ranked-or-tourney-dir>] [--json]
 *
 *   # Export ready-to-annotate 2-choice A/B pairwise tasks between two chart folders (e.g. baseline vs candidate, or gen vs ranked):
 *   npx tsx scripts/bench/tourney-align.ts --pair-a <dirA> --pair-b <dirB> --export-pairs <pairs.json>
 *
 *   # Fit calibrated Bradley-Terry tournament alignment weights from labeled A/B preference pairs:
 *   npx tsx scripts/bench/tourney-align.ts --fit-prefs <labeled-pairs.json> [--out <weights.json>]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { type Beatmap, parseOsu } from '../../src/core/beatmap';
import {
  aggregateDistributions,
  compareDistributions,
  evaluateTourneyAlignment,
  fitTourneyPreferenceWeights,
  type AlignmentWeights,
  type ChartDistribution,
  type PairwisePreferenceItem,
} from '../../src/analysis/tourneyalign';

function collectBeatmaps(target: string): { label: string; map: Beatmap }[] {
  const out: { label: string; map: Beatmap }[] = [];
  const walk = (p: string) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p).sort()) walk(join(p, name));
      return;
    }
    const ext = extname(p).toLowerCase();
    if (ext === '.osu') {
      try { out.push({ label: basename(p), map: parseOsu(readFileSync(p, 'utf8')) }); } catch { /* skip malformed */ }
    } else if (ext === '.osz') {
      try {
        for (const [name, data] of Object.entries(unzipSync(readFileSync(p)))) {
          if (!name.endsWith('.osu')) continue;
          try { out.push({ label: `${basename(p)}:${name}`, map: parseOsu(strFromU8(data)) }); } catch { /* skip */ }
        }
      } catch { /* skip */ }
    }
  };
  walk(target);
  return out;
}

function getArg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

const args = process.argv.slice(2);
const fitPrefsPath = getArg(args, '--fit-prefs');
if (fitPrefsPath) {
  const raw = JSON.parse(readFileSync(fitPrefsPath, 'utf8')) as PairwisePreferenceItem[];
  const labeled = raw.filter((p) => p.winner === 'A' || p.winner === 'B');
  const fit = fitTourneyPreferenceWeights(labeled, { seed: Number(getArg(args, '--seed') ?? 42) });
  const outPath = getArg(args, '--out');
  if (outPath) writeFileSync(outPath, JSON.stringify(fit, null, 2) + '\n');
  console.log(JSON.stringify(fit, null, 2));
  process.exit(0);
}

const pairA = getArg(args, '--pair-a');
const pairB = getArg(args, '--pair-b');
const exportPairsPath = getArg(args, '--export-pairs');
if (pairA && pairB && exportPairsPath) {
  const mapsA = collectBeatmaps(pairA);
  const mapsB = collectBeatmaps(pairB);
  const n = Math.min(mapsA.length, mapsB.length);
  const tasks = [];
  for (let i = 0; i < n; i++) {
    const repA = evaluateTourneyAlignment(mapsA[i].map);
    const repB = evaluateTourneyAlignment(mapsB[i].map);
    if (repA.keys !== repB.keys) continue;
    const toTuple = (d: typeof repA.dimensions): [number, number, number, number, number] => [
      d.ergonomicFeel, d.motifConsistency, d.visualReadability, d.dynamicContrast, d.patternGrammar,
    ];
    tasks.push({
      id: `pair-${i + 1}`,
      keys: repA.keys,
      labelA: mapsA[i].label,
      labelB: mapsB[i].label,
      dimsA: toTuple(repA.dimensions),
      dimsB: toTuple(repB.dimensions),
      winner: '', // Fill in "A" or "B" during lightweight pairwise review
      tags: [] as string[], // Optional failure tags: "hand-flow", "readability", "motif", "ln-feel", "pacing"
    });
  }
  writeFileSync(exportPairsPath, JSON.stringify(tasks, null, 2) + '\n');
  console.log(`Exported ${tasks.length} A/B pairwise comparison tasks to ${exportPairsPath}`);
  process.exit(0);
}

const chartsTarget = getArg(args, '--charts');
if (!chartsTarget) {
  console.error('Usage: tourney-align.ts --charts <dir|file> [--ref <dir|file>] [--weights <file.json>] [--json]');
  console.error('   or: tourney-align.ts --pair-a <dirA> --pair-b <dirB> --export-pairs <pairs.json>');
  console.error('   or: tourney-align.ts --fit-prefs <labeled-pairs.json> [--out <weights.json>]');
  process.exit(1);
}

const weightsPath = getArg(args, '--weights');
const weights: AlignmentWeights | undefined = weightsPath
  ? (JSON.parse(readFileSync(weightsPath, 'utf8')).weights ?? JSON.parse(readFileSync(weightsPath, 'utf8')))
  : undefined;

const charts = collectBeatmaps(chartsTarget);
const reports = charts.map(({ label, map }) => ({ label, report: evaluateTourneyAlignment(map, weights) }));

const byKey = new Map<number, ChartDistribution[]>();
for (const { report } of reports) {
  const list = byKey.get(report.keys) ?? [];
  list.push(report.distribution);
  byKey.set(report.keys, list);
}

const refTarget = getArg(args, '--ref');
const refByKey = new Map<number, ChartDistribution[]>();
if (refTarget) {
  for (const { map } of collectBeatmaps(refTarget)) {
    const rep = evaluateTourneyAlignment(map, weights);
    const list = refByKey.get(rep.keys) ?? [];
    list.push(rep.distribution);
    refByKey.set(rep.keys, list);
  }
}

const distributionAlignment: Record<string, unknown> = {};
for (const K of [...byKey.keys()].sort((a, b) => a - b)) {
  const genAgg = aggregateDistributions(byKey.get(K)!);
  const refList = refByKey.get(K);
  distributionAlignment[`${K}K`] = refList?.length
    ? { charts: byKey.get(K)!.length, refCharts: refList.length, ...compareDistributions(genAgg, aggregateDistributions(refList)) }
    : { charts: byKey.get(K)!.length, refCharts: 0, note: 'no reference Ranked/Tourney charts provided for this key count (--ref)' };
}

const summary = {
  chartsEvaluated: reports.length,
  meanAlignmentScore: reports.length ? +(reports.reduce((s, r) => s + r.report.alignmentScore, 0) / reports.length).toFixed(2) : 0,
  meanFeelScore: reports.length ? +(reports.reduce((s, r) => s + r.report.dimensions.ergonomicFeel, 0) / reports.length).toFixed(2) : 0,
  meanMotifConsistency: reports.length ? +(reports.reduce((s, r) => s + r.report.dimensions.motifConsistency, 0) / reports.length).toFixed(2) : 0,
  meanVisualReadability: reports.length ? +(reports.reduce((s, r) => s + r.report.dimensions.visualReadability, 0) / reports.length).toFixed(2) : 0,
  distributionAlignment,
  charts: reports.map(({ label, report }) => ({
    label,
    keys: report.keys,
    alignmentScore: report.alignmentScore,
    band: report.band,
    dimensions: report.dimensions,
    diagnostics: report.diagnostics,
  })),
};

console.log(JSON.stringify(summary, null, 2));
