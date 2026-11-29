/**
 * Train the tempo family model (src/automap/tempofamily.ts) from train-tempo-model.ts caches:
 * which candidate is in the ranked BPM's octave family. Reports held-out exact / octave / other
 * picks for the shipped tempo model alone and with the family model first.
 *
 *   npx tsx scripts/bench/train-tempo-family.ts cache1.json[,cache2.json...] [--write]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { tempoScore } from '../../src/automap/analysis';
import { TEMPO_MODEL } from '../../src/automap/tempomodel';
const caches = (process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '').split(',').filter(Boolean);
type C = { bpm: number; x: number[]; y: number }; type Song = { id: number; ref: number; heuristic: number; cands: C[] };
const seen = new Set<number>(); const songs: Song[] = [];
for (const f of caches) for (const s of JSON.parse(readFileSync(f, 'utf8')) as Song[]) if (!seen.has(s.id)) { seen.add(s.id); songs.push(s); }
const train = songs.filter((s) => s.id % 3 !== 0 && s.cands.length), test = songs.filter((s) => s.id % 3 === 0 && s.cands.length);
const ratio = (b: number, r: number) => b / r; const near = (x: number, v: number) => Math.abs(x / v - 1) < 0.005;
const fam = (b: number, r: number) => [0.25, 0.5, 1, 2, 4].some((v) => near(ratio(b, r), v));
const F = train[0].cands[0].x.length;
// standardise
const all = train.flatMap((s) => s.cands.map((c) => c.x)); const mean = new Array(F).fill(0), std = new Array(F).fill(0);
for (const x of all) x.forEach((v, j) => { mean[j] += v / all.length; }); for (const x of all) x.forEach((v, j) => { std[j] += (v - mean[j]) ** 2 / all.length; });
const raw = std.map((v) => Math.sqrt(v));
for (let j = 0; j < F; j++) std[j] = raw[j] || 1;
const z = (x: number[]) => x.map((v, j) => (v - mean[j]) / std[j]);
// conditional logit with family labels (any octave of the ranked BPM counts)
const w = new Array(F).fill(0); const usable = train.filter((s) => s.cands.some((c) => fam(c.bpm, s.ref)));
for (let e = 0; e < 600; e++) {
  const g = new Array(F).fill(0);
  for (const s of usable) {
    const zs = s.cands.map((c) => z(c.x)), sc = zs.map((x) => x.reduce((a, v, j) => a + v * w[j], 0)), m = Math.max(...sc);
    const ex = sc.map((v) => Math.exp(v - m)), sum = ex.reduce((a, b) => a + b, 0), lab = s.cands.map((c) => (fam(c.bpm, s.ref) ? 1 : 0));
    const nl = lab.reduce((a, b) => a + b, 0), pl = ex.reduce((a, v, i) => a + (lab[i] ? v : 0), 0) / sum;
    zs.forEach((x, i) => { const p = ex[i] / sum; const d = p - (lab[i] ? p / pl : 0); x.forEach((v, j) => { g[j] += d * v; }); });
    void nl;
  }
  for (let j = 0; j < F; j++) w[j] -= 0.1 * (g[j] / usable.length + 1e-3 * w[j]);
}
const famScore = (c: C) => z(c.x).reduce((a, v, j) => a + v * w[j], 0);
const shipped = (s: Song) => s.cands.reduce((a, b) => (tempoScore(TEMPO_MODEL!, b.x) > tempoScore(TEMPO_MODEL!, a.x) ? b : a));
// two stages: the best family by the family model, then the shipped model's pick within that family
const twoStage = (s: Song) => { const top = s.cands.reduce((a, b) => (famScore(b) > famScore(a) ? b : a)); const inFam = s.cands.filter((c) => [0.25, 0.5, 1, 2, 4].some((v) => near(c.bpm / top.bpm, v))); return inFam.reduce((a, b) => (tempoScore(TEMPO_MODEL!, b.x) > tempoScore(TEMPO_MODEL!, a.x) ? b : a)); };
const rep = (name: string, f: (s: Song) => C) => { const k = test.map((s) => { const b = f(s).bpm; return near(b / s.ref, 1) ? 'exact' : fam(b, s.ref) ? 'octave' : 'harmful'; }); console.log(`${name.padEnd(10)} exact ${k.filter((x) => x === 'exact').length}  octave ${k.filter((x) => x === 'octave').length}  harmful (3:2, other) ${k.filter((x) => x === 'harmful').length}  of ${test.length}`); };
rep('shipped', shipped); rep('two-stage', twoStage);
if (process.argv.includes('--write')) {
  const k = (f: (s: Song) => C) => test.filter((s) => !fam(f(s).bpm, s.ref)).length;
  const note = `trained on ${usable.length} ranked songs (set id % 3 != 0), any octave of the ranked BPM counted as right; held-out ${test.length}: tempo errors other than an octave ${k(shipped)} -> ${k(twoStage)}`;
  // std 0 marks a constant feature (tempoScore then uses it raw; its weight is 0)
  const model = { w: w.map((v) => +v.toFixed(5)), mean: mean.map((v) => +v.toFixed(5)), std: raw.map((v) => +v.toFixed(5)), note };
  writeFileSync('src/automap/tempofamily.ts', `/**
 * Which octave family a song's tempo is in (scripts/bench/train-tempo-family.ts): a conditional
 * logit over the tempo candidates where any octave of the ranked BPM counts as right. A doubled or
 * halved tempo still puts notes on the right times; a 3:2 one does not, so estimateTempo picks the
 * family with this model and the BPM within it with TEMPO_MODEL.
 */
import type { TempoModel } from './tempomodel';

export const TEMPO_FAMILY_MODEL: TempoModel | null = ${JSON.stringify(model)};
`);
  console.log(`wrote src/automap/tempofamily.ts (${note})`);
}
