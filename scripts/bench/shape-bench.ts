/**
 * Shape analysis (src/analysis/shapes.ts) checks.
 *   validate: the generator knows which pattern family it placed on each row; how often does the
 *             analysis name that figure? (held-out songs' audio, Quick rules, every style)
 *   compare:  shapes and dimensions of ranked charts against generated ones at the same stars
 *             (held-out songs).
 *
 *   npx tsx scripts/bench/shape-bench.ts validate DATA_DIR --keys 7 [--songs 6]
 *   npx tsx scripts/bench/shape-bench.ts compare DATA_DIR --keys 7 [--max 40] [--min-stars 0]
 *   npx tsx scripts/bench/shape-bench.ts defaults DATA_DIR [DATA_DIR...] [--merge]   ranked shape mix per key count and
 *             star range (training songs) -> src/analysis/shapedefaults.ts
 */
import { RANKED_SHAPE_MIX } from '../../src/analysis/shapedefaults';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { generateFromAnalysis, _setPlaceTrace } from '../../src/automap/generate';
import { _setCoherentFigures, _setStreamPreference } from '../../src/automap/patternize';
import { generateForStars } from '../../src/automap/target';
import { starRating } from '../../src/analysis/difficulty';
import { analyzeShapes, SHAPES, MIX_SHAPES, shapeMixOf, type Shape } from '../../src/analysis/shapes';
import { writeFileSync, statSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const mode = argv[0], dir = argv[1], K = Number(opt('keys', '7'));
if (argv.includes('--coherent')) _setCoherentFigures(true);
if (argv.includes('--stream-hand') || argv.includes('--stream-local') || argv.includes('--stream-run')) _setStreamPreference(Number(opt('stream-hand', '40')), Number(opt('stream-local', '0')), Number(opt('stream-run', '0')));
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
function songs(max: number, minStars: number) {
  const out: { set: string; audio: string; ref: Beatmap; stars: number }[] = [];
  for (const set of readdirSync(dir).sort()) {
    if (out.length >= max) break;
    if (Number(set.split(' ')[0]) % 3 !== 0) continue;
    let files: string[]; try { files = readdirSync(join(dir, set)); } catch { continue; }
    const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
    const c = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(dir, set, f), 'utf8')); } catch { return null; } })
      .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.2)
      .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s)[0];
    if (c) out.push({ set, audio, ref: c.m, stars: c.s });
  }
  return out;
}

if (mode === 'validate') {
  // generator family -> the shape it should read as
  const expect: Record<string, Shape[]> = {
    roll: ['roll'], chordroll: ['chordroll'], trill: ['trill'], minitrill: ['trill'], jumptrill: ['jumptrill'], splittrill: ['splittrill'],
    bracket: ['bracket'], chordjack: ['chordjack'], anchor: ['anchor'], stream: ['stream'], jumpstream: ['chordstream', 'stream'],
  };
  const conf: Record<string, Record<string, number>> = {};
  for (const s of songs(Number(opt('songs', '6')), 0)) {
    const red = redLines(s.ref)[0];
    const a = analyze(decode(join(dir, s.set, s.audio)), 22050);
    for (const style of ['balanced', 'stream', 'jumpstream', 'chordjack', 'tech'] as const) for (const difficulty of ['hard', 'expert'] as const) {
      const trace: { t: number; family: string }[] = [];
      _setPlaceTrace(trace);
      const m = generateFromAnalysis(a, { keys: K, style, difficulty, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, lnRatio: 0 });
      _setPlaceTrace(null);
      const sh = analyzeShapes(m);
      const at = new Map(sh.times.map((t, i) => [t, sh.labels[i]]));
      // only figures that last: rows of a family instance that spans 4+ rows (the generator may
      // switch family after one beat, which is no figure at all)
      const runLen = new Map<string, number>();
      for (const { family } of trace) runLen.set(family, (runLen.get(family) ?? 0) + 1);
      for (const { t, family: tag } of trace) {
        const family = tag.split('#')[0];
        const l = at.get(t); if (!l || family === 'free' || family === 'slow' || (runLen.get(tag) ?? 0) < 4) continue;
        (conf[family] ??= {})[l] = (conf[family][l] ?? 0) + 1;
      }
    }
    process.stdout.write('.');
  }
  console.log(`\n${K}K: rows by the generator's family (rows), and how the shape analysis reads them`);
  for (const [fam, c] of Object.entries(conf).sort()) {
    const tot = Object.values(c).reduce((x, y) => x + y, 0);
    const hit = (expect[fam] ?? []).reduce((x, s) => x + (c[s] ?? 0), 0);
    const top = Object.entries(c).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([s, v]) => `${s} ${(v / tot).toFixed(2)}`).join(', ');
    console.log(`  ${fam.padEnd(11)} ${String(tot).padStart(6)} rows  read as intended ${(hit / tot).toFixed(2)}   (${top})`);
  }
} else if (mode === 'compare') {
  const acc = { ranked: { share: {} as Record<string, number[]>, dims: {} as Record<string, number[]> }, generated: { share: {} as Record<string, number[]>, dims: {} as Record<string, number[]> } };
  const push = (who: 'ranked' | 'generated', m: Beatmap) => {
    const r = analyzeShapes(m);
    for (const s of SHAPES) (acc[who].share[s] ??= []).push(r.share[s]);
    for (const [k, v] of Object.entries(r.dims)) {
      if (typeof v === 'number') (acc[who].dims[k] ??= []).push(v);
      else for (const [sk, sv] of Object.entries(v)) (acc[who].dims[`snap ${sk}`] ??= []).push(sv as number);
    }
  };
  const list = songs(Number(opt('max', '40')), Number(opt('min-stars', '0')));
  for (const s of list) {
    const red = redLines(s.ref)[0];
    const a = analyze(decode(join(dir, s.set, s.audio)), 22050);
    push('ranked', s.ref);
    push('generated', generateForStars(a, { keys: K, targetStars: s.stars, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, lnRatio: 0, style: 'auto' }).map);
    process.stdout.write('.');
  }
  const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
  console.log(`\n${list.length} songs, ${K}K: ranked / generated`);
  console.log('shares of rows');
  for (const s of SHAPES) console.log(`  ${s.padEnd(13)} ${mean(acc.ranked.share[s]).toFixed(3)} / ${mean(acc.generated.share[s]).toFixed(3)}`);
  console.log('dimensions');
  for (const k of Object.keys(acc.ranked.dims)) console.log(`  ${k.padEnd(17)} ${mean(acc.ranked.dims[k]).toFixed(3)} / ${mean(acc.generated.dims[k]).toFixed(3)}`);
}
else if (mode === 'defaults') {
  const BINS = [0, 3, 5, 7];
  const binOf = (st: number) => { let b = 0; for (let i = 0; i < BINS.length; i++) if (st >= BINS[i]) b = i; return b; };
  const acc: Record<string, { sum: number[]; n: number }> = {};
  const seen = new Set<number>();
  for (const d of argv.slice(1).filter((x) => !x.startsWith('--'))) for (const set of readdirSync(d).sort()) {
    const id = Number(set.split(' ')[0]);
    if (!Number.isFinite(id) || id % 3 === 0 || seen.has(id)) continue;
    seen.add(id);
    let files: string[]; try { if (!statSync(join(d, set)).isDirectory()) continue; files = readdirSync(join(d, set)); } catch { continue; }
    for (const f of files.filter((x) => x.endsWith('.osu'))) {
      let m; try { m = parseOsu(readFileSync(join(d, set, f), 'utf8')); } catch { continue; }
      if (m.notes.length < 150 || redLines(m).length !== 1 || m.notes.filter(isLN).length / m.notes.length >= 0.2) continue;
      const mix = shapeMixOf(analyzeShapes(m).share);
      const e = (acc[`${getKeys(m)}|${binOf(starRating(m).stars)}`] ??= { sum: MIX_SHAPES.map(() => 0), n: 0 });
      MIX_SHAPES.forEach((s, i) => { e.sum[i] += mix[s]; }); e.n++;
    }
  }
  // --merge: keep the existing entries and add / replace only the key counts measured here
  const merge = argv.includes('--merge');
  const measuredKeys = new Set(Object.keys(acc).map((k) => k.split('|')[0]));
  const out: Record<string, number[]> = merge ? Object.fromEntries(Object.entries(RANKED_SHAPE_MIX).filter(([k]) => !measuredKeys.has(k.split('|')[0]))) : {};
  for (const [k, e] of Object.entries(acc)) if (e.n >= 15) out[k] = e.sum.map((v) => +(v / e.n).toFixed(3));
  for (const k of Object.keys(out).sort()) console.log(k.padEnd(6), (acc[k] ? `n ${acc[k].n}` : `kept`).padEnd(7), MIX_SHAPES.map((s, i) => `${s} ${out[k][i].toFixed(2)}`).join('  '));
  writeFileSync('src/analysis/shapedefaults.ts', `/**
 * Ranked charts' shape mix (shapes.ts MIX_SHAPES order) per "keys|star range" (ranges from 0, 3, 5 and 7
 * stars), rice charts of ${merge ? 'the earlier training songs plus ' : ''}${seen.size} training songs (beatmap set id % 3 != 0), groups of 15+ charts.
 * Generated by scripts/bench/shape-bench.ts defaults; the default target of the shape mix panel.
 */
export const SHAPE_STAR_BINS = [0, 3, 5, 7];
export const RANKED_SHAPE_MIX: Record<string, number[]> = ${JSON.stringify(out)};
`);
  console.log('wrote src/analysis/shapedefaults.ts');
}
