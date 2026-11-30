/**
 * Meter and downbeat detection against ranked maps.
 *
 *   npx tsx scripts/bench/meter-bench.ts DATA_DIR [--songs 200] [--grid] [--low 1 --flux 0.5 --change 1 --ratio 1.25]
 *
 * Every section of a ranked map's timing (a red line to the next, over the notes; meter 3 or 4, at
 * least 32 beats) is given its ranked BPM and offset; the detector says 3/4 or 4/4 and where the bars
 * start. Scored: meter accuracy, 3/4 recall and precision, and downbeat accuracy (the detected first
 * downbeat lands on one of the ranked bar lines, within a quarter beat) where the meter is right;
 * chance for the downbeat is 1/meter. --grid searches the weights and the 3/4 ratio on these songs.
 */
import { readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseOsu } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { beatAccents, barContrast, z } from '../../src/automap/meter';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv.find((a) => !a.startsWith('--') && !/^[\d.]+$/.test(a))!;
const nSongs = Number(opt('songs', '200'));

function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}

interface Sec { song: string; meter: number; low: number[]; flux: number[]; change: number[]; beatMs: number; times: number[]; barStart: number }
const cache = opt('cache', '');
const secs: Sec[] = cache && existsSync(cache) ? JSON.parse(readFileSync(cache, 'utf8')) : [];
const songs = secs.length ? [] : readdirSync(dir).filter((s) => statSync(join(dir, s)).isDirectory()).sort().slice(0, nSongs);
let done = 0;
for (const s of songs) {
  const d = join(dir, s);
  const osu = readdirSync(d).find((f) => f.endsWith('.osu'));
  const audio = readdirSync(d).find((f) => /\.(opus|mp3|ogg|wav|flac)$/i.test(f));
  if (!osu || !audio) continue;
  let map;
  try { map = parseOsu(readFileSync(join(d, osu), 'utf8')); } catch { continue; }
  const reds = redLines(map).filter((r) => r.beatLength > 0);
  const lastNote = map.notes.reduce((m, n) => Math.max(m, n.endTime ?? n.time), 0);
  const cand = reds.map((r, i) => ({ r, end: Math.min(reds[i + 1]?.time ?? Infinity, lastNote) })).filter(({ r, end }) => (r.meter === 3 || r.meter === 4) && (end - r.time) / r.beatLength >= 32);
  if (!cand.length) continue;
  const a = analyze(decode(join(d, audio)), 22050);
  for (const { r, end } of cand) {
    const f = beatAccents(a, r.time, r.beatLength, Math.max(0, r.time), Math.min(end, a.durationMs));
    if (f.times.length < 24) continue;
    secs.push({ song: s, meter: r.meter, ...f, beatMs: r.beatLength, barStart: r.time });
  }
  if (++done % 25 === 0) process.stderr.write(`${done} songs, ${secs.length} sections\n`);
}

if (cache && songs.length) writeFileSync(cache, JSON.stringify(secs));
console.log(`${new Set(secs.map((x) => x.song)).size} songs, ${secs.length} sections`);

function evaluate(w: { low: number; flux: number; change: number }, ratio: number) {
  let ok = 0, n3 = 0, hit3 = 0, call3 = 0, right3 = 0, db = 0, dbN = 0, chance = 0;
  for (const x of secs) {
    const zl = z(x.low), zf = z(x.flux), zc = z(x.change);
    const acc = zl.map((_, i) => w.low * zl[i] + w.flux * zf[i] + w.change * zc[i]);
    const c3 = barContrast(acc, 3), c4 = barContrast(acc, 4);
    const three = c3.score > Math.max(0, c4.score) * ratio && c3.score > 0;
    const m = three ? 3 : 4, pos = (three ? c3 : c4).pos;
    if (m === x.meter) ok++;
    if (x.meter === 3) { n3++; if (three) hit3++; }
    if (three) { call3++; if (x.meter === 3) right3++; }
    if (m === x.meter) {
      dbN++; chance += 1 / m;
      const bar = m * x.beatMs, ph = (((x.times[pos] - x.barStart) % bar) + bar) % bar;
      if (Math.min(ph, bar - ph) < x.beatMs / 4) db++;
    }
  }
  return { meterAcc: ok / secs.length, rec3: n3 ? hit3 / n3 : NaN, prec3: call3 ? right3 / call3 : NaN, n3, call3, downbeat: db / Math.max(1, dbN), chance: chance / Math.max(1, dbN), n: secs.length };
}
const fmt = (r: ReturnType<typeof evaluate>) => `sections ${r.n} (3/4: ${r.n3}) | meter acc ${(r.meterAcc * 100).toFixed(1)}% | 3/4 recall ${(r.rec3 * 100).toFixed(0)}% precision ${(r.prec3 * 100).toFixed(0)}% (${r.call3} called) | downbeat ${(r.downbeat * 100).toFixed(1)}% (chance ${(r.chance * 100).toFixed(1)}%)`;

const base = { low: Number(opt('low', '1')), flux: Number(opt('flux', '0.5')), change: Number(opt('change', '1')) };
console.log(`always 4/4: meter acc ${(secs.filter((x) => x.meter === 4).length / secs.length * 100).toFixed(1)}%`);
console.log(`given  ${JSON.stringify(base)} ratio ${opt('ratio', '1.25')}: ${fmt(evaluate(base, Number(opt('ratio', '1.25'))))}`);
if (argv.includes('--grid')) {
  const rows: { w: typeof base; ratio: number; r: ReturnType<typeof evaluate>; obj: number }[] = [];
  for (const low of [0, 0.5, 1]) for (const flux of [0, 0.5, 1]) for (const change of [0, 0.5, 1, 2]) for (const ratio of [1, 1.25, 1.5, 2, 3]) {
    if (!low && !flux && !change) continue;
    const r = evaluate({ low, flux, change }, ratio);
    // objective: downbeat accuracy and meter accuracy, with 3/4 recall counted (always-4 must not win by default)
    rows.push({ w: { low, flux, change }, ratio, r, obj: r.downbeat + r.meterAcc + 0.5 * (Number.isNaN(r.rec3) ? 0 : r.rec3) });
  }
  rows.sort((x, y) => y.obj - x.obj);
  for (const x of rows.slice(0, 8)) console.log(`grid ${JSON.stringify(x.w)} ratio ${x.ratio}: ${fmt(x.r)}`);
}
