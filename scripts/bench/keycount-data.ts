/**
 * What ranked/loved data there is per key count in some data folders: songs, charts, rice charts
 * with one red line (what the tables and benchmarks use), and how they split into training
 * (set id % 3 != 0) and held-out songs.
 *
 *   npx tsx scripts/bench/keycount-data.ts DATA_DIR [DATA_DIR...]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseOsu, getKeys, isLN } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { starRating } from '../../src/analysis/difficulty';

const dirs = process.argv.slice(2);
const by: Record<number, { songs: Set<number>; charts: number; rice: number; train: Set<number>; held: Set<number>; stars: number[] }> = {};
const seen = new Set<string>();
for (const dir of dirs) for (const set of readdirSync(dir).sort()) {
  const p = join(dir, set);
  try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
  const id = Number(set.split(' ')[0]);
  for (const f of readdirSync(p).filter((x) => x.endsWith('.osu'))) {
    if (seen.has(`${id}/${f}`)) continue;
    seen.add(`${id}/${f}`);
    let m;
    try { m = parseOsu(readFileSync(join(p, f), 'utf8')); } catch { continue; }
    const k = getKeys(m);
    const e = (by[k] ??= { songs: new Set(), charts: 0, rice: 0, train: new Set(), held: new Set(), stars: [] });
    e.songs.add(id); e.charts++;
    if (m.notes.length >= 150 && redLines(m).length === 1 && m.notes.filter(isLN).length / m.notes.length < 0.2) {
      e.rice++; e.stars.push(starRating(m).stars);
      (id % 3 === 0 ? e.held : e.train).add(id);
    }
  }
}
console.log('keys  songs  charts  rice-1red  train-songs  held-songs  stars (median, max)');
for (const k of Object.keys(by).map(Number).sort((a, b) => a - b)) {
  const e = by[k], s = [...e.stars].sort((a, b) => a - b);
  console.log(`${String(k).padStart(3)}K ${String(e.songs.size).padStart(6)} ${String(e.charts).padStart(7)} ${String(e.rice).padStart(10)} ${String(e.train.size).padStart(12)} ${String(e.held.size).padStart(11)}   ${s.length ? `${s[s.length >> 1].toFixed(2)}, ${s[s.length - 1].toFixed(2)}` : '-'}`);
}
