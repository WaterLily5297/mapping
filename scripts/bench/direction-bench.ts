/**
 * Do ranked mappers follow the sound's direction? For consecutive single notes (no chord, within
 * 400 ms), the pitch of the sound at each note (YIN, clearly pitched only) and the lane step:
 * - when the pitch rises (≥ 1 semitone), how often does the lane move right, and when it falls, left
 *   (chance: about half of the steps that move);
 * - when the pitch repeats (< 0.5 semitone), how often does the note stay in its lane.
 * Also the same for a chart file given with --ours (a generated chart for the same song).
 *
 *   npx tsx scripts/bench/direction-bench.ts DATA_DIR [--songs 40] [--keys 4] [--cache DIR]
 */
import { readdirSync, readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, type Beatmap } from '../../src/core/beatmap';
import { yin } from '../../src/automap/attacks';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0];
const SR = 22050, keys = Number(opt('keys', '4')), maxSongs = Number(opt('songs', '40')), cacheDir = opt('cache', '');
function decode(p: string): Float32Array {
  const key = cacheDir ? join(cacheDir, p.replace(/[^\w]+/g, '_').slice(-120) + '.f32') : '';
  if (key && existsSync(key)) { const b = readFileSync(key); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); }
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
  if (key) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(key, Buffer.from(x.buffer, x.byteOffset, x.byteLength)); }
  return x;
}
export function directionStats(map: Beatmap, pcm: Float32Array, leadMs = 18) {
  const rows = new Map<number, number[]>();
  for (const n of map.notes) rows.set(n.time, [...(rows.get(n.time) ?? []), n.column]);
  const singles = [...rows.entries()].filter(([, c]) => c.length === 1).map(([t, c]) => ({ t, c: c[0] })).sort((a, b) => a.t - b.t);
  const pitchAt = (t: number) => { const y = yin(pcm, Math.round(((t + leadMs + 10) / 1000) * SR), Math.round(SR * 0.046), SR); return y.clarity >= 0.6 ? 12 * Math.log2(y.f0 / 27.5) : NaN; };
  const p = singles.map((s) => pitchAt(s.t));
  let up = 0, upRight = 0, upMoved = 0, same = 0, sameStay = 0;
  for (let i = 1; i < singles.length; i++) {
    if (singles[i].t - singles[i - 1].t > 400 || !Number.isFinite(p[i]) || !Number.isFinite(p[i - 1])) continue;
    const dp = p[i] - p[i - 1], dl = singles[i].c - singles[i - 1].c;
    if (Math.abs(dp) >= 1) { up++; if (dl !== 0) { upMoved++; if (Math.sign(dl) === Math.sign(dp)) upRight++; } }
    else if (Math.abs(dp) < 0.5) { same++; if (dl === 0) sameStay++; }
  }
  return { pitchSteps: up, moved: upMoved, followed: upRight, repeats: same, stayed: sameStay };
}

const tot = { pitchSteps: 0, moved: 0, followed: 0, repeats: 0, stayed: 0 };
let songs = 0;
for (const d of readdirSync(dir)) {
  if (songs >= maxSongs) break;
  const p = join(dir, d);
  if (!statSync(p).isDirectory()) continue;
  const audio = readdirSync(p).find((f) => /^audio\./.test(f));
  const osus = readdirSync(p).filter((f) => f.endsWith('.osu')).map((f) => join(p, f)).filter((f) => { try { return getKeys(parseOsu(readFileSync(f, 'utf8'))) === keys; } catch { return false; } });
  if (!audio || !osus.length) continue;
  const pcm = decode(join(p, audio));
  songs++;
  for (const f of osus.slice(0, 2)) {
    const s = directionStats(parseOsu(readFileSync(f, 'utf8')), pcm);
    for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] += s[k];
  }
}
console.log(`${songs} songs (${keys}K), consecutive single notes on clearly pitched sounds:`);
console.log(`  pitch moves (≥ 1 semitone): ${tot.pitchSteps}; the lane moves in ${((tot.moved / tot.pitchSteps) * 100).toFixed(0)}% of them, and in the pitch's direction in ${((tot.followed / Math.max(1, tot.moved)) * 100).toFixed(0)}% of those (chance ~50%)`);
console.log(`  pitch repeats (< 0.5 semitone): ${tot.repeats}; the note stays in its lane in ${((tot.stayed / Math.max(1, tot.repeats)) * 100).toFixed(0)}% (chance ~${(100 / keys).toFixed(0)}%)`);
