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
import { analyze } from '../../src/automap/analysis';
import { generateFromAnalysis } from '../../src/automap/generate';
import { detectAttacks, describeAttacks } from '../../src/automap/attacks';
import { generateSoundDriven } from '../../src/automap/sounddriven';
import { buildMusicMap } from '../../src/automap/musicmap';
import { generateFromMusic } from '../../src/automap/musicchart';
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
if (args.includes('--bench-1k-18k')) {
  // Song-agnostic 16s stereo verse+chorus synthetic track (140 BPM) across all 1K..18K
  const sr = 22050, dur = 16, N = sr * dur;
  const left = new Float32Array(N), right = new Float32Array(N), mono = new Float32Array(N);
  const beat = 60 / 140;
  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const bIdx = Math.floor(t / (beat / 4));
    const bPhase = (t % (beat / 4)) / (beat / 4);
    const env = Math.exp(-bPhase * 9);
    const chorus = t >= 8 ? 1.4 : 1.0;
    const kick = bIdx % 4 === 0 ? Math.sin(2 * Math.PI * (120 * Math.exp(-bPhase * 12) + 45) * bPhase * (beat / 4)) * Math.exp(-bPhase * 14) * 0.55 * chorus : 0;
    const snare = bIdx % 8 === 4 ? ((Math.sin(i * 12.9898) * 43758.5453) % 1) * Math.exp(-bPhase * 18) * 0.35 * chorus : 0;
    const f = [261.6, 293.7, 329.6, 392.0, 440.0, 523.3, 493.9, 392.0][bIdx % 8] * (t >= 8 ? 1.25 : 1);
    const mel = Math.sin(2 * Math.PI * f * t) * env * 0.28 * chorus;
    const pan = 0.5 + 0.3 * Math.sin(t * 0.7);
    left[i] = kick + snare + mel * (1 - pan * 0.5);
    right[i] = kick + snare + mel * (0.5 + pan * 0.5);
    mono[i] = 0.5 * (left[i] + right[i]);
  }
  const analysis = analyze(mono, sr);
  const attacks = detectAttacks(mono, sr);
  describeAttacks(attacks, mono, sr, left, right);
  const music = buildMusicMap([{ instrument: 'other', source: 'mix-guess', pcm: mono, rate: sr, left, right }]);
  const timing = [{ time: 0, beatLength: 60000 / 140, meter: 4 }];
  const refTarget = getArg(args, '--ref');
  const refByKey = new Map<number, ChartDistribution[]>();
  if (refTarget) {
    for (const { map } of collectBeatmaps(refTarget)) {
      const rep = evaluateTourneyAlignment(map);
      const list = refByKey.get(rep.keys) ?? [];
      list.push(rep.distribution);
      refByKey.set(rep.keys, list);
    }
  }
  const rows = [];
  for (let K = 1; K <= 18; K++) {
    const qr = evaluateTourneyAlignment(generateFromAnalysis(analysis, { keys: K, targetStars: 3.5, bpm: 140, offset: 0, seed: 42 }));
    const sd = evaluateTourneyAlignment(generateSoundDriven(attacks, { keys: K, stars: 3.5, timing }).map);
    const mc = evaluateTourneyAlignment(generateFromMusic(music, { keys: K, stars: 3.5, timing }).map);
    const refList = refByKey.get(K);
    const refSim = refList?.length ? compareDistributions(qr.distribution, aggregateDistributions(refList)).similarity : null;
    rows.push({
      keys: `${K}K`,
      quickRules: { align: qr.alignmentScore, feel: qr.dimensions.ergonomicFeel, motif: qr.dimensions.motifConsistency, read: qr.dimensions.visualReadability },
      soundDriven: { align: sd.alignmentScore, feel: sd.dimensions.ergonomicFeel, motif: sd.dimensions.motifConsistency, read: sd.dimensions.visualReadability },
      musicChart: { align: mc.alignmentScore, feel: mc.dimensions.ergonomicFeel, motif: mc.dimensions.motifConsistency, read: mc.dimensions.visualReadability },
      ...(refSim !== null ? { refDistributionSimilarity: refSim } : {}),
    });
  }
  const avg = (sel: (r: typeof rows[number]) => number) => +(rows.reduce((s, r) => s + sel(r), 0) / rows.length).toFixed(1);
  console.log(JSON.stringify({
    mode: 'bench-1k-18k',
    averages: {
      quickRulesAlign: avg((r) => r.quickRules.align),
      quickRulesFeel: avg((r) => r.quickRules.feel),
      soundDrivenAlign: avg((r) => r.soundDriven.align),
      soundDrivenFeel: avg((r) => r.soundDriven.feel),
      musicChartAlign: avg((r) => r.musicChart.align),
      musicChartFeel: avg((r) => r.musicChart.feel),
    },
    perKey: rows,
  }, null, 2));
  process.exit(0);
}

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
