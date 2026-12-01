/**
 * Detected sound times against where ranked mappers put their notes.
 *
 * Mappers snap notes to their grid, and in produced music the grid is the producer's sample grid,
 * so a note marks when the sound was placed (plus the song's own offset: the audio file's delay and
 * the mapper's offset choice). For each chart (DATA_DIR/<set>/<diff>.osu + audio) and each detector,
 * the notes with exactly one detected sound within ±40 ms are paired with it; each song's median
 * offset is removed, and what remains is how consistently the detector times sounds the way the
 * notes do. Also: how many note times have a detected sound within 40 ms at all, and the spread of
 * the songs' own offsets.
 *
 * Detectors: "onsets" (analysis.ts beat-tracking onsets, 10 ms frames, with the ranked-map lead) and
 * attack-detector variants "<band|full|treble>:<rise|slope>[:<rise|flux|both>[:minRiseDb]]" (attacks.ts: where the time is
 * read, which point of the rise, and optionally only attacks rising at least that many dB).
 *
 *   npx tsx scripts/bench/attack-bench.ts DATA_DIR [--songs 40] [--keys 4] [--variants band:rise,full:slope,...] [--cache DIR]
 */
import { readdirSync, readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys } from '../../src/core/beatmap';
import { detectAttacks } from '../../src/automap/attacks';
import { analyze, detectOnsets } from '../../src/automap/analysis';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0];
const SR = 22050;
const maxSongs = Number(opt('songs', '40')), keys = Number(opt('keys', '4'));
const variants = opt('variants', 'band:rise').split(',');
/** decoded audio is cached next to the scratch data (--cache DIR), so trying detector variants is quick */
const cacheDir = opt('cache', '');
function decode(p: string): Float32Array {
  if (cacheDir) {
    const key = join(cacheDir, p.replace(/[^\w]+/g, '_').slice(-120) + '.f32');
    if (existsSync(key)) { const b = readFileSync(key); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); }
    const x = decodeNow(p);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(key, Buffer.from(x.buffer, x.byteOffset, x.byteLength));
    return x;
  }
  return decodeNow(p);
}
function decodeNow(p: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
}
const q = (x: number[], p: number) => { const s = [...x].sort((a, b) => a - b); return s[Math.floor(p * (s.length - 1))] ?? NaN; };

const names = ['onsets', ...variants];
const stat = Object.fromEntries(names.map((n) => [n, { tight: [] as number[], offsets: [] as number[], covered: 0, total: 0, found: 0, r10: 0, r5: 0 }]));
let songs = 0;
for (const d of readdirSync(dir)) {
  if (songs >= maxSongs) break;
  const p = join(dir, d);
  if (!statSync(p).isDirectory()) continue;
  const audio = readdirSync(p).find((f) => /^audio\./.test(f));
  const osu = readdirSync(p).filter((f) => f.endsWith('.osu')).map((f) => join(p, f)).find((f) => { try { return getKeys(parseOsu(readFileSync(f, 'utf8'))) === keys; } catch { return false; } });
  if (!audio || !osu || !existsSync(join(p, audio))) continue;
  const map = parseOsu(readFileSync(osu, 'utf8'));
  const pcm = decode(join(p, audio));
  if (pcm.length < SR * 10) continue;
  songs++;
  const times = [...new Set(map.notes.map((n) => n.time))].sort((a, b) => a - b);
  const lists: Record<string, number[]> = { onsets: detectOnsets(analyze(pcm, SR), 0.5).map((o) => o.time).sort((a, b) => a - b) };
  for (const v of variants) {
    const [from, point, det, minRise] = v.split(':') as ['band' | 'full' | 'treble', 'rise' | 'slope', ('rise' | 'flux' | 'both')?, string?];
    lists[v] = detectAttacks(pcm, SR, { timeFrom: from, timePoint: point, detect: det || 'rise' }).filter((a) => a.rise >= Number(minRise ?? 0)).map((a) => a.time).sort((a, b) => a - b);
  }
  const line: string[] = [];
  for (const name of names) {
    const list = lists[name], st = stat[name];
    st.found += list.length;
    const unique: number[] = [];
    let j = 0;
    for (const t of times) {
      while (j < list.length && list[j] < t - 40) j++;
      let k = j, n = 0, near = 0;
      while (k < list.length && list[k] <= t + 40) { n++; near = list[k]; k++; }
      st.total++;
      if (n) st.covered++;
      if (n === 1) unique.push(t - near);
    }
    const med = q(unique, 0.5);
    st.offsets.push(med);
    // recall: note times with a detected sound within 5 / 10 ms of (note - the song's offset)
    for (const t of times) {
      let best = Infinity;
      for (const x of list) { const e = Math.abs(t - med - x); if (e < best) best = e; if (x > t + 50) break; }
      if (best <= 10) st.r10++;
      if (best <= 5) st.r5++;
    }
    for (const e of unique) st.tight.push(e - med);
    line.push(`${name} ${med.toFixed(1)}`);
  }
  console.log(`${d.slice(0, 44).padEnd(44)} ${times.length} note times; offsets: ${line.join(', ')}`);
}
console.log(`\n${songs} songs (${keys}K). Notes with one detected sound within 40 ms, each song around its own median offset:`);
for (const name of names) {
  const st = stat[name], a = st.tight.map(Math.abs);
  console.log(`${name.padEnd(20)} ${(st.found / songs).toFixed(0).padStart(5)} sounds/song; note times with a sound within 5 ms ${((st.r5 / st.total) * 100).toFixed(0)}%, 10 ms ${((st.r10 / st.total) * 100).toFixed(0)}%;`);
  console.log(`${''.padEnd(20)} ${((st.covered / st.total) * 100).toFixed(0)}% of note times near one, ${st.tight.length} pairs: 50% within ${q(a, 0.5).toFixed(1)} ms, 80% ${q(a, 0.8).toFixed(1)} ms; within 5 ms ${((a.filter((v) => v <= 5).length / a.length) * 100).toFixed(0)}%, 10 ms ${((a.filter((v) => v <= 10).length / a.length) * 100).toFixed(0)}%; songs' offsets ${q(st.offsets, 0.5).toFixed(1)} ms (middle half ${q(st.offsets, 0.25).toFixed(1)}..${q(st.offsets, 0.75).toFixed(1)})`);
}
