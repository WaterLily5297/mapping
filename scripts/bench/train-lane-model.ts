/** Fit a small lane-transition ranker directly to human osu!mania Ranked charts (2K..18K). */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseOsu, getKeys } from '../../src/core/beatmap';
import { laneFeatures, laneGap, laneGeometry, laneScore, rowGeometry } from '../../src/automap/lanescore';
import { rng } from '../../src/core/rng';
import type { ApiBeatmap } from '../../src/data/fetch';
import { laneCandidateWeights, LANE_FIT_SHARES, selectLaneShare, summarizePairedLaneSongs, validateLaneWeights } from './lib/lane-validation';
import type { LaneValidationFold } from './lib/lane-validation';

type Chart = ApiBeatmap & { audio_hash: string; rating: number };
const rawArgs = process.argv.slice(2);
const allKeysMode = rawArgs.includes('--all-keys');
const option = (name: string) => rawArgs.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const keysArg = option('--keys');
const baselinePath = option('--baseline');
const posArgs = rawArgs.filter((arg) => arg !== '--all-keys' && !arg.startsWith('--keys=') && !arg.startsWith('--baseline='));
const [output, ...files] = posArgs;
if (!output || !files.length) throw new Error('usage: train-lane-model.ts [--all-keys | --keys=5,9,10] [--baseline=WEIGHTS.json] OUTPUT.json CHARTS.jsonl [...]');
const charts = new Map<number, Chart>();
for (const path of files) for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) if (line.trim()) {
  let b: Chart;
  try { b = JSON.parse(line) as Chart; } catch { throw new Error(`Invalid JSONL in ${path} on line ${i + 1}`); }
  const year = Number((b.approved_date ?? b.submit_date ?? '').slice(0, 4));
  if (b.mode === 3 && b.approved === 1 && b.creator_id > 0 && b.audio_hash && year >= 2014 && year <= 2026
    && b.difficultyrating >= 2.5 && b.difficultyrating <= 10 && b.rating >= 8) charts.set(b.beatmap_id, b);
}
// Hold out both the mapper and every song group they mapped in the selected corpus.
const heldMapper = (b: Chart) => b.creator_id % 5 === 0;
const chartList = [...charts.values()].sort((a, b) => a.audio_hash.localeCompare(b.audio_hash) || a.beatmap_id - b.beatmap_id);
const songGroups = (maps: Chart[]) => new Set(maps.map((b) => b.audio_hash));
const heldCharts = chartList.filter(heldMapper);
const heldSongs = songGroups(heldCharts);
const trainCharts = chartList.filter((b) => !heldMapper(b) && !heldSongs.has(b.audio_hash));

function sampleWideCandidates(keys: number, size: number, targetMask: number, rand: () => number, maxCands = 32): number[] {
  const set = new Set<number>([targetMask]);
  // Deterministic mirror and shifted variants plus random negative masks of the same chord size
  let mirror = 0;
  for (let c = 0; c < keys; c++) if (targetMask & (1 << c)) mirror |= 1 << (keys - 1 - c);
  set.add(mirror);
  for (let tries = 0; tries < maxCands * 6 && set.size < maxCands; tries++) {
    let m = 0, picked = 0;
    while (picked < size) {
      const c = Math.floor(rand() * keys);
      if (!(m & (1 << c))) { m |= 1 << c; picked++; }
    }
    set.add(m);
  }
  return [...set];
}

interface Example { features: number[][]; counts: number[]; total: number }
function examples(keys: number, maps: Chart[], seed: number, reportSongs = false) {
  const seenSongs = new Set<string>(), byMapper = new Map<number, number>(), contexts = new Map<string, Example>();
  const scoredSongs = new Set<string>(), scoredMappers = new Set<number>();
  const perSong = new Map<string, { mapperId: number; contexts: Map<Example, Example> }>();
  const useTable = keys <= 10;
  const masks = useTable ? laneGeometry(keys) : null;
  const bySize: number[][] = Array.from({ length: keys + 1 }, () => []);
  if (masks) masks.forEach((row, mask) => bySize[row.size].push(mask));
  const rand = rng(42 + keys * 97 + seed);
  for (const b of maps) {
    if (b.diff_size !== keys || seenSongs.has(b.audio_hash) || (byMapper.get(b.creator_id) ?? 0) >= 5) continue;
    const map = parseOsu(b.content);
    if (getKeys(map) !== keys || map.notes.length < 180) continue;
    const rows: { time: number; mask: number }[] = [];
    for (const n of map.notes) {
      if (n.column < 0 || n.column >= keys) continue;
      const last = rows[rows.length - 1];
      if (last?.time === n.time) last.mask |= 1 << n.column;
      else rows.push({ time: n.time, mask: 1 << n.column });
    }
    seenSongs.add(b.audio_hash);
    byMapper.set(b.creator_id, (byMapper.get(b.creator_id) ?? 0) + 1);
    for (let i = 1; i < rows.length; i++) {
      const before = rows[i - 1], after = rows[i], ms = after.time - before.time;
      if (ms > 800 || ms <= 0) continue;
      const gap = laneGap(ms);
      const size = masks ? masks[after.mask].size : rowGeometry(keys, after.mask).size;
      if (size <= 0 || size >= keys) continue;
      const candidates = useTable ? bySize[size] : sampleWideCandidates(keys, size, after.mask, rand);
      if (candidates.length < 2) continue;
      const key = useTable ? `${before.mask}/${gap}/${size}` : `${before.mask}/${after.mask}/${gap}/${size}`;
      let example = contexts.get(key);
      if (!example) {
        example = { features: candidates.map((mask) => laneFeatures(keys, before.mask, mask, gap)), counts: new Array(candidates.length).fill(0), total: 0 };
        contexts.set(key, example);
      }
      const target = candidates.indexOf(after.mask);
      example.counts[target]++;
      example.total++;
      scoredSongs.add(b.audio_hash);
      scoredMappers.add(b.creator_id);
      if (reportSongs) {
        const song = perSong.get(b.audio_hash) ?? { mapperId: b.creator_id, contexts: new Map<Example, Example>() };
        let songExample = song.contexts.get(example);
        if (!songExample) {
          songExample = { features: example.features, counts: new Array(example.counts.length).fill(0), total: 0 };
          song.contexts.set(example, songExample);
        }
        songExample.counts[target]++;
        songExample.total++;
        perSong.set(b.audio_hash, song);
      }
    }
  }
  const data = [...contexts.values()];
  return { data, songs: seenSongs.size, mappers: byMapper.size, scoredSongs: scoredSongs.size, scoredMappers: scoredMappers.size, rows: data.reduce((s, e) => s + e.total, 0), perSong };
}

function evaluate(data: Example[], weights: number[], gradient?: number[]) {
  let loss = 0;
  for (const e of data) {
    const scores = e.features.map((v) => laneScore(v, weights)), max = Math.max(...scores);
    if (!scores.every(Number.isFinite)) throw new Error('Non-finite lane score during evaluation');
    const exp = scores.map((v) => Math.exp(v - max)), sum = exp.reduce((s, v) => s + v, 0);
    const normalizer = max + Math.log(sum);
    for (let i = 0; i < e.features.length; i++) {
      loss += e.counts[i] * (normalizer - scores[i]);
      if (gradient) for (let k = 0; k < weights.length; k++) gradient[k] += (exp[i] / sum * e.total - e.counts[i]) * e.features[i][k];
    }
  }
  if (!Number.isFinite(loss) || (gradient && !gradient.every(Number.isFinite))) throw new Error('Non-finite lane loss or gradient');
  return loss;
}

function trainWeights(train: ReturnType<typeof examples>, initial: number[]) {
  if (!train.rows) throw new Error('Lane fitting needs training transitions');
  validateLaneWeights(initial, laneFeatures(2, 1, 1, 75).length, 'initial weights');
  const weights = [...initial];
  for (let i = 0; i < 120; i++) {
    const gradient = weights.map(() => 0);
    evaluate(train.data, weights, gradient);
    for (let k = 0; k < weights.length; k++) weights[k] -= 1.5 * (gradient[k] / train.rows + 0.001 * weights[k]);
    validateLaneWeights(weights, initial.length, 'trained weights');
  }
  return weights;
}

/** Select shrinkage toward the shipped prior using only the training corpus. */
function selectShare(keys: number, prior: number[]) {
  const folds: LaneValidationFold[] = [];
  const foldOf = (chart: Chart) => Math.floor(chart.creator_id / 5) % 3;
  for (let fold = 0; fold < 3; fold++) {
    const validationCharts = trainCharts.filter((chart) => foldOf(chart) === fold);
    const validationSongs = songGroups(validationCharts);
    const train = examples(keys, trainCharts.filter((chart) => foldOf(chart) !== fold && !validationSongs.has(chart.audio_hash)), 0);
    const validation = examples(keys, validationCharts, 1);
    if (!train.rows || !validation.rows) continue;
    const fit = trainWeights(train, prior);
    folds.push({ rows: validation.rows, losses: LANE_FIT_SHARES.map((share) => evaluate(validation.data, laneCandidateWeights(prior, fit, share))) });
  }
  if (!folds.length) throw new Error(`${keys}K needs a validation fold when using baseline weights`);
  return selectLaneShare(folds);
}

const model: Record<number, number[]> = {};
const targetKeys = keysArg ? [...new Set(keysArg.split(',').map(Number))]
  : allKeysMode ? Array.from({ length: 17 }, (_, i) => i + 2) : [4, 7];
if (targetKeys.some((key) => !Number.isInteger(key) || key < 2 || key > 18)) throw new Error('Keys must be integers from 2 to 18');
const baseline = baselinePath ? JSON.parse(readFileSync(baselinePath, 'utf8')) as Record<number, number[]> : {};
if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) throw new Error('Baseline must be a JSON object of key counts to weight arrays');
for (const keys of targetKeys) {
  const train = examples(keys, trainCharts, 0), test = examples(keys, heldCharts, 1, true);
  if (!train.rows || !test.rows) {
    if (keysArg || !allKeysMode) throw new Error(`${keys}K needs both training and held-out Ranked maps`);
    continue;
  }
  const zero = laneFeatures(keys, 1, 1, 75).map(() => 0);
  const prior = baseline[keys];
  if (prior !== undefined) validateLaneWeights(prior, zero.length, `${keys}K baseline weights`);
  const validation = prior ? selectShare(keys, prior) : undefined;
  const share = validation?.selectedShare ?? 1;
  const fit = trainWeights(train, prior ?? zero);
  model[keys] = prior ? laneCandidateWeights(prior, fit, share) : fit.map((v) => +v.toFixed(4));
  const uniform = evaluate(test.data, zero) / test.rows;
  const priorNll = prior ? evaluate(test.data, prior) / test.rows : undefined;
  const fitNll = evaluate(test.data, fit) / test.rows;
  const selectedNll = evaluate(test.data, model[keys]) / test.rows;
  const perSong = [...test.perSong].map(([audioHash, song]) => {
    const data = [...song.contexts.values()], rows = data.reduce((sum, example) => sum + example.total, 0);
    return {
      audioHash, mapperId: song.mapperId, rows,
      uniformNll: evaluate(data, zero) / rows,
      priorNll: prior ? evaluate(data, prior) / rows : undefined,
      fitNll: evaluate(data, fit) / rows,
      selectedNll: evaluate(data, model[keys]) / rows,
    };
  });
  // Legacy songs/mappers count admitted charts; scored populations contributed eligible transitions.
  const describe = ({ songs, mappers, scoredSongs, scoredMappers, rows }: typeof train) => ({ songs, mappers, scoredSongs, scoredMappers, rows });
  console.log(JSON.stringify({
    keys, train: describe(train), heldOut: describe(test), uniform,
    priorNll, fitNll, selectedNll, selectedShare: share, validation, perSong,
    pairedVsPrior: prior ? summarizePairedLaneSongs(perSong.map((song) => ({ ...song, priorNll: song.priorNll! }))) : undefined,
    // Retain the old report names for scripts consuming the trainer's JSONL.
    baseline: priorNll,
    fittedShare: prior ? share : undefined,
    trained: selectedNll,
  }));
}
writeFileSync(output, JSON.stringify(model) + '\n');
