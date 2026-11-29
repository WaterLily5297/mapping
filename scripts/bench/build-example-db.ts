/**
 * Build the map-by-example database (src/automap/retrieval.ts): every measure of every rice map
 * (under 20% long notes, one red line) of the given key counts, from training songs only (beatmap
 * set id % 3 != 0), as a sound vector plus its notes.
 *
 *   npx tsx scripts/bench/build-example-db.ts DATA_DIR [DATA_DIR...] --keys 7 --out db.json
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { starRating } from '../../src/analysis/difficulty';
import { examplesOf, type ExampleMeasure } from '../../src/automap/retrieval';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const dirs = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--keys', '--out'].includes(argv[i - 1])));
const keysOk = (opt('keys') ?? '7').split(',').map(Number);
const out = opt('out') ?? 'example-db.json';

function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}

const db: ExampleMeasure[] = [];
const seen = new Set<number>();
let songs = 0;
for (const dir of dirs) for (const set of readdirSync(dir).sort()) {
  const id = Number(set.split(' ')[0]);
  if (!Number.isFinite(id) || id % 3 === 0 || seen.has(id)) continue;
  const p = join(dir, set);
  let files: string[];
  try { if (!statSync(p).isDirectory()) continue; files = readdirSync(p); } catch { continue; }
  const audio = files.find((f) => /^audio\./.test(f));
  if (!audio) continue;
  const maps = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
    .filter((m): m is Beatmap => !!m && keysOk.includes(getKeys(m)) && redLines(m).length === 1 && m.notes.length > 100 && m.notes.filter(isLN).length / m.notes.length < 0.2);
  if (!maps.length) continue;
  seen.add(id);
  let a;
  try { a = analyze(decode(join(p, audio)), 22050); } catch { continue; }
  for (const m of maps) db.push(...examplesOf(a, m, id, starRating(m).stars));
  if (++songs % 25 === 0) console.log(`${songs} songs, ${db.length} measures`);
}
writeFileSync(out, JSON.stringify(db));
console.log(`wrote ${out}: ${db.length} measures from ${songs} songs`);
