/** Fit a small lane-transition ranker directly to human osu!mania Ranked charts (2K..18K). */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseOsu, getKeys } from '../../src/core/beatmap';
import { laneFeatures, laneGap, laneGeometry, laneScore, rowGeometry } from '../../src/automap/lanescore';
import { rng } from '../../src/core/rng';
import type { ApiBeatmap } from '../../src/data/fetch';

type Chart = ApiBeatmap & { audio_hash: string; rating: number };
const rawArgs = process.argv.slice(2);
const allKeysMode = rawArgs.includes('--all-keys');
const posArgs = rawArgs.filter((x) => x !== '--all-keys');
const [output, ...files] = posArgs;
if (!output || !files.length) throw new Error('usage: train-lane-model.ts [--all-keys] OUTPUT.json CHARTS.jsonl [...]');
const charts = new Map<number, Chart>();
for (const path of files) for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) if (line.trim()) {
  let b: Chart;
  try { b = JSON.parse(line) as Chart; } catch { throw new Error(`Invalid JSONL in ${path} on line ${i + 1}`); }
  const year = Number((b.approved_date ?? b.submit_date ?? '').slice(0, 4));
  if (b.mode === 3 && b.approved === 1 && b.creator_id > 0 && b.audio_hash && year >= 2014 && year <= 2026
    && b.difficultyrating >= 2.5 && b.difficultyrating <= 10 && b.rating >= 8) charts.set(b.beatmap_id, b);
}
// Hold out both the mapper and every recording they mapped in the selected corpus.
const heldMapper = (b: Chart) => b.creator_id % 5 === 0;
const heldSongs = new Set([...charts.values()].filter(heldMapper).map((b) => b.audio_hash));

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
function examples(keys: number, test: boolean) {
  const seenSongs = new Set<string>(), byMapper = new Map<number, number>(), contexts = new Map<string, Example>();
  const useTable = keys <= 10;
  const masks = useTable ? laneGeometry(keys) : null;
  const bySize: number[][] = Array.from({ length: keys + 1 }, () => []);
  if (masks) masks.forEach((row, mask) => bySize[row.size].push(mask));
  const rand = rng(42 + keys * 97 + (test ? 1 : 0));
  for (const b of [...charts.values()].sort((a, b) => a.audio_hash.localeCompare(b.audio_hash) || a.beatmap_id - b.beatmap_id)) {
    if (b.diff_size !== keys || test !== heldMapper(b) || (!test && heldSongs.has(b.audio_hash))
      || seenSongs.has(b.audio_hash) || (byMapper.get(b.creator_id) ?? 0) >= 5) continue;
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
      example.counts[candidates.indexOf(after.mask)]++;
      example.total++;
    }
  }
  const data = [...contexts.values()];
  return { data, songs: seenSongs.size, mappers: byMapper.size, rows: data.reduce((s, e) => s + e.total, 0) };
}

function evaluate(data: Example[], weights: number[], gradient?: number[]) {
  let loss = 0;
  for (const e of data) {
    const scores = e.features.map((v) => laneScore(v, weights)), max = Math.max(...scores);
    const exp = scores.map((v) => Math.exp(v - max)), sum = exp.reduce((s, v) => s + v, 0);
    const normalizer = max + Math.log(sum);
    for (let i = 0; i < e.features.length; i++) {
      loss += e.counts[i] * (normalizer - scores[i]);
      if (gradient) for (let k = 0; k < weights.length; k++) gradient[k] += (exp[i] / sum * e.total - e.counts[i]) * e.features[i][k];
    }
  }
  return loss;
}

const model: Record<number, number[]> = {};
const targetKeys = allKeysMode ? Array.from({ length: 17 }, (_, i) => i + 2) : [4, 7];
for (const keys of targetKeys) {
  const train = examples(keys, false), test = examples(keys, true);
  if (!train.rows || !test.rows) {
    if (!allKeysMode) throw new Error(`${keys}K needs both training and held-out Ranked maps`);
    continue;
  }
  const weights = laneFeatures(keys, 1, 1, 75).map(() => 0);
  const uniform = evaluate(test.data, weights) / test.rows;
  for (let i = 0; i < 120; i++) {
    const gradient = weights.map(() => 0);
    evaluate(train.data, weights, gradient);
    for (let k = 0; k < weights.length; k++) weights[k] -= 1.5 * (gradient[k] / train.rows + 0.001 * weights[k]);
  }
  model[keys] = weights.map((v) => +v.toFixed(4));
  const describe = ({ songs, mappers, rows }: typeof train) => ({ songs, mappers, rows });
  console.log(JSON.stringify({ keys, train: describe(train), heldOut: describe(test), uniform, trained: evaluate(test.data, model[keys]) / test.rows }));
}
writeFileSync(output, JSON.stringify(model) + '\n');
