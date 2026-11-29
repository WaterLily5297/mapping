/**
 * Where do chords sit in the rhythm? Share of rows that are chords, by the gap to the nearest
 * neighbouring row (in beats), for the ranked chart and the generated one at the same stars
 * (held-out songs). The star rating weighs the densest passages most, so a chord inside a fast run
 * costs far more than one on an isolated beat.
 *
 *   npx tsx scripts/bench/chord-gap-bench.ts DATA_DIR --keys 7 [--max 40] [--min-stars 5] [--chord-by-energy]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { generateForStars } from '../../src/automap/target';
import { _setChordByEnergy, _setGridTargets } from '../../src/automap/generate';
import { starRating } from '../../src/analysis/difficulty';
import { tickClass } from '../../src/automap/gridtargets';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '40')), minStars = Number(opt('min-stars', '5'));
if (argv.includes('--chord-by-energy')) _setChordByEnergy(true);
if (argv.includes('--grid-targets')) _setGridTargets(true);
const BINS = [{ name: '<= 1/6', hi: 0.17 }, { name: '1/4', hi: 0.26 }, { name: '1/3', hi: 0.34 }, { name: '1/2', hi: 0.51 }, { name: '>= 1', hi: 1e9 }];
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
type Acc = { rows: number[]; chords: number[]; notes: number[]; cls?: number[] };
const acc: Record<string, Acc> = { ranked: { rows: BINS.map(() => 0), chords: BINS.map(() => 0), notes: BINS.map(() => 0) }, generated: { rows: BINS.map(() => 0), chords: BINS.map(() => 0), notes: BINS.map(() => 0) } };
function count(m: Beatmap, beat: number, a: Acc, offset = 0) {
  const by = new Map<number, number>(); for (const n of m.notes) by.set(n.time, (by.get(n.time) ?? 0) + 1);
  const r = [...by.entries()].sort((x, y) => x[0] - y[0]);
  a.cls ??= [0, 0, 0];
  r.forEach(([t, s], i) => {
    { const bb = (t - offset) / beat; a.cls[tickClass(bb - Math.floor(bb + 1e-6))]++; }
    const g = Math.min(i ? t - r[i - 1][0] : Infinity, i + 1 < r.length ? r[i + 1][0] - t : Infinity) / beat;
    const b = BINS.findIndex((x) => g <= x.hi);
    a.rows[b]++; a.notes[b] += s; if (s > 1) a.chords[b]++;
  });
}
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
  const a = analyze(decode(join(p, audio)), 22050);
  const gen = generateForStars(a, { keys: K, targetStars: ref.s, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, lnRatio: 0.25, style: 'auto' }).map;
  count(ref.m, red.beatLength, acc.ranked, red.time); count(gen, red.beatLength, acc.generated, red.time);
  songs++; process.stdout.write(`\r${songs} songs`);
}
console.log(`\n${songs} songs (${K}K, ${minStars}+ stars): rows by gap to the nearest row, in beats`);
console.log('gap        share of rows (ranked / generated)   chord share (ranked / generated)   notes per row');
BINS.forEach((b, i) => {
  const R = acc.ranked, G = acc.generated, tr = R.rows.reduce((s, v) => s + v, 0), tg = G.rows.reduce((s, v) => s + v, 0);
  console.log(`${b.name.padEnd(9)}  ${(R.rows[i] / tr).toFixed(3)} / ${(G.rows[i] / tg).toFixed(3)}                     ${(R.chords[i] / Math.max(1, R.rows[i])).toFixed(2)} / ${(G.chords[i] / Math.max(1, G.rows[i])).toFixed(2)}                        ${(R.notes[i] / Math.max(1, R.rows[i])).toFixed(2)} / ${(G.notes[i] / Math.max(1, G.rows[i])).toFixed(2)}`);
});
const cl = (a: Acc) => { const c = a.cls ?? [0, 0, 0], t = c[0] + c[1] + c[2] || 1; return c.map((v) => (v / t).toFixed(3)).join(' / '); };
console.log(`rows on the 1/2 grid / 1/4 only / finer: ranked ${cl(acc.ranked)}, generated ${cl(acc.generated)}`);
