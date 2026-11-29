/**
 * How well does the rhythm model rank ticks within each grid class (1/2, 1/4 only, finer)? AUC of
 * its score for "a ranked row is here", per class, on held-out songs. 0.5 is chance.
 *
 *   npx tsx scripts/bench/rhythm-class-auc.ts DATA_DIR --keys 7 [--max 30] [--min-stars 5]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, detectOnsets } from '../../src/automap/analysis';
import { percussiveOnsets } from '../../src/automap/percussive';
import { gridTicksFor, gridDivisors, rhythmContext, tickFeatures, rhythmScore } from '../../src/automap/rhythm';
import { RHYTHM_MODEL, RHYTHM_MODELS_BY_KEYS } from '../../src/automap/rhythmmodel';
import { tickClass } from '../../src/automap/gridtargets';
import { starRating } from '../../src/analysis/difficulty';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '30')), minStars = Number(opt('min-stars', '5'));
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
const pos: number[][] = [[], [], []], neg: number[][] = [[], [], []];
const onsetPos: number[][] = [[], [], []], onsetNeg: number[][] = [[], [], []];
let songs = 0;
for (const set of readdirSync(dir).sort()) {
  if (songs >= max) break;
  const p = join(dir, set); let files: string[]; try { files = readdirSync(p); } catch { continue; }
  const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
  const ref = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
    .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.2)
    .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s)[0];
  if (!ref) continue;
  const red = redLines(ref.m)[0];
  const pcm = decode(join(p, audio));
  const a = analyze(pcm, 22050);
  if (argv.includes('--percussive')) a.perc = percussiveOnsets(pcm, 22050);
  const onsets = detectOnsets(a, 0.5);
  const ctx = rhythmContext(a, onsets);
  const divs = gridDivisors(red.beatLength, Math.max(ref.s, 5.5));
  const finest = Math.max(...divs);
  const t0 = Math.min(...ref.m.notes.map((n) => n.time)), t1 = Math.max(...ref.m.notes.map((n) => n.time));
  const ticks = gridTicksFor(ref.m, divs, t0, t1);
  const times = [...new Set(ref.m.notes.map((n) => n.time))].sort((x, y) => x - y);
  const near = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; } return Math.min(Math.abs((times[lo] ?? 1e12) - t), Math.abs((times[lo - 1] ?? -1e12) - t)) <= 12; };
  const model = RHYTHM_MODELS_BY_KEYS[K] ?? RHYTHM_MODEL;
  const cur = { i: 0 };
  for (const tk of ticks) {
    const x = tickFeatures(ctx, ref.m, tk, ref.s, cur, finest);
    const c = tickClass(tk.beatFrac);
    const hit = near(tk.t);
    (hit ? pos : neg)[c].push(rhythmScore(model, x));
    (hit ? onsetPos : onsetNeg)[c].push(x[6]);
  }
  songs++; process.stdout.write(`\r${songs} songs`);
}
function auc(P: number[], N: number[]) {
  // ranks with ties averaged (many ticks have no onset nearby: a tied 0)
  const all = [...P.map((v) => [v, 1]), ...N.map((v) => [v, 0])].sort((a, b) => a[0] - b[0]);
  let sumP = 0;
  for (let i = 0; i < all.length;) {
    let j = i; while (j < all.length && all[j][0] === all[i][0]) j++;
    const r = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (all[k][1]) sumP += r;
    i = j;
  }
  return (sumP - (P.length * (P.length + 1)) / 2) / Math.max(1, P.length * N.length);
}
console.log(`\n${songs} songs (${K}K, ${minStars}+ stars, grid includes 1/6 and 1/8 where the tempo allows)`);
['on the 1/2 grid', 'on the 1/4 grid only', 'finer'].forEach((name, c) => {
  console.log(`${name.padEnd(22)} ticks ${pos[c].length + neg[c].length}  ranked rows ${(pos[c].length / Math.max(1, pos[c].length + neg[c].length)).toFixed(3)}  AUC model ${auc(pos[c], neg[c]).toFixed(3)}  AUC onset strength ${auc(onsetPos[c], onsetNeg[c]).toFixed(3)}`);
});
