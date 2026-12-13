/**
 * Shape model: per measure, the music (stylefeatures.ts measureFeatures: onsets, loudness, sustain,
 * bands, tempo, stars, keys) -> the shares of shapes (analysis/shapes.ts MIX_SHAPES) a ranked mapper
 * writes there. A fixed mix per key count fits 4K badly: 4K songs differ more from one another than
 * from the average (docs/research/rules-engine.md). Softmax regression on soft targets.
 *
 *   npx tsx scripts/bench/train-shape-model.ts extract DATA_DIR --out part.json      (audio; slow)
 *   npx tsx scripts/bench/train-shape-model.ts train part1.json [part2.json ...] [--write]
 *
 * Split by beatmap set id (% 3 == 0 held out). Reports, on held-out songs, how far each song's
 * predicted mix is from its ranked chart's own mix, against the fixed ranked default.
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, detectOnsets } from '../../src/automap/analysis';
import { starRating } from '../../src/analysis/difficulty';
import { songContext, measureFeatures, FEATURE_NAMES } from '../../src/automap/stylefeatures';
import { analyzeShapes, MIX_SHAPES, type Shape } from '../../src/analysis/shapes';
import { rankedShapeDefault } from '../../src/ui/shapemix';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const mode = argv[0];
const pos = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && ['--out'].includes(all[i - 1])));

interface Sample { id: number; keys: number; stars: number; map: number; x: number[]; y: number[]; rows: number }
const C = MIX_SHAPES.length;

if (mode === 'extract') {
  const decode = (path: string) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }); const b = r.stdout as Buffer; return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice(); };
  const out: Sample[] = [];
  const seen = new Set<number>();
  let songs = 0, mapNo = 0;
  for (const dir of pos) for (const set of readdirSync(dir).sort()) {
    const id = Number(set.split(' ')[0]);
    if (!Number.isFinite(id) || seen.has(id)) continue;
    const p = join(dir, set);
    let files: string[]; try { if (!statSync(p).isDirectory()) continue; files = readdirSync(p); } catch { continue; }
    const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
    const maps = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
      .filter((m): m is Beatmap => !!m && [4, 6, 7].includes(getKeys(m)) && redLines(m).length === 1 && m.notes.length > 150 && m.notes.filter(isLN).length / m.notes.length < 0.2);
    if (!maps.length) continue;
    seen.add(id);
    let a; try { a = analyze(decode(join(p, audio)), 22050); } catch { continue; }
    const ctx = songContext(a, detectOnsets(a, 0.5));
    for (const m of maps) {
      const red = redLines(m)[0], beat = red.beatLength, bpm = 60000 / beat, stars = starRating(m).stars, K = getKeys(m);
      const sh = analyzeShapes(m);
      const per = new Map<number, number[]>();
      sh.times.forEach((t, i) => {
        const k = Math.floor((t - red.time) / (beat * 4) + 1e-6);
        const lab = sh.labels[i] === 'jack' ? 'chordjack' : sh.labels[i];
        const ci = (MIX_SHAPES as readonly Shape[]).indexOf(lab);
        if (ci < 0) return; // slow rows: not part of a mix
        const arr = per.get(k) ?? new Array(C).fill(0); arr[ci]++; per.set(k, arr);
      });
      mapNo++;
      for (const [k, counts] of per) {
        const n = counts.reduce((x, y) => x + y, 0);
        if (n < 4) continue;
        const t0 = red.time + k * beat * 4;
        out.push({ id, keys: K, stars: +stars.toFixed(2), map: mapNo, x: measureFeatures(ctx, t0, t0 + beat * 4, 4, bpm, stars, K).map((v) => +v.toFixed(5)), y: counts.map((c) => +(c / n).toFixed(4)), rows: n });
      }
    }
    if (++songs % 25 === 0) { console.log(`${songs} songs, ${out.length} measures`); writeFileSync(opt('out') ?? 'shape-part.json', JSON.stringify(out)); }
  }
  writeFileSync(opt('out') ?? 'shape-part.json', JSON.stringify(out));
  console.log(`wrote ${out.length} measures from ${songs} songs`);
} else if (mode === 'train') {
  const all: Sample[] = pos.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')) as Sample[]);
  // one copy per (song, map): parts may overlap
  const uniq = new Map<string, Sample>(); for (const s of all) uniq.set(`${s.id}|${s.map}|${s.x.join(',')}`, s);
  const samples = [...uniq.values()];
  const train = samples.filter((s) => s.id % 3 !== 0), test = samples.filter((s) => s.id % 3 === 0);
  const F = FEATURE_NAMES.length;
  // features: the style features, plus one-hot key count (4 / 6 / 7) so each key count has its own base mix
  const KEYS = [4, 6, 7];
  const feat = (s: Sample) => [...s.x, ...KEYS.map((k) => (s.keys === k ? 1 : 0))];
  const D = F + KEYS.length;
  const mean = new Array(D).fill(0), std = new Array(D).fill(0);
  for (const s of train) feat(s).forEach((v, i) => { mean[i] += v / train.length; });
  for (const s of train) feat(s).forEach((v, i) => { std[i] += (v - mean[i]) ** 2 / train.length; });
  for (let i = 0; i < D; i++) std[i] = Math.sqrt(std[i]) || 0;
  const z = (s: Sample) => feat(s).map((v, i) => (std[i] > 0 ? (v - mean[i]) / std[i] : v));
  const W = Array.from({ length: C }, () => new Array(D).fill(0));
  const softmax = (x: number[]) => { const l = W.map((w) => w.reduce((acc, v, i) => acc + v * x[i], 0)); const m = Math.max(...l); const e = l.map((v) => Math.exp(v - m)); const t = e.reduce((a, b) => a + b, 0); return e.map((v) => v / t); };
  const Xtr = train.map(z), Xte = test.map(z);
  const ce = (p: number[], y: number[]) => -y.reduce((acc, v, c) => acc + (v > 0 ? v * Math.log(Math.max(1e-9, p[c])) : 0), 0);
  // reference: the mean shares of the training measures of the same key count and star range
  const binOf = (st: number) => (st < 3 ? 0 : st < 5 ? 1 : st < 7 ? 2 : 3);
  const avgBy = new Map<string, number[]>(), nBy = new Map<string, number>();
  for (const sm of train) { const k = `${sm.keys}|${binOf(sm.stars)}`; const a = avgBy.get(k) ?? new Array(C).fill(0); sm.y.forEach((v, c) => { a[c] += v; }); avgBy.set(k, a); nBy.set(k, (nBy.get(k) ?? 0) + 1); }
  for (const [k, a] of avgBy) avgBy.set(k, a.map((v) => Math.max(1e-4, v / nBy.get(k)!)));
  const refCE = (set: Sample[]) => set.reduce((acc, sm) => acc + ce(avgBy.get(`${sm.keys}|${binOf(sm.stars)}`) ?? new Array(C).fill(1 / C), sm.y), 0) / set.length;
  console.log(`reference (key count and star range average): train ${refCE(train).toFixed(4)}, held-out ${refCE(test).toFixed(4)}`);
  // Adam on mini-batches
  const lr = Number(opt('lr') ?? 0.01), l2 = 1e-5, epochs = Number(opt('epochs') ?? 15), B = 256;
  const mW = W.map((r) => r.map(() => 0)), vW = W.map((r) => r.map(() => 0));
  let step = 0;
  for (let ep = 0; ep < epochs; ep++) {
    const order = [...train.keys()].sort(() => Math.random() - 0.5);
    for (let b0 = 0; b0 < order.length; b0 += B) {
      const G = W.map((r) => r.map(() => 0));
      const batch = order.slice(b0, b0 + B);
      for (const i of batch) { const x = Xtr[i], p = softmax(x), y = train[i].y; for (let c = 0; c < C; c++) { const g = p[c] - y[c]; for (let d = 0; d < D; d++) G[c][d] += g * x[d] / batch.length; } }
      step++;
      for (let c = 0; c < C; c++) for (let d = 0; d < D; d++) {
        const g = G[c][d] + l2 * W[c][d];
        mW[c][d] = 0.9 * mW[c][d] + 0.1 * g; vW[c][d] = 0.999 * vW[c][d] + 0.001 * g * g;
        W[c][d] -= lr * (mW[c][d] / (1 - 0.9 ** step)) / (Math.sqrt(vW[c][d] / (1 - 0.999 ** step)) + 1e-8);
      }
    }
    const trCE = train.reduce((acc, sm, i) => acc + ce(softmax(Xtr[i]), sm.y), 0) / train.length;
    const teCE = test.reduce((acc, sm, i) => acc + ce(softmax(Xte[i]), sm.y), 0) / Math.max(1, test.length);
    console.log(`epoch ${ep + 1}: cross-entropy train ${trCE.toFixed(4)}, held-out ${teCE.toFixed(4)}`);
  }
  // held-out: per song and key count, the measures' mean predicted mix vs the chart's mix (row-weighted)
  const tv = (a: number[], b: number[]) => a.reduce((acc, v, i) => acc + Math.abs(v - b[i]), 0) / 2;
  const groups = new Map<string, { pred: number[]; real: number[]; rows: number; keys: number; stars: number }>();
  test.forEach((s, i) => {
    const g = groups.get(`${s.id}|${s.map}`) ?? { pred: new Array(C).fill(0), real: new Array(C).fill(0), rows: 0, keys: s.keys, stars: s.stars };
    const p = softmax(Xte[i]);
    for (let c = 0; c < C; c++) { g.pred[c] += p[c] * s.rows; g.real[c] += s.y[c] * s.rows; }
    g.rows += s.rows; groups.set(`${s.id}|${s.map}`, g);
  });
  const res: Record<number, { model: number[]; fixed: number[] }> = {};
  for (const g of groups.values()) {
    const pred = g.pred.map((v) => v / g.rows), real = g.real.map((v) => v / g.rows);
    const d = rankedShapeDefault(g.keys, g.stars);
    const fixed = d ? MIX_SHAPES.map((k) => d.mix[k]) : new Array(C).fill(1 / C);
    const r = (res[g.keys] ??= { model: [], fixed: [] });
    r.model.push(tv(pred, real)); r.fixed.push(tv(fixed, real));
  }
  const avg = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
  console.log(`\nheld-out charts: distance between the predicted song mix and the ranked chart's own mix (lower is better)`);
  for (const [k, r] of Object.entries(res)) {
    const better = r.model.filter((v, i) => v < r.fixed[i]).length;
    console.log(`  ${k}K  charts ${r.model.length}  model ${avg(r.model).toFixed(3)}  fixed ranked default ${avg(r.fixed).toFixed(3)}  (model closer on ${better})`);
  }
  if (argv.includes('--write')) {
    writeFileSync('src/automap/shapemodel.ts', `/**
 * Shape model: per measure, the music -> the shares of shapes (analysis/shapes.ts MIX_SHAPES) a ranked
 * mapper writes there. Softmax regression over the style features (stylefeatures.ts FEATURE_NAMES)
 * plus one-hot key count 4 / 6 / 7. Trained by scripts/bench/train-shape-model.ts on ${train.length}
 * measures of training songs (beatmap set id % 3 != 0).
 */
export interface ShapeModel { keys: number[]; mean: number[]; std: number[]; w: number[][] }
export const SHAPE_MODEL: ShapeModel | null = ${JSON.stringify({ keys: KEYS, mean: mean.map((v) => +v.toFixed(5)), std: std.map((v) => +v.toFixed(5)), w: W.map((r) => r.map((v) => +v.toFixed(5))) })};

/** predicted shape shares (MIX_SHAPES order) for one measure's style features, or null without a model */
export function predictShapes(x: number[], keys: number, m: ShapeModel | null = SHAPE_MODEL): number[] | null {
  if (!m) return null;
  const kk = m.keys.reduce((best, k) => (Math.abs(k - keys) < Math.abs(best - keys) ? k : best), m.keys[0]);
  const f = [...x, ...m.keys.map((k) => (k === kk ? 1 : 0))].map((v, i) => (m.std[i] > 0 ? (v - m.mean[i]) / m.std[i] : v));
  const l = m.w.map((w) => w.reduce((acc, v, i) => acc + v * (f[i] ?? 0), 0));
  const mx = Math.max(...l), e = l.map((v) => Math.exp(v - mx)), t = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / t);
}
`);
    console.log('wrote src/automap/shapemodel.ts');
  }
}
