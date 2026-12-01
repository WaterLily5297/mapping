/**
 * Recurring phrases against ranked charts: do mappers chart the repeats the audio analysis finds
 * alike? For held-out songs (one chart per song, the ranked red lines and meters as timing) the
 * phrase families are found; for every later occurrence, each bar is compared with its aligned bar in
 * the first occurrence: rhythm (note positions within the bar, 1/12-beat grid, Jaccard) and pattern
 * (positions and columns; the better of as-is and mirrored). Random bar pairs that are not in any
 * family, as far apart, are the baseline.
 *
 *   npx tsx scripts/bench/phrase-bench.ts DATA_DIR [--songs 120] [--keys 4,7]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { analyzePhrases, PHRASES, type Bar } from '../../src/automap/phrases';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv.find((a, i) => !a.startsWith('--') && !['--songs', '--keys', '--floor', '--same', '--dump'].includes(argv[i - 1]))!;
const want = Number(opt('songs', '120')), KEYS = opt('keys', '4,7').split(',').map(Number);
// --floor X --same Y: the repeat threshold's floor and the 'same' bar similarity (PHRASES)
if (argv.includes('--floor')) PHRASES.floor = Number(opt('floor', '0.6'));
if (argv.includes('--same')) PHRASES.same = Number(opt('same', '0.9'));
const decode = (p: string) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-i', p, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }); const b = r.stdout as Buffer; return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice(); };
let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

/** a bar's notes as position keys (1/12 beat) and position+column keys */
function barNotes(m: Beatmap, b: Bar, keys: number) {
  const step = b.beatLength / 12, pos = new Set<number>(), pc = new Set<string>(), pcMirror = new Set<string>();
  for (const n of m.notes) {
    if (n.time < b.t0 - step / 2 || n.time >= b.t1 - step / 2) continue;
    const p = Math.round((n.time - b.t0) / step);
    pos.add(p); pc.add(`${p}:${n.column}`); pcMirror.add(`${p}:${keys - 1 - n.column}`);
  }
  return { pos, pc, pcMirror };
}
const jac = <T>(a: Set<T>, b: Set<T>) => { if (!a.size && !b.size) return NaN; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
function compare(m: Beatmap, keys: number, x: Bar, y: Bar) {
  const A = barNotes(m, x, keys), B = barNotes(m, y, keys);
  return { rhythm: jac(A.pos, B.pos), pattern: Math.max(jac(A.pc, B.pc), jac(A.pcMirror, B.pc)) };
}
const acc = { rep: { r: [] as number[], p: [] as number[] }, base: { r: [] as number[], p: [] as number[] }, same: { r: [] as number[], p: [] as number[] }, changed: { r: [] as number[], p: [] as number[] } };
let songs = 0, withFam = 0, covered = 0, totalBars = 0, fams = 0;
const pairs: { sim: number; occSim: number; rhythm: number; pattern: number }[] = [];
for (const set of readdirSync(dir).sort()) {
  if (songs >= want) break;
  const p = join(dir, set);
  try { if (!statSync(p).isDirectory()) continue; } catch { continue; }
  const files = readdirSync(p), audio = files.find((f) => /\.(opus|mp3|ogg|wav|flac)$/i.test(f));
  if (!audio) continue;
  let chart: Beatmap | null = null;
  for (const f of files.filter((x) => x.endsWith('.osu'))) {
    try { const m = parseOsu(readFileSync(join(p, f), 'utf8')); if (KEYS.includes(getKeys(m)) && m.notes.length > 300 && (!chart || m.notes.length > chart.notes.length)) chart = m; } catch { /* skip */ }
  }
  if (!chart) continue;
  const reds = redLines(chart).filter((r) => r.beatLength > 0);
  if (!reds.length || reds.some((r) => r.meter !== 3 && r.meter !== 4)) continue;
  const pcm = decode(join(p, audio)), a = analyze(pcm, 22050);
  const ph = analyzePhrases(a, pcm, 22050, reds.map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })));
  songs++;
  const keys = getKeys(chart);
  // only bars the chart actually maps
  const first = chart.notes[0]?.time ?? 0, last = chart.notes[chart.notes.length - 1]?.time ?? 0;
  const mapped = (b: Bar) => b.t0 >= first - 1 && b.t1 <= last + 1;
  const inFam = new Set<number>();
  if (ph.families.length) withFam++;
  for (const f of ph.families) {
    fams++;
    const o0 = f.occurrences[0];
    for (const o of f.occurrences) for (let k = 0; k < o.bars; k++) inFam.add(o.bar + k);
    for (const o of f.occurrences.slice(1)) for (let k = 0; k < Math.min(o.bars, o0.bars); k++) {
      const x = ph.bars[o0.bar + k], y = ph.bars[o.bar + k];
      if (!x || !y || !mapped(x) || !mapped(y)) continue;
      const c = compare(chart, keys, x, y);
      if (Number.isNaN(c.rhythm)) continue;
      acc.rep.r.push(c.rhythm); acc.rep.p.push(c.pattern);
      pairs.push({ sim: o.perBar[k], occSim: o.similarity, rhythm: c.rhythm, pattern: c.pattern });
      const g = o.kind === 'same' ? acc.same : acc.changed; g.r.push(c.rhythm); g.p.push(c.pattern);
      // baseline: a random pair of mapped bars outside families, as far apart
      const lag = o.bar - o0.bar;
      for (let tries = 0; tries < 20; tries++) {
        const i = Math.floor(rnd() * (ph.bars.length - lag));
        if (inFam.has(i) || inFam.has(i + lag) || !mapped(ph.bars[i]) || !mapped(ph.bars[i + lag]) || ph.bars[i].meter !== ph.bars[i + lag].meter) continue;
        const cb = compare(chart, keys, ph.bars[i], ph.bars[i + lag]);
        if (!Number.isNaN(cb.rhythm)) { acc.base.r.push(cb.rhythm); acc.base.p.push(cb.pattern); }
        break;
      }
    }
  }
  const mb = ph.bars.filter(mapped).length;
  totalBars += mb; covered += [...inFam].filter((i) => ph.bars[i] && mapped(ph.bars[i])).length;
  if (songs % 20 === 0) process.stderr.write(`${songs} songs\n`);
}
const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
console.log(`${songs} songs (${KEYS.join('/')}K), ${withFam} with repeats, ${fams} families, ${(covered / Math.max(1, totalBars) * 100).toFixed(0)}% of mapped bars in a family`);
// chart agreement by the bar's audio similarity (where do mappers start charting repeats alike?)
for (const [lo, hi] of [[0, 0.7], [0.7, 0.8], [0.8, 0.85], [0.85, 0.9], [0.9, 0.95], [0.95, 1.01]]) {
  const g = pairs.filter((x) => x.sim >= lo && x.sim < hi);
  if (g.length) console.log(`bar similarity ${lo.toFixed(2)}-${Math.min(1, hi).toFixed(2)}: ${String(g.length).padStart(5)} pairs, rhythm ${mean(g.map((x) => x.rhythm)).toFixed(3)}, pattern ${mean(g.map((x) => x.pattern)).toFixed(3)}`);
}
if (opt('dump', '')) writeFileSync(opt('dump', ''), JSON.stringify(pairs));
for (const [k, v] of Object.entries(acc)) console.log(`${k.padEnd(8)} bar pairs ${String(v.r.length).padStart(5)}: rhythm Jaccard ${mean(v.r).toFixed(3)}, pattern Jaccard ${mean(v.p).toFixed(3)}`);
