/**
 * Ambiguous pulse against ranked maps: for songs with one main BPM, is the detected tempo the
 * mapper's, or an octave of it, and how large is the score gap to the octave alternative in each case?
 * Picks the AMBIGUOUS_GAP that flags most octave misses while flagging few correct songs.
 *
 *   npx tsx scripts/bench/pulse-bench.ts DATA_DIR [--songs 150] [--cache FILE]
 */
import { readdirSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, estimateTempo } from '../../src/automap/analysis';
import { pulseReading } from '../../src/automap/pulse';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv.find((a) => !a.startsWith('--') && !/^[\d.]+$/.test(a) && !a.endsWith('.json'))!;
const cache = opt('cache', '');
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
interface Row { song: string; ranked: number; bpm: number; alt: { factor: number; gap: number }[] }
let rows: Row[] = cache && existsSync(cache) ? JSON.parse(readFileSync(cache, 'utf8')) : [];
if (!rows.length) {
  const songs = readdirSync(dir).filter((s) => statSync(join(dir, s)).isDirectory()).sort().slice(0, Number(opt('songs', '150')));
  for (const s of songs) {
    const d = join(dir, s);
    const osu = readdirSync(d).find((f) => f.endsWith('.osu')), audio = readdirSync(d).find((f) => /\.(opus|mp3|ogg|wav|flac)$/i.test(f));
    if (!osu || !audio) continue;
    let map; try { map = parseOsu(readFileSync(join(d, osu), 'utf8')); } catch { continue; }
    const reds = redLines(map).filter((r) => r.beatLength > 0);
    // one main tempo: every red line within 1% of the first
    if (!reds.length || reds.some((r) => Math.abs(r.beatLength / reds[0].beatLength - 1) > 0.01)) continue;
    const a = analyze(decode(join(d, audio)), 22050);
    const bpm = estimateTempo(a).bpm, p = pulseReading(a, bpm);
    rows.push({ song: s, ranked: 60000 / reds[0].beatLength, bpm, alt: p.options.filter((o) => o.factor !== 1).map((o) => ({ factor: o.factor, gap: o.gap })) });
    if (rows.length % 25 === 0) process.stderr.write(`${rows.length} songs\n`);
  }
  if (cache) writeFileSync(cache, JSON.stringify(rows));
}
const kind = (r: Row) => { const q = r.bpm / r.ranked; return Math.abs(q - 1) < 0.02 ? 'right' : Math.abs(q - 2) < 0.04 ? 'double' : Math.abs(q - 0.5) < 0.01 ? 'half' : 'other'; };
const counts: Record<string, number> = {};
for (const r of rows) counts[kind(r)] = (counts[kind(r)] ?? 0) + 1;
console.log(`${rows.length} one-tempo songs: ${JSON.stringify(counts)}`);
for (const g of [0.25, 0.5, 1, 1.5, 2, 3]) {
  let missFlag = 0, miss = 0, rightFlag = 0, right = 0, rightAlt = 0;
  for (const r of rows) {
    const k = kind(r), flagged = r.alt.filter((x) => x.gap < g);
    if (k === 'double' || k === 'half') {
      miss++;
      // flagged with the right alternative (detected double -> the half option, and vice versa)
      if (flagged.some((x) => (k === 'double' ? x.factor === 0.5 : x.factor === 2))) missFlag++;
    } else if (k === 'right') { right++; if (flagged.length) rightFlag++; }
  }
  void rightAlt;
  console.log(`gap < ${g}: octave misses offered the mapper's BPM ${missFlag}/${miss} (${(missFlag / Math.max(1, miss) * 100).toFixed(0)}%), right songs flagged ${rightFlag}/${right} (${(rightFlag / Math.max(1, right) * 100).toFixed(0)}%)`);
}
