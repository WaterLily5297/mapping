/**
 * Fit the small drum-hit classifier (softmax regression, src/automap/drumclass.ts) on MDB Drums and
 * compare it with the rules (musicmap.ts drumHit) on held-out tracks.
 *
 *   npx tsx scripts/bench/drum-bench.ts "<MDB Drums dir>" --cache hits.json   # once
 *   npx tsx scripts/bench/train-drum-class.ts hits.json [--write] [--l2 0.01] [--balance]
 *
 * Leave-one-track-out: every track is classified by a model that never saw it (in either source:
 * its drum-only and mix versions are held out together). All tracks are by one label (Music Delta),
 * so artists cannot be kept apart. --write fits on all tracks and saves src/automap/drum-model.json.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { HITS, TARGET, type Hit } from './drumdata';
import { printReport } from './drum-bench';
import { drumFeatures, predictDrum, type DrumModel } from '../../src/automap/drumclass';
import type { DrumHit } from '../../src/automap/musicmap';

const argv = process.argv.slice(2);
const opt = (k: string, d: number) => (argv.includes(`--${k}`) ? Number(argv[argv.indexOf(`--${k}`) + 1]) : d);
const L2 = opt('l2', 0.01), BALANCE = argv.includes('--balance');

function fit(rows: Hit[]): DrumModel {
  const X = rows.map((h) => drumFeatures(h.a, h.t)), y = rows.map((h) => HITS.indexOf(TARGET[h.cls!]!)), d = X[0].length, K = HITS.length;
  const mean = Array.from({ length: d }, (_, i) => X.reduce((s, r) => s + r[i], 0) / X.length);
  const std = Array.from({ length: d }, (_, i) => Math.sqrt(X.reduce((s, r) => s + (r[i] - mean[i]) ** 2, 0) / X.length) || 1);
  const Z = X.map((r) => r.map((v, i) => (v - mean[i]) / std[i]));
  const count = HITS.map((_, k) => y.filter((c) => c === k).length), cw = count.map((c) => (BALANCE ? X.length / (K * Math.max(1, c)) : 1));
  const W = HITS.map(() => new Array(d).fill(0)), B = new Array(K).fill(0);
  const mW = HITS.map(() => new Array(d).fill(0)), vW = HITS.map(() => new Array(d).fill(0)), mB = new Array(K).fill(0), vB = new Array(K).fill(0);
  for (let it = 1; it <= 300; it++) {
    const gW = HITS.map(() => new Array(d).fill(0)), gB = new Array(K).fill(0);
    Z.forEach((z, n) => {
      const s = W.map((w, k) => B[k] + w.reduce((a, wi, i) => a + wi * z[i], 0)), mx = Math.max(...s), e = s.map((v) => Math.exp(v - mx)), sum = e.reduce((a, b) => a + b, 0);
      for (let k = 0; k < K; k++) {
        const g = ((e[k] / sum) - (y[n] === k ? 1 : 0)) * cw[y[n]] / Z.length;
        gB[k] += g;
        for (let i = 0; i < d; i++) gW[k][i] += g * z[i];
      }
    });
    // Adam
    const step = (p: number[], g: number[], m: number[], v: number[], l2: number) => p.forEach((_, i) => {
      const gi = g[i] + l2 * p[i];
      m[i] = 0.9 * m[i] + 0.1 * gi; v[i] = 0.999 * v[i] + 0.001 * gi * gi;
      p[i] -= (0.05 * (m[i] / (1 - 0.9 ** it))) / (Math.sqrt(v[i] / (1 - 0.999 ** it)) + 1e-8);
    });
    for (let k = 0; k < K; k++) { step(W[k], gW[k], mW[k], vW[k], L2); step([B[k]], [gB[k]], [mB[k]], [vB[k]], 0); }
  }
  const r = (v: number) => +v.toFixed(4);
  return { classes: HITS, mean: mean.map(r), std: std.map(r), weights: W.map((w) => w.map(r)), bias: B.map(r) };
}

const all: Hit[] = JSON.parse(readFileSync(argv[0], 'utf8'));
const names = [...new Set(all.map((h) => h.track))].sort();
const pred = new Map<Hit, DrumHit>();
for (const held of names) {
  const model = fit(all.filter((h) => h.track !== held && h.cls && TARGET[h.cls]));
  for (const h of all) if (h.track === held) pred.set(h, predictDrum(model, drumFeatures(h.a, h.t)));
}
for (const source of ['drums', 'mix'] as const) {
  const by = new Map<string, { hits: Hit[]; annots: number }>();
  for (const h of all) if (h.source === source) { const e = by.get(h.track) ?? { hits: [], annots: 0 }; e.hits.push(h); by.set(h.track, e); }
  // onsets are not changed by the classifier: only the class columns of the table matter
  printReport(`${source === 'drums' ? 'Drum-only audio' : 'Full mix'}, learned, leave-one-track-out (l2 ${L2}${BALANCE ? ', balanced' : ''})`, by, (h) => pred.get(h)!, false, false);
}
if (argv.includes('--write')) {
  const m = fit(all.filter((h) => h.cls && TARGET[h.cls]));
  writeFileSync(new URL('../../src/automap/drum-model.json', import.meta.url), JSON.stringify(m));
  console.log(`\nwrote drum-model.json (${m.weights.length} classes x ${m.mean.length} features, trained on ${names.length} tracks)`);
}
