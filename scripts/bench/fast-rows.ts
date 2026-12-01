/**
 * How chords are used in fast rows (under 1/3 beat after the previous row) and in the other rows,
 * ranked charts against Quick rules (auto style, the ranked chart's timing and stars), on held-out
 * songs (set id % 3 == 0) of the given key counts.
 *
 *   npx tsx scripts/bench/fast-rows.ts DATA_DIR --keys 5,8,9,10 [--songs 15]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines, redLineAt } from '../../src/core/timing';
import { starRating } from '../../src/analysis/difficulty';
import { analyze } from '../../src/automap/analysis';
import { generateForStars } from '../../src/automap/target';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv.find((a, i) => !a.startsWith('--') && !['--keys', '--songs'].includes(argv[i - 1]))!;
const KEYS = opt('keys', '5,8,9,10').split(',').map(Number), per = Number(opt('songs', '15'));
const decode = (p: string) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }); const b = r.stdout as Buffer; return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice(); };

/** single-note share and mean row size, for fast rows and the rest */
function rows(m: Beatmap) {
  const by = new Map<number, number>();
  for (const n of m.notes) by.set(n.time, (by.get(n.time) ?? 0) + 1);
  const ts = [...by.keys()].sort((a, b) => a - b);
  const acc = { fast: { n: 0, single: 0, size: 0 }, slow: { n: 0, single: 0, size: 0 } };
  ts.forEach((t, i) => {
    if (!i) return;
    const b = redLineAt(m, t)?.beatLength ?? 500, k = (t - ts[i - 1]) < b / 3 ? 'fast' : 'slow', s = by.get(t)!;
    acc[k].n++; acc[k].size += s; if (s === 1) acc[k].single++;
  });
  return acc;
}
const stats: Record<number, { ranked: ReturnType<typeof rows>[]; gen: ReturnType<typeof rows>[] }> = {};
for (const set of readdirSync(dir).sort()) {
  const id = Number(set.split(' ')[0]);
  if (id % 3 !== 0) continue;
  const p = join(dir, set);
  try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
  const files = readdirSync(p), audio = files.find((f) => /^audio\./.test(f));
  if (!audio) continue;
  for (const f of files.filter((x) => x.endsWith('.osu'))) {
    let m; try { m = parseOsu(readFileSync(join(p, f), 'utf8')); } catch { continue; }
    const k = getKeys(m);
    if (!KEYS.includes(k) || redLines(m).length !== 1 || m.notes.length < 150 || m.notes.filter(isLN).length / m.notes.length > 0.2) continue;
    const e = (stats[k] ??= { ranked: [], gen: [] });
    if (e.ranked.length >= per) continue;
    const a = analyze(decode(join(p, audio)), 22050), red = redLines(m)[0];
    const g = generateForStars(a, { keys: k, targetStars: starRating(m).stars, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, style: 'auto' });
    e.ranked.push(rows(m)); e.gen.push(rows(g.map));
    break; // one chart per song
  }
}
const sum = (xs: ReturnType<typeof rows>[], k: 'fast' | 'slow') => { const n = xs.reduce((s, x) => s + x[k].n, 0); return { share: n / Math.max(1, xs.reduce((s, x) => s + x.fast.n + x.slow.n, 0)), single: xs.reduce((s, x) => s + x[k].single, 0) / Math.max(1, n), size: xs.reduce((s, x) => s + x[k].size, 0) / Math.max(1, n) }; };
for (const k of KEYS) {
  const e = stats[k]; if (!e) continue;
  for (const who of ['ranked', 'gen'] as const) {
    const f = sum(e[who], 'fast'), s = sum(e[who], 'slow');
    console.log(`${k}K ${who.padEnd(6)} (${e[who].length} songs)  fast rows ${(f.share * 100).toFixed(0)}%: singles ${(f.single * 100).toFixed(0)}%, mean size ${f.size.toFixed(2)}  |  other rows: singles ${(s.single * 100).toFixed(0)}%, mean size ${s.size.toFixed(2)}`);
  }
}
