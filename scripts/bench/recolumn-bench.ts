/**
 * Are the generator's column choices harder per note than a ranked mapper's? Keep a ranked chart's
 * rows (times and chord sizes), let the pattern engine (patternize.ts placeColumns) choose the
 * columns again, and compare star ratings and the column habits (lane movement between rows,
 * jacks, rows with both hands). Random columns are a reference point. Held-out songs only.
 *
 *   npx tsx scripts/bench/recolumn-bench.ts DATA_DIR --keys 7 [--max 60] [--min-stars 5]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseOsu, getKeys, isLN, makeNote, sortNotes, cloneBeatmap, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { starRating } from '../../src/analysis/difficulty';
import { STYLES, placeColumns, type PlannedRow, type Style } from '../../src/automap/patternize';
import { rng } from '../../src/core/rng';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '60')), minStars = Number(opt('min-stars', '5'));

function habits(m: Beatmap) {
  const rows = new Map<number, number[]>();
  for (const n of m.notes) (rows.get(n.time) ?? rows.set(n.time, []).get(n.time)!).push(n.column);
  const r = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  const mid = (K - 1) / 2, centre = (c: number[]) => c.reduce((s, x) => s + x, 0) / c.length;
  let move = 0, jacks = 0, two = 0;
  r.forEach((c, i) => {
    if (c.some((x) => x < mid) && c.some((x) => x > mid)) two++;
    if (i) { move += Math.abs(centre(c) - centre(r[i - 1])) / (K - 1); if (c.some((x) => r[i - 1].includes(x))) jacks++; }
  });
  return { movement: move / Math.max(1, r.length - 1), jacks: jacks / Math.max(1, r.length - 1), twoHands: two / r.length };
}

type Variant = { name: string; make: (ref: Beatmap, plan: PlannedRow[], beat: number) => number[][] };
const engine = (style: Style, jackBeats: number): Variant['make'] => (ref, plan, beat) =>
  placeColumns(plan.map((p) => ({ ...p })), { keys: K, beatLen: beat, style: STYLES[style], pitchFollow: 0, rand: rng(7), minJackGap: Math.max(beat * jackBeats - 3, 60) });
const variants: Variant[] = [
  { name: 'engine balanced, jacks >= 1/2 beat', make: engine('balanced', 0.5) },
  { name: 'engine balanced, jacks >= 1/4 beat', make: engine('balanced', 0.25) },
  { name: 'engine chordjack, jacks >= 1/4 beat', make: engine('chordjack', 0.25) },
  { name: 'random columns', make: (ref, plan) => { const rand = rng(7); return plan.map((p) => { const c = [...Array(K).keys()]; for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c.slice(0, p.size); }); } },
];

const acc: Record<string, { stars: number[]; movement: number[]; jacks: number[]; twoHands: number[] }> = {};
const add = (name: string, stars: number, h: ReturnType<typeof habits>) => {
  const a = (acc[name] ??= { stars: [], movement: [], jacks: [], twoHands: [] });
  a.stars.push(stars); a.movement.push(h.movement); a.jacks.push(h.jacks); a.twoHands.push(h.twoHands);
};
let songs = 0;
for (const set of readdirSync(dir).sort()) {
  if (songs >= max) break;
  if (Number(set.split(' ')[0]) % 3 !== 0) continue;
  const p = join(dir, set); let files: string[]; try { files = readdirSync(p); } catch { continue; }
  const ref = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
    .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.05)
    .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s)[0];
  if (!ref) continue;
  const red = redLines(ref.m)[0], beat = red.beatLength;
  const byT = new Map<number, number>(); for (const n of ref.m.notes) byT.set(n.time, (byT.get(n.time) ?? 0) + 1);
  const plan: PlannedRow[] = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, size]) => {
    const b = (t - red.time) / beat; const bi = Math.floor(b + 1e-6);
    return { t, size, centroid: 0.5, beatFrac: Math.round((b - bi) * 48) / 48, beatIndex: bi };
  });
  add('ranked', ref.s, habits(ref.m));
  for (const v of variants) {
    const cols = v.make(ref.m, plan, beat);
    const m = cloneBeatmap(ref.m);
    m.notes = sortNotes(plan.flatMap((r, i) => cols[i].map((c) => makeNote(r.t, c))));
    add(v.name, starRating(m).stars, habits(m));
  }
  songs++;
  process.stdout.write(`\r${songs} songs`);
}
console.log(`\n${songs} songs (${K}K, ${minStars}+ stars, rice): same rows, other columns`);
const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
const base = acc.ranked.stars;
console.log('columns by                              stars   vs ranked   movement  jacks  twoHands');
for (const [name, a] of Object.entries(acc)) {
  const d = a.stars.map((s, i) => s - base[i]);
  console.log(`${name.padEnd(38)} ${mean(a.stars).toFixed(2).padStart(6)}  ${(mean(d) >= 0 ? '+' : '') + mean(d).toFixed(2)} (${d.filter((x) => x > 0.05).length} up)  ${mean(a.movement).toFixed(3).padStart(8)}  ${mean(a.jacks).toFixed(3)}  ${mean(a.twoHands).toFixed(3)}`);
}
