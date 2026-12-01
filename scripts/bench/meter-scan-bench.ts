/**
 * Meter changes inside a section, against ranked maps: songs whose ranked timing changes meter
 * (a red line with another meter) and steady songs. The scan is given the ranked red lines with the
 * meter of the FIRST line everywhere (as if the mapper had not marked the change); a found change
 * counts if it overlaps a ranked section of that meter. Steady songs measure false alarms.
 *
 *   npx tsx scripts/bench/meter-scan-bench.ts DATA_DIR [--songs 120] [--beats 32 --conf 0.4]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { meterScan, _setMeterScan } from '../../src/automap/meter';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv.find((a) => !a.startsWith('--') && !/^[\d.]+$/.test(a))!;
_setMeterScan(Number(opt('beats', '32')), Number(opt('conf', '0.4')));
const decode = (p: string) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }); const b = r.stdout as Buffer; return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice(); };
let changeSongs = 0, found = 0, steadySongs = 0, falseSongs = 0, falseSpans = 0;
const want = Number(opt('songs', '120'));
for (const s of readdirSync(dir).filter((x) => statSync(join(dir, x)).isDirectory()).sort()) {
  if (changeSongs >= want / 2 && steadySongs >= want / 2) break;
  const d = join(dir, s), osu = readdirSync(d).find((f) => f.endsWith('.osu')), audio = readdirSync(d).find((f) => /\.(opus|mp3|ogg|wav|flac)$/i.test(f));
  if (!osu || !audio) continue;
  let m; try { m = parseOsu(readFileSync(join(d, osu), 'utf8')); } catch { continue; }
  const reds = redLines(m).filter((r) => r.beatLength > 0);
  if (!reds.length || reds.some((r) => r.meter !== 3 && r.meter !== 4)) continue;
  const lastNote = m.notes.reduce((x, n) => Math.max(x, n.endTime ?? n.time), 0);
  // a real meter change: a section of the other meter lasting 16+ beats with notes
  const other = reds.map((r, i) => ({ r, end: Math.min(reds[i + 1]?.time ?? Infinity, lastNote) })).filter(({ r, end }) => r.meter !== reds[0].meter && (end - r.time) / r.beatLength >= 16);
  const isChange = other.length > 0;
  if (isChange ? changeSongs >= want / 2 : steadySongs >= want / 2) continue;
  // ignore same-meter extra red lines being a "change"
  if (!isChange && reds.some((r) => r.meter !== reds[0].meter)) continue;
  const a = analyze(decode(join(d, audio)), 22050);
  const flat = reds.map((r) => ({ time: r.time, beatLength: r.beatLength, meter: reds[0].meter }));
  const spans = meterScan(a, flat).filter((x) => x.t0 < lastNote);
  if (isChange) {
    changeSongs++;
    if (spans.some((x) => other.some(({ r, end }) => x.meter === r.meter && x.t0 < end && x.t1 > r.time))) found++;
  } else {
    steadySongs++;
    if (spans.length) { falseSongs++; falseSpans += spans.length; }
  }
}
console.log(`songs that change meter: ${changeSongs}, change found in ${found} (${(found / Math.max(1, changeSongs) * 100).toFixed(0)}%)`);
console.log(`steady songs: ${steadySongs}, false changes in ${falseSongs} (${(falseSongs / Math.max(1, steadySongs) * 100).toFixed(0)}%, ${falseSpans} spans)`);
