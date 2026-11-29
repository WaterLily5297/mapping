/**
 * Does the chart express the song's arc? Sections from the audio (sections.ts), the music's energy
 * per measure (energy.ts), and for the generated chart and the ranked map alike:
 *   range     spread of section densities: (90th - 10th percentile) / mean
 *   follow    correlation of section density with section energy
 *   build     in sections whose energy rises (slope > 0.08 z per measure): density of the last third
 *             over the first third
 *   drop      where the next section's energy jumps (> 0.6 z): density after / before, and the
 *             largest chord in the first beat of the new section
 *   calm      density of the quietest section over the loudest
 *
 *   npx tsx scripts/bench/expression-bench.ts DATA_DIR --keys 7 [--max 40] [--min-stars 0] [--json out.json]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, detectOnsets, type Analysis } from '../../src/automap/analysis';
import { analyzeSections } from '../../src/automap/sections';
import { energyCurve } from '../../src/automap/energy';
import { generateForStars } from '../../src/automap/target';
import { starRating } from '../../src/analysis/difficulty';

const argv = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dataDir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '40')), minStars = Number(opt('min-stars', '0'));
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
const pearson = (x: number[], y: number[]) => { const n = x.length; if (n < 3) return NaN; const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n; let a = 0, b = 0, c = 0; for (let i = 0; i < n; i++) { a += (x[i] - mx) * (y[i] - my); b += (x[i] - mx) ** 2; c += (y[i] - my) ** 2; } return b && c ? a / Math.sqrt(b * c) : NaN; };
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]; };

export interface Expression { range: number; follow: number; build: number; dropRatio: number; dropChord: number; calm: number; builds: number; drops: number }

export function expressionOf(map: Beatmap, a: Analysis, bpm: number, offset: number): Expression {
  const sa = analyzeSections(a, bpm, offset);
  const len = 240000 / bpm, n = sa.starts.length;
  const { energy } = energyCurve(a, detectOnsets(a, 0.5), len, sa.starts[0], sa.starts[0], sa.starts[n - 1] + len - 1);
  const dens = new Array(n).fill(0);
  const rows = new Map<number, number>();
  for (const nt of map.notes) { const i = Math.floor((nt.time - sa.starts[0]) / len); if (i >= 0 && i < n) dens[i]++; rows.set(nt.time, (rows.get(nt.time) ?? 0) + 1); }
  const secs = sa.sections.filter((s) => s.to - s.from >= 2);
  const sd = secs.map((s) => dens.slice(s.from, s.to).reduce((x, y) => x + y, 0) / (s.to - s.from));
  const se = secs.map((s) => energy.slice(s.from, s.to).reduce((x, y) => x + y, 0) / (s.to - s.from));
  const mean = sd.reduce((x, y) => x + y, 0) / Math.max(1, sd.length) || 1;
  const builds: number[] = [], dropR: number[] = [], dropC: number[] = [];
  secs.forEach((s, i) => {
    const e = energy.slice(s.from, s.to), m = e.length;
    const slope = m > 2 ? pearson(e.map((_, j) => j), e) * (Math.max(...e) - Math.min(...e)) / m : 0;
    if (m >= 3 && slope > 0.08) {
      const third = Math.max(1, Math.floor(m / 3)), d = dens.slice(s.from, s.to);
      const first = d.slice(0, third).reduce((x, y) => x + y, 0) / third, last = d.slice(m - third).reduce((x, y) => x + y, 0) / third;
      builds.push((last + 1) / (first + 1));
    }
    if (i > 0 && se[i] - se[i - 1] > 0.6) {
      dropR.push((sd[i] + 1) / (sd[i - 1] + 1));
      const t0 = sa.starts[s.from], beat = len / 4;
      dropC.push(Math.max(0, ...[...rows].filter(([t]) => t >= t0 - 30 && t < t0 + beat).map(([, c]) => c)));
    }
  });
  const iq = se.indexOf(Math.min(...se)), il = se.indexOf(Math.max(...se));
  const avg = (xs: number[]) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : NaN);
  return { range: (q(sd, 0.9) - q(sd, 0.1)) / mean, follow: pearson(sd, se), build: avg(builds), dropRatio: avg(dropR), dropChord: avg(dropC), calm: (sd[iq] + 1) / (sd[il] + 1), builds: builds.length, drops: dropR.length };
}

if (process.argv[1]?.endsWith('expression-bench.ts')) {
  const rows: { song: string; gen: Expression; ref: Expression }[] = [];
  for (const set of readdirSync(dataDir).sort()) {
    if (rows.length >= max) break;
    const p = join(dataDir, set); let files: string[]; try { files = readdirSync(p); } catch { continue; }
    const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
    const cands = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
      .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.2)
      .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s);
    if (!cands.length) continue;
    const { m: ref, s: target } = cands[0];
    const red = redLines(ref)[0], bpm = 60000 / red.beatLength;
    const a = analyze(decode(join(p, audio)), 22050);
    const g = generateForStars(a, { keys: K, targetStars: target, seed: 7, bpm, offset: red.time, lnRatio: 0.25, style: 'auto' });
    rows.push({ song: set.slice(0, 40), gen: expressionOf(g.map, a, bpm, red.time), ref: expressionOf(ref, a, bpm, red.time) });
    process.stdout.write(`\r${rows.length} songs`);
  }
  console.log('');
  const avg = (f: (r: (typeof rows)[number]) => number) => { const v = rows.map(f).filter((x) => Number.isFinite(x)); return v.length ? (v.reduce((x, y) => x + y, 0) / v.length).toFixed(3) : '-'; };
  console.log(`${rows.length} songs (${K}K${minStars ? `, ${minStars}+ stars` : ''}): generated vs ranked`);
  for (const k of ['range', 'follow', 'build', 'dropRatio', 'dropChord', 'calm'] as const) console.log(`  ${k.padEnd(10)} generated ${avg((r) => r.gen[k])}   ranked ${avg((r) => r.ref[k])}`);
  console.log(`  (sections per song with a build-up: ${avg((r) => r.ref.builds)}, with a drop: ${avg((r) => r.ref.drops)})`);
  if (opt('json')) writeFileSync(opt('json')!, JSON.stringify(rows));
}
