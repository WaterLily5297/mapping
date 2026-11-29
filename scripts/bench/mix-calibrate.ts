/**
 * Pattern-mix calibration for the mix panel (src/automap/mixtargets.ts):
 *   yield  per key count and star range, the skill mix (patterns.ts groups) of whole charts made
 *          in each Quick rules style, on held-out songs' audio (no ranked chart needed, so every
 *          key count from 4K to 18K);
 *   ranked per key count and star range, the skill mix of ranked rice charts of training songs.
 *
 *   npx tsx scripts/bench/mix-calibrate.ts yield HELD_DIR --keys 4,7 [--songs 4] --out part.json
 *   npx tsx scripts/bench/mix-calibrate.ts ranked TRAIN_DIR [DIR...] --out ranked.json
 *   npx tsx scripts/bench/mix-calibrate.ts write yield1.json [yield2.json ...] ranked.json
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { generateForStars } from '../../src/automap/target';
import { starRating } from '../../src/analysis/difficulty';
import { classifyPatterns } from '../../src/analysis/patterns';
import { MIX_GROUPS, MIX_STYLES, MIX_STAR_BINS, mixOf } from '../../src/automap/mixtargets';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const mode = argv[0];
const pos = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--')));
const binOf = (s: number) => { let b = 0; for (let i = 0; i < MIX_STAR_BINS.length; i++) if (s >= MIX_STAR_BINS[i]) b = i; return b; };
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
type Table = Record<string, { sum: number[]; n: number }>; // key -> summed mix over MIX_GROUPS
const add = (t: Table, key: string, mix: number[]) => { const e = (t[key] ??= { sum: MIX_GROUPS.map(() => 0), n: 0 }); mix.forEach((v, i) => { e.sum[i] += v; }); e.n++; };

if (mode === 'yield') {
  const keys = (opt('keys') ?? '7').split(',').map(Number);
  const nSongs = Number(opt('songs') ?? 4);
  const stars = MIX_STAR_BINS.map((b, i) => (i + 1 < MIX_STAR_BINS.length ? (b + MIX_STAR_BINS[i + 1]) / 2 : b + 1));
  const t: Table = {};
  const dir = pos[0];
  const songs = readdirSync(dir).sort().filter((s) => Number(s.split(' ')[0]) % 3 === 0).slice(0, nSongs * 3);
  let used = 0;
  for (const set of songs) {
    if (used >= nSongs) break;
    const files = readdirSync(join(dir, set)); const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
    const ref = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(dir, set, f), 'utf8')); } catch { return null; } }).find((m): m is Beatmap => !!m && redLines(m).length === 1);
    if (!ref) continue;
    const red = redLines(ref)[0];
    const a = analyze(decode(join(dir, set, audio)), 22050);
    for (const k of keys) for (const [bi, s] of stars.entries()) for (const style of MIX_STYLES) {
      const m = generateForStars(a, { keys: k, targetStars: s, style, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, lnRatio: 0 }).map;
      add(t, `${k}|${bi}|${style}`, mixOf(classifyPatterns(m).byGroup));
    }
    used++; console.log(`${used} songs`);
  }
  writeFileSync(opt('out') ?? 'yield.json', JSON.stringify({ kind: 'yield', table: t }));
} else if (mode === 'ranked') {
  const t: Table = {};
  const seen = new Set<number>();
  for (const dir of pos) for (const set of readdirSync(dir).sort()) {
    const id = Number(set.split(' ')[0]);
    if (!Number.isFinite(id) || id % 3 === 0 || seen.has(id)) continue;
    seen.add(id);
    const p = join(dir, set);
    let files: string[]; try { if (!statSync(p).isDirectory()) continue; files = readdirSync(p); } catch { continue; }
    for (const f of files.filter((x) => x.endsWith('.osu'))) {
      let m; try { m = parseOsu(readFileSync(join(p, f), 'utf8')); } catch { continue; }
      if (m.notes.length < 150 || redLines(m).length !== 1 || m.notes.filter(isLN).length / m.notes.length >= 0.2) continue;
      add(t, `${getKeys(m)}|${binOf(starRating(m).stars)}`, mixOf(classifyPatterns(m).byGroup));
    }
  }
  writeFileSync(opt('out') ?? 'ranked.json', JSON.stringify({ kind: 'ranked', songs: seen.size, table: t }));
} else if (mode === 'write') {
  const parts = pos.map((f) => JSON.parse(readFileSync(f, 'utf8')) as { kind: string; songs?: number; table: Table });
  const merge = (kind: string) => { const out: Table = {}; for (const p of parts.filter((x) => x.kind === kind)) for (const [k, e] of Object.entries(p.table)) { const o = (out[k] ??= { sum: MIX_GROUPS.map(() => 0), n: 0 }); e.sum.forEach((v, i) => { o.sum[i] += v; }); o.n += e.n; } return out; };
  const norm = (e: { sum: number[]; n: number }) => e.sum.map((v) => +(v / e.n).toFixed(3));
  const y = merge('yield'), r = merge('ranked');
  const yieldOut: Record<string, number[]> = {}, rankedOut: Record<string, number[]> = {};
  for (const [k, e] of Object.entries(y)) yieldOut[k] = norm(e);
  for (const [k, e] of Object.entries(r)) if (e.n >= 15) rankedOut[k] = norm(e);
  const path = 'src/automap/mixtargets.ts';
  const src = readFileSync(path, 'utf8');
  const i = src.indexOf('// ---- generated');
  const nRanked = parts.find((p) => p.kind === 'ranked')?.songs ?? 0;
  writeFileSync(path, `${src.slice(0, i)}// ---- generated by scripts/bench/mix-calibrate.ts
/** "keys|star range|style" -> skill mix (MIX_GROUPS order) of whole charts made in that style (held-out songs' audio) */
export const MIX_YIELD: Record<string, number[]> = ${JSON.stringify(yieldOut)};
/** "keys|star range" -> skill mix of ranked rice charts (${nRanked} training songs; star ranges with 15+ charts) */
export const MIX_RANKED: Record<string, number[]> = ${JSON.stringify(rankedOut)};
`);
  console.log(`wrote ${path}: ${Object.keys(yieldOut).length} yield rows, ${Object.keys(rankedOut).length} ranked rows`);
}
