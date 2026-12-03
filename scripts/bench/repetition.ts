/**
 * Loops in charts: how many bars only repeat a pattern that already played twice, the longest loop
 * and the longest run of identical bars, before and after varyRepetition (src/automap/repetition.ts).
 * Works on any .osu or .osz (every difficulty); nothing is written unless --out is given.
 *
 *   npx tsx scripts/bench/repetition.ts CHART.osz [more.osu ...] [--stars 7.2] [--out DIR]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { parseOsu, writeOsu, getKeys } from '../../src/core/beatmap';
import { starRating } from '../../src/analysis/difficulty';
import { limits } from '../../src/automap/sounddriven';
import { measureRepetition, varyRepetition } from '../../src/automap/repetition';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const files = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
if (!files.length) { console.error('usage: npx tsx scripts/bench/repetition.ts CHART.osz|CHART.osu ... [--stars X] [--out DIR]'); process.exit(1); }
const out = opt('out');
if (out) mkdirSync(out, { recursive: true });

for (const f of files) {
  const charts: [string, string][] = f.endsWith('.osz')
    ? Object.entries(unzipSync(readFileSync(f))).filter(([n]) => n.endsWith('.osu')).map(([n, b]) => [n, strFromU8(b)])
    : [[basename(f), readFileSync(f, 'utf8')]];
  for (const [name, text] of charts) {
    const m = parseOsu(text);
    const K = getKeys(m);
    const red = m.timingPoints.find((t) => t.uninherited && t.beatLength > 0);
    if (!red) { console.log(`${name}: no red line`); continue; }
    const o = { keys: K, barMs: red.beatLength * Math.max(1, Math.round(red.meter || 4)), offset: red.time };
    const stars = Number(opt('stars')) || starRating(m).stars;
    const before = measureRepetition(m.notes, o);
    const rep = varyRepetition(m.notes, { ...o, jackMs: limits(stars, K).jackMs });
    const after = measureRepetition(m.notes, o);
    console.log(`${name} (${K}K, ${before.bars} bars)`);
    console.log(`  before: ${before.overRepeatBars} bars only loop · longest loop ${before.longestLoopBars} bars · ${before.identicalBarRun} identical bars in a row`);
    console.log(`  after:  ${after.overRepeatBars} bars only loop · longest loop ${after.longestLoopBars} bars · ${after.identicalBarRun} identical bars in a row (${rep.barsVaried} varied, ${rep.barsKept} kept)`);
    if (out) writeFileSync(join(out, name), writeOsu(m));
  }
}
