/**
 * Self-supervised pairwise trainer for the standalone Mathematical Feel-Scoring model.
 *
 * Hard independence & anti-distillation rules:
 * - Zero manual feel labels.
 * - Zero external pretrained weights; zero distillation from other mapping models.
 * - Pure random initialization from a documented seed (`--seed`, default 42).
 * - Strict train/validation split grouped by recording/song/mapper ID (zero leakage).
 *
 * Usage:
 *   npx tsx scripts/bench/train-feel-model.ts --out src/analysis/feel-params.json [--seed 42]
 *     [--charts DIR|.osu|.osz|.jsonl ...] (alias --corpus) [--osr REPLAY.osr|DIR ...]
 *     [--manifest identities.json] [--no-builtin] [--epochs 500] [--lr 0.6] [--l2 0.015]
 *
 * Grouping: charts that share a song, a recording or a mapper are one group (union-find over
 * identity keys, src/analysis/feelsplit.ts), and the whole group is either trained on or held out.
 * The run fails instead of writing parameters if any song / recording / mapper key appears on both
 * sides. `--manifest` overrides identities per file: a JSON object mapping a chart path (or
 * "path.osz:inner.osu") to { "song": ..., "recording": ..., "mapper": ... }.
 *
 * Replays (`--osr`) are matched to charts by the beatmap MD5 stored in the replay, judged per 8 s
 * window, and used two ways: windows played at >= 95% with <= 1 miss become extra positive samples,
 * and every window of a held-out chart is used to check whether the feel score tracks accuracy
 * (Spearman, and high- vs low-accuracy window pairs within one chart), reported for 4K and multi-K.
 * Without real charts or replays these sections say "not available": nothing is estimated.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { createBeatmap, getKeys, parseOsu, sortNotes, type Beatmap, type Note } from '../../src/core/beatmap';
import { rng } from '../../src/core/rng';
import {
  corruptChartForContrast,
  extractFeelFeatures,
  FEEL_FEATURE_NAMES,
  type CorruptionKind,
  type FeelModelParams,
} from '../../src/analysis/feelmodel';
import { heldOutGroups, leakFreeGroups, replayWindows, splitLeaks, spearman, type ChartIdentity } from '../../src/analysis/feelsplit';
import { parseOsr } from '../../src/tools/osr';
import { judge } from '../../src/tools/judge';

interface CleanSample {
  id: string;
  /** filled in by leakFreeGroups once every sample is loaded */
  groupId: string;
  identity: ChartIdentity;
  keys: number;
  source: string;
  map: Beatmap;
  /** MD5 of the .osu bytes (what an .osr stores), for replay matching */
  md5?: string;
}

interface Pair {
  groupId: string;
  keys: number;
  kind: CorruptionKind;
  pos: number[];
  neg: number[];
}

const CORRUPTIONS: CorruptionKind[] = [
  'column-shuffle',
  'micro-jack-inject',
  'broken-alternation',
  'staggered-ln',
  'awkward-stretch',
];

/**
 * Built-in clean biomechanical reference structures across ALL 18 key counts (1K .. 18K)
 * (single-key paced rhythm for 1K; alternation/rolls/trills/jumpstreams/handstreams/clean LNs
 * for 2K..10K; balanced 2-player 4-hand coop patterns for 11K..18K)
 * so training is 100% reproducible from scratch even without external copyrighted beatmaps.
 * Each chart gets its own distinct song/mapper `groupId` for strict held-out validation.
 */
function buildCleanMultiKReferences(): CleanSample[] {
  const out: CleanSample[] = [];
  const keyCounts = Array.from({ length: 18 }, (_, i) => i + 1);
  const bpms = [130, 155, 175, 195, 215];
  const archetypes = ['alt-stream', 'roll-stream', 'jumpstream', 'clean-ln', 'handstream', 'mixed-phrase'] as const;

  let idx = 0;
  for (const K of keyCounts) {
    const half = Math.max(1, Math.floor(K / 2));
    const leftCols = K === 1 ? [0] : Array.from({ length: half }, (_, i) => i);
    const rightCols = K === 1 ? [0] : Array.from({ length: K - half }, (_, i) => half + i);
    // For 11K..18K (4-hand coop): group columns into the 4 anatomical hands (P1-L, P1-R, P2-L, P2-R)
    const hands: number[][] =
      K <= 1
        ? [[0]]
        : K <= 10
          ? [leftCols, rightCols]
          : (() => {
              const p1L = Math.floor(half / 2);
              const k2 = K - half;
              const p2L = Math.floor(k2 / 2);
              return [
                Array.from({ length: p1L }, (_, i) => i),
                Array.from({ length: half - p1L }, (_, i) => p1L + i),
                Array.from({ length: p2L }, (_, i) => half + i),
                Array.from({ length: k2 - p2L }, (_, i) => half + p2L + i),
              ];
            })();

    for (let bi = 0; bi < bpms.length; bi++) {
      const bpm = bpms[bi];
      // 1K uses half-beat / beat pacing so clean references are physically playable on one finger
      const stepMs = K === 1 ? 60000 / bpm / 2 : 60000 / bpm / 4;
      for (const arch of archetypes) {
        idx++;
        const rand = rng(1000 + idx * 31);
        const notes: Note[] = [];
        const rows = 96;
        let t = 500;
        let lastCol = -1;
        let rollDir = 1;
        let rollPos = 0;

        for (let r = 0; r < rows; r++) {
          // Introduce natural musical phrase rhythm (occasional 1/2-beat breath every 16 rows)
          const dt = r > 0 && r % 16 === 0 ? stepMs * 2 : r % 8 === 0 && rand() < 0.35 ? stepMs * 1.5 : stepMs;
          t += dt;
          const time = Math.round(t);

          if (K === 1) {
            // 1K: clean paced single-key taps and non-overlapping rhythmic holds
            if (arch === 'clean-ln' && r % 4 === 0) {
              notes.push({ time, column: 0, endTime: Math.round(t + stepMs * 1.6) });
            } else if (arch !== 'clean-ln' || r % 4 >= 2) {
              if (r % 2 === 0 || arch === 'alt-stream' || arch === 'roll-stream') {
                notes.push({ time, column: 0 });
              }
            }
            continue;
          }

          if (arch === 'alt-stream') {
            const hand = hands[r % hands.length];
            const c = hand[Math.floor(r / hands.length) % hand.length];
            notes.push({ time, column: c });
            lastCol = c;
          } else if (arch === 'roll-stream') {
            // Smooth inward/outward staircases within playable hand spans
            const c = rollPos;
            notes.push({ time, column: c });
            rollPos += rollDir;
            if (rollPos >= K - 1) { rollPos = K - 1; rollDir = -1; }
            else if (rollPos <= 0) { rollPos = 0; rollDir = 1; }
            lastCol = c;
          } else if (arch === 'jumpstream') {
            // Clean stream with balanced cross-hand jumps on downbeats
            if (r % 4 === 0) {
              const hA = hands[(r / 4) % hands.length];
              const hB = hands[(r / 4 + 1) % hands.length];
              const lc = hA[(r / 4) % hA.length];
              const rc = hB[(r / 4) % hB.length];
              notes.push({ time, column: lc });
              if (rc !== lc) notes.push({ time, column: rc });
              lastCol = rc;
            } else {
              const hand = hands[r % hands.length];
              const candidates = hand.filter((c) => c !== lastCol);
              const c = candidates[(r + Math.floor(rand() * candidates.length)) % candidates.length] ?? hand[0];
              notes.push({ time, column: c });
              lastCol = c;
            }
          } else if (arch === 'clean-ln') {
            // Clean LNs held on one hand while the OPPOSITE hand plays light taps, releasing cleanly on-row
            const holdHandIdx = Math.floor(r / 8) % hands.length;
            const tapHandIdx = (holdHandIdx + 1) % hands.length;
            const holdHand = hands[holdHandIdx];
            const tapHand = hands[tapHandIdx];
            if (r % 8 === 0) {
              const hc = holdHand[holdHandIdx % 2 === 0 ? 0 : holdHand.length - 1];
              const end = Math.round(t + stepMs * 5);
              notes.push({ time, column: hc, endTime: end });
            } else if (r % 2 === 0) {
              const c = tapHand[(r / 2) % tapHand.length];
              notes.push({ time, column: c });
            }
          } else if (arch === 'handstream') {
            const chordSize = r % 4 === 0 ? Math.min(K >= 11 ? 4 : K >= 7 ? 3 : 2, K) : r % 2 === 0 ? 2 : 1;
            const chosen: number[] = [];
            for (let k = 0; k < chordSize; k++) {
              const hand = hands[(r + k) % hands.length];
              const avail = hand.filter((c) => !chosen.includes(c) && c !== lastCol);
              const pick = avail[Math.floor(rand() * avail.length)] ?? hand.find((c) => !chosen.includes(c));
              if (pick !== undefined) chosen.push(pick);
            }
            for (const c of chosen) notes.push({ time, column: c });
            lastCol = chosen[0] ?? lastCol;
          } else {
            // Mixed phrase: alternating trills, short rolls, and clean on-beat 2-note chords
            const section = Math.floor(r / 16) % 3;
            if (section === 0) {
              const a = leftCols[leftCols.length - 1], b = rightCols[0];
              notes.push({ time, column: r % 2 === 0 ? a : b });
            } else if (section === 1) {
              const hand = hands[Math.floor(r / 4) % hands.length];
              const c = hand[r % hand.length];
              notes.push({ time, column: c });
            } else {
              if (r % 2 === 0) {
                const hA = hands[Math.floor(r / 2) % hands.length];
                const hB = hands[(Math.floor(r / 2) + 1) % hands.length];
                const lc = hA[Math.floor(r / 2) % hA.length];
                const rc = hB[Math.floor(r / 2) % hB.length];
                notes.push({ time, column: lc });
                if (rc !== lc) notes.push({ time, column: rc });
              }
            }
          }
        }

        const map = createBeatmap({ keys: K, bpm, offset: 500, title: `ref-${K}k-${bpm}-${arch}`, creator: `synth-group-${bi}` });
        map.notes = sortNotes(notes);
        // Group strictly by (bpm, archetype) family so held-out validation tests unseen tempo/archetype combos
        out.push({
          id: `${K}k-${bpm}-${arch}`,
          groupId: `ref-song-${bi}-${arch}`,
          identity: { group: `ref-song-${bi}-${arch}` },
          keys: K,
          source: 'synthetic-reference',
          map,
        });
      }
    }
  }
  return out;
}

type Manifest = Record<string, ChartIdentity>;

const md5Of = (bytes: Uint8Array | string) => createHash('md5').update(bytes).digest('hex');

/** Load any local `.osu`, `.osz`, or `.jsonl` chart files passed via `--charts` / `--corpus`. */
function loadCorpusSamples(paths: string[], manifest: Manifest): CleanSample[] {
  const samples: CleanSample[] = [];
  const ingestOsu = (bytes: Uint8Array | string, id: string, hint: ChartIdentity = {}) => {
    try {
      const osuText = typeof bytes === 'string' ? bytes : strFromU8(bytes);
      const map = parseOsu(osuText);
      const K = getKeys(map);
      if (K < 2 || K > 18 || map.notes.length < 40) return;
      const md = map.metadata;
      const setId = Number(md.get('BeatmapSetID') ?? -1);
      const identity: ChartIdentity = {
        song: `${md.get('Artist') ?? ''}::${md.get('Title') ?? id}`,
        recording: setId > 0 ? `set:${setId}` : hint.recording,
        mapper: md.get('Creator') ?? hint.mapper,
        ...Object.fromEntries(Object.entries(hint).filter(([, v]) => v !== undefined && v !== '')),
        ...(manifest[id] ?? {}),
      };
      samples.push({ id, groupId: '', identity, keys: K, source: 'corpus', map, md5: md5Of(bytes) });
    } catch {
      // skip malformed chart
    }
  };

  const walk = (p: string) => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p).sort()) walk(join(p, entry));
      return;
    }
    const ext = extname(p).toLowerCase();
    if (ext === '.osu') {
      ingestOsu(new Uint8Array(readFileSync(p)), p, manifest[p]);
    } else if (ext === '.osz') {
      const z = unzipSync(readFileSync(p));
      for (const name of Object.keys(z).sort()) {
        // every difficulty in one .osz shares its recording
        if (name.toLowerCase().endsWith('.osu')) ingestOsu(z[name], `${p}:${name}`, { recording: `osz:${p}`, ...(manifest[p] ?? {}) });
      }
    } else if (ext === '.jsonl') {
      for (const [i, line] of readFileSync(p, 'utf8').split('\n').entries()) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as { content?: string; audio_hash?: string; creator_id?: number; beatmapset_id?: number };
          if (obj.content) {
            ingestOsu(obj.content, `${p}#${i}`, {
              recording: obj.audio_hash ? `audio:${obj.audio_hash}` : obj.beatmapset_id ? `set:${obj.beatmapset_id}` : undefined,
              mapper: obj.creator_id ? `id:${obj.creator_id}` : undefined,
            });
          }
        } catch {
          // skip bad jsonl row
        }
      }
    }
  };

  for (const p of paths) walk(p);
  return samples;
}

interface ReplayEvalWindow {
  chartId: string;
  keys: number;
  accuracy: number;
  features: number[];
}

/**
 * Replays matched to charts by beatmap MD5 (never by trial and error). Windows played at >= 95% with at
 * most one miss become positive samples; every judged window is kept for evaluation.
 */
function loadReplays(osrPaths: string[], charts: CleanSample[]) {
  const byMd5 = new Map<string, CleanSample>();
  for (const c of charts) if (c.md5) byMd5.set(c.md5, c);
  const positives: CleanSample[] = [];
  const evalWindows: ReplayEvalWindow[] = [];
  const stats = { files: 0, matched: 0, unmatched: 0, notMania: 0 };
  const files: string[] = [];
  const walk = (p: string) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) { for (const e of readdirSync(p).sort()) walk(join(p, e)); return; }
    if (extname(p).toLowerCase() === '.osr') files.push(p);
  };
  for (const p of osrPaths) walk(p);
  for (const osrPath of files) {
    stats.files++;
    const bytes = new Uint8Array(readFileSync(osrPath));
    let hash = '';
    try {
      // the header is readable without knowing the key count; re-parse with the chart's keys below
      hash = parseOsr(bytes, 18).beatmapHash.toLowerCase();
    } catch {
      stats.notMania++;
      continue;
    }
    const chart = byMd5.get(hash);
    if (!chart) { stats.unmatched++; continue; }
    stats.matched++;
    const rep = parseOsr(bytes, chart.keys);
    const od = Number(chart.map.difficulty.get('OverallDifficulty') ?? 8);
    const res = judge(chart.map.notes, rep.events, od);
    for (const w of replayWindows(res.results, 8000, 24)) {
      const segMap = createBeatmap({ keys: chart.keys, bpm: 120, offset: 0 });
      segMap.notes = chart.map.notes.filter((n) => n.time >= w.t0 && n.time < w.t1);
      evalWindows.push({ chartId: chart.id, keys: chart.keys, accuracy: w.accuracy, features: extractFeelFeatures(segMap).features.values });
      if (w.accuracy >= 0.95 && w.misses <= 1) {
        positives.push({
          id: `${chart.id}:osr@${w.t0}`,
          groupId: '',
          identity: chart.identity,
          keys: chart.keys,
          source: 'osr-high-acc',
          map: segMap,
        });
      }
    }
  }
  return { positives, evalWindows, stats };
}

const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
const sigmoid = (x: number) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));

function evalPairs(pairs: Pair[], weights: readonly number[]) {
  let loss = 0;
  let correct = 0;
  const posScores: number[] = [];
  const negScores: number[] = [];
  for (const p of pairs) {
    const sp = dot(weights, p.pos);
    const sn = dot(weights, p.neg);
    const d = sp - sn;
    loss += Math.log1p(Math.exp(-d));
    if (d > 0) correct++;
    posScores.push(sp);
    negScores.push(sn);
  }
  // Exact pairwise AUC (pos vs all neg)
  let aucHits = 0;
  let aucTot = 0;
  for (const sp of posScores) {
    for (const sn of negScores) {
      aucTot++;
      if (sp > sn) aucHits += 1;
      else if (sp === sn) aucHits += 0.5;
    }
  }
  return {
    loss: loss / Math.max(1, pairs.length),
    acc: correct / Math.max(1, pairs.length),
    auc: aucTot > 0 ? aucHits / aucTot : 0.5,
    meanPos: posScores.reduce((s, x) => s + x, 0) / Math.max(1, posScores.length),
    meanNeg: negScores.reduce((s, x) => s + x, 0) / Math.max(1, negScores.length),
  };
}

function main() {
  const argv = process.argv.slice(2);
  const getOpt = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const getMulti = (flag: string) => {
    const res: string[] = [];
    for (let i = 0; i < argv.length; i++) if (argv[i] === flag && argv[i + 1]) res.push(argv[i + 1]);
    return res;
  };

  const outPath = getOpt('--out') ?? 'src/analysis/feel-params.json';
  const seed = Number(getOpt('--seed') ?? 42);
  const epochs = Number(getOpt('--epochs') ?? 500);
  const lr0 = Number(getOpt('--lr') ?? 0.6);
  const l2 = Number(getOpt('--l2') ?? 0.015);
  const corpusPaths = [...getMulti('--charts'), ...getMulti('--corpus')];
  const osrPaths = getMulti('--osr');
  const manifestPath = getOpt('--manifest');
  const manifest: Manifest = manifestPath ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
  const useBuiltIn = !argv.includes('--no-builtin');

  // 1. Gather positive reference samples (built-in multi-K + optional real charts / replay windows)
  const builtIn = useBuiltIn ? buildCleanMultiKReferences() : [];
  const external = loadCorpusSamples(corpusPaths, manifest);
  const replays = loadReplays(osrPaths, external);
  const replaySegs = replays.positives;
  const allClean = [...builtIn, ...external, ...replaySegs];
  if (allClean.length < 2) throw new Error('need at least two charts (use the built-in references or pass --charts)');

  // strict song / recording / mapper grouping (built-in references keep their own fixed groups)
  const groupOf = leakFreeGroups(allClean.map((s) => s.identity));
  allClean.forEach((s, i) => { s.groupId = groupOf[i]; });

  // 2. Construct self-supervised contrastive pairs (strictly zero manual labels)
  const pairs: Pair[] = [];
  for (let si = 0; si < allClean.length; si++) {
    const s = allClean[si];
    const posF = extractFeelFeatures(s.map).features.values;
    for (let ci = 0; ci < CORRUPTIONS.length; ci++) {
      const kind = CORRUPTIONS[ci];
      // Skip corruptions that are structurally undefined at very low key counts (e.g. 2-hand stretches on 1K/2K)
      if (s.keys === 1 && kind !== 'micro-jack-inject') continue;
      if (s.keys === 2 && (kind === 'awkward-stretch' || kind === 'staggered-ln')) continue;
      const negMap = corruptChartForContrast(s.map, kind, seed * 997 + si * 31 + ci * 7);
      const negF = extractFeelFeatures(negMap).features.values;
      if (posF.every((v, k) => Math.abs(v - negF[k]) < 1e-6)) continue;
      pairs.push({ groupId: s.groupId, keys: s.keys, kind, pos: posF, neg: negF });
    }
  }

  // 3. Strict group-level split by recording/song/mapper (80% train / 20% held-out validation)
  const groups = [...new Set(pairs.map((p) => p.groupId))].sort();
  const valGroupSet = heldOutGroups(groups, seed);
  const leaks = splitLeaks(allClean.map((s) => s.identity), allClean.map((s) => valGroupSet.has(s.groupId)));
  if (leaks.length) throw new Error(`train / held-out leakage on ${leaks.length} identity keys, e.g. ${leaks.slice(0, 3).join(', ')}`);
  const groupSizes = new Map<string, number>();
  for (const s of allClean) groupSizes.set(s.groupId, (groupSizes.get(s.groupId) ?? 0) + 1);
  const largestGroupShare = Math.max(...groupSizes.values()) / allClean.length;

  const trainPairs = pairs.filter((p) => !valGroupSet.has(p.groupId));
  const valPairs = pairs.filter((p) => valGroupSet.has(p.groupId));

  // 4. Random initialization from scratch (Box-Muller Gaussian N(0, 0.05))
  const rand = rng(seed);
  const d = FEEL_FEATURE_NAMES.length;
  const weights = Array.from({ length: d }, () => {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * 0.05;
  });

  const beforeVal = evalPairs(valPairs, weights);

  // 5. Bradley-Terry pairwise logistic ranking optimization with L2 regularization
  for (let ep = 0; ep < epochs; ep++) {
    const grad = new Float64Array(d);
    for (const p of trainPairs) {
      const margin = dot(weights, p.pos) - dot(weights, p.neg);
      const err = sigmoid(-margin); // d/dw log(1 + exp(-margin)) = -err * (pos - neg)
      for (let k = 0; k < d; k++) grad[k] -= err * (p.pos[k] - p.neg[k]);
    }
    const lr = lr0 * 0.5 * (1 + Math.cos((Math.PI * ep) / epochs));
    const invN = 1 / Math.max(1, trainPairs.length);
    for (let k = 0; k < d; k++) {
      weights[k] -= lr * (grad[k] * invN + l2 * weights[k]);
    }
  }

  const afterTrain = evalPairs(trainPairs, weights);
  const afterVal = evalPairs(valPairs, weights);

  // Calibrate bias & scale purely from the held-out midpoint between positive and negative logits
  const midpoint = 0.5 * (afterVal.meanPos + afterVal.meanNeg);
  const spread = Math.max(0.5, (afterVal.meanPos - afterVal.meanNeg) / 2.2);
  const bias = -midpoint;

  const params: FeelModelParams = {
    version: 1,
    featureNames: FEEL_FEATURE_NAMES,
    bias: +bias.toFixed(4),
    weights: weights.map((w) => +w.toFixed(4)),
    scoreScale: +spread.toFixed(4),
    provenance: {
      method: 'self-supervised-pairwise-contrastive-random-init',
      seed,
      epochs,
      learningRate: lr0,
      l2Reg: l2,
      trainPairs: trainPairs.length,
      valPairs: valPairs.length,
      trainGroups: groups.length - valGroupSet.size,
      valGroups: valGroupSet.size,
      valPairwiseAccuracy: +afterVal.acc.toFixed(4),
      valAuc: +afterVal.auc.toFixed(4),
    },
  };

  writeFileSync(outPath, JSON.stringify(params, null, 2) + '\n');

  // Breakdown by key count & corruption on held-out validation
  const byKeys: Record<string, { pairs: number; acc: number }> = {};
  for (const k of [...new Set(valPairs.map((p) => p.keys))].sort((a, b) => a - b)) {
    const sub = valPairs.filter((p) => p.keys === k);
    byKeys[`${k}K`] = { pairs: sub.length, acc: +evalPairs(sub, params.weights).acc.toFixed(4) };
  }
  const byKind: Record<string, { pairs: number; acc: number }> = {};
  for (const kind of CORRUPTIONS) {
    const sub = valPairs.filter((p) => p.kind === kind);
    byKind[kind] = { pairs: sub.length, acc: +evalPairs(sub, params.weights).acc.toFixed(4) };
  }

  // 4K vs multi-K on held-out pairs, real charts only (synthetic references excluded)
  const realVal = valPairs.filter((p) => !p.groupId.startsWith('ref-song-'));
  const fam = (sub: Pair[]) => (sub.length ? { pairs: sub.length, acc: +evalPairs(sub, params.weights).acc.toFixed(4), auc: +evalPairs(sub, params.weights).auc.toFixed(4) } : 'not available');
  const realCharts = {
    note: external.length ? 'held-out real charts vs their own structure-broken versions' : 'not available: no real charts given (--charts)',
    '4K': fam(realVal.filter((p) => p.keys === 4)),
    multiK: fam(realVal.filter((p) => p.keys !== 4)),
  };

  // replay accuracy vs feel, held-out charts only (their windows were never trained on)
  const valChartIds = new Set(allClean.filter((s) => s.source === 'corpus' && valGroupSet.has(s.groupId)).map((s) => s.id));
  const replayEval = (filter: (w: ReplayEvalWindow) => boolean) => {
    const ws = replays.evalWindows.filter((w) => valChartIds.has(w.chartId) && filter(w));
    if (ws.length < 3) return 'not available';
    const logits = ws.map((w) => dot(params.weights, w.features));
    let hit = 0, tot = 0;
    const byChart = new Map<string, number[]>();
    ws.forEach((w, i) => (byChart.get(w.chartId) ?? byChart.set(w.chartId, []).get(w.chartId)!).push(i));
    for (const idx of byChart.values()) {
      for (const i of idx) for (const j of idx) {
        if (ws[i].accuracy >= 0.95 && ws[j].accuracy < 0.85) { tot++; if (logits[i] > logits[j]) hit++; else if (logits[i] === logits[j]) hit += 0.5; }
      }
    }
    return {
      windows: ws.length,
      spearmanFeelVsAccuracy: +spearman(logits, ws.map((w) => w.accuracy)).toFixed(4),
      highVsLowPairs: tot,
      highVsLowAcc: tot ? +(hit / tot).toFixed(4) : 'no high/low window pairs',
    };
  };
  const replayValidation = osrPaths.length
    ? { files: replays.stats, '4K': replayEval((w) => w.keys === 4), multiK: replayEval((w) => w.keys !== 4) }
    : 'not available: no replays given (--osr)';

  console.log(
    JSON.stringify(
      {
        outPath,
        sources: { builtIn: builtIn.length, external: external.length, replaySegs: replaySegs.length },
        groups: { total: groups.length, train: groups.length - valGroupSet.size, val: valGroupSet.size, largestGroupShare: +largestGroupShare.toFixed(4), leaks: leaks.length },
        realCharts,
        replayValidation,
        pairs: { train: trainPairs.length, val: valPairs.length },
        valBeforeRandomInit: { loss: +beforeVal.loss.toFixed(4), acc: +beforeVal.acc.toFixed(4), auc: +beforeVal.auc.toFixed(4) },
        trainAfter: { loss: +afterTrain.loss.toFixed(4), acc: +afterTrain.acc.toFixed(4), auc: +afterTrain.auc.toFixed(4) },
        valAfter: { loss: +afterVal.loss.toFixed(4), acc: +afterVal.acc.toFixed(4), auc: +afterVal.auc.toFixed(4) },
        byKeys,
        byKind,
        weights: Object.fromEntries(FEEL_FEATURE_NAMES.map((name, i) => [name, params.weights[i]])),
        bias: params.bias,
        scoreScale: params.scoreScale,
      },
      null,
      2,
    ),
  );
}

main();
