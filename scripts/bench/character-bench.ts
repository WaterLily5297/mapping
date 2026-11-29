/**
 * How does the chart's character (not its density) change with the music's state? Per measure:
 *   spread     mean distance of notes from the lane centre, 0..1
 *   movement   mean lane distance between consecutive rows, in lanes / (K-1)
 *   turns      share of rows where the movement reverses direction
 *   symmetry   share of chord rows whose shape is its own mirror
 *   jacks      share of rows repeating a column of the previous row
 *   twoHands   share of rows with notes in both hands
 *   ln         share of notes that are long notes
 *   rows       rows per 1/4 beat (density); chords: share of rows with 2+ notes; twoHandChords: share
 *              of chord rows spread over both hands
 * Measures are grouped by the music's energy (energy.ts, quartiles within the song: calm .. peak)
 * and by rising energy (tension: the next 2 measures louder by > 0.4 z). Reported for the generated
 * chart and the ranked map, so their profiles across the groups can be compared.
 *
 *   npx tsx scripts/bench/character-bench.ts DATA_DIR --keys 7 [--max 40] [--min-stars 0]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, detectOnsets } from '../../src/automap/analysis';
import { energyCurve } from '../../src/automap/energy';
import { generateForStars, _setEnergyChordsAfterSearch } from '../../src/automap/target';
import { _setExpression, _setChordByEnergy, _setFitChordsToKeys, _setGridTargets } from '../../src/automap/generate';
import { starRating } from '../../src/analysis/difficulty';

const argv = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dataDir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '40')), minStars = Number(opt('min-stars', '0'));
if (argv.includes('--chord-by-energy')) _setChordByEnergy(true);
if (argv.includes('--grid-targets')) _setGridTargets(true);
if (argv.includes('--energy-after')) _setEnergyChordsAfterSearch(true);
if (argv.includes('--no-fit-chords')) _setFitChordsToKeys(false);
_setExpression(Number(opt('chord-energy', '0')), Number(opt('ln-calm', '0')), process.argv.includes('--calm-only'));
const FEATS = ['rows', 'chords', 'spread', 'movement', 'turns', 'symmetry', 'jacks', 'twoHands', 'twoHandChords', 'ln'] as const;
type Feat = (typeof FEATS)[number];
const GROUPS = ['calm', 'low', 'high', 'peak', 'tension'] as const;
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
function measureFeats(map: Beatmap, t0: number, len: number): Record<Feat, number> | null {
  const ns = map.notes.filter((n) => n.time >= t0 && n.time < t0 + len);
  if (ns.length < 4) return null;
  const rows = new Map<number, number[]>(); for (const n of ns) (rows.get(n.time) ?? rows.set(n.time, []).get(n.time)!).push(n.column);
  const r = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  const mid = (K - 1) / 2, half = Math.max(1, (K - 1) / 2);
  const centre = (c: number[]) => c.reduce((s, x) => s + x, 0) / c.length;
  let move = 0, turns = 0, sym = 0, chords = 0, jacks = 0, two = 0, twoC = 0, lastDir = 0;
  r.forEach((c, i) => {
    if (c.length > 1) { chords++; const set = new Set(c); if (c.every((x) => set.has(K - 1 - x))) sym++; if (c.some((x) => x < mid) && c.some((x) => x > mid)) twoC++; }
    if (c.some((x) => x < mid) && c.some((x) => x > mid)) two++;
    if (i > 0) {
      const d = centre(c) - centre(r[i - 1]); move += Math.abs(d);
      const dir = Math.sign(d); if (dir && lastDir && dir !== lastDir) turns++; if (dir) lastDir = dir;
      if (c.some((x) => r[i - 1].includes(x))) jacks++;
    }
  });
  const n = r.length;
  return { rows: n / 16, chords: chords / n, twoHandChords: chords ? twoC / chords : 0, spread: ns.reduce((s, x) => s + Math.abs(x.column - mid), 0) / ns.length / half, movement: move / Math.max(1, n - 1) / Math.max(1, K - 1), turns: turns / Math.max(1, n - 2), symmetry: chords ? sym / chords : 0, jacks: jacks / Math.max(1, n - 1), twoHands: two / n, ln: ns.filter(isLN).length / ns.length };
}
const acc = { gen: {} as Record<string, Record<Feat, number[]>>, ref: {} as Record<string, Record<Feat, number[]>> };
for (const who of ['gen', 'ref'] as const) for (const g of GROUPS) { acc[who][g] = {} as Record<Feat, number[]>; for (const f of FEATS) acc[who][g][f] = []; }
let songs = 0;
for (const set of readdirSync(dataDir).sort()) {
  if (songs >= max) break;
  const p = join(dataDir, set); let files: string[]; try { files = readdirSync(p); } catch { continue; }
  const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
  const cands = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
    .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.2)
    .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s);
  if (!cands.length) continue;
  const { m: ref, s: target } = cands[0];
  const red = redLines(ref)[0], len = red.beatLength * 4;
  const a = analyze(decode(join(p, audio)), 22050);
  const gen = generateForStars(a, { keys: K, targetStars: target, seed: 7, bpm: 60000 / red.beatLength, offset: red.time, lnRatio: 0.25, style: 'auto' }).map;
  const t0 = Math.min(...ref.notes.map((n) => n.time)), t1 = Math.max(...ref.notes.map((n) => n.time));
  const first = red.time + Math.floor((t0 - red.time) / len) * len;
  const { starts, energy } = energyCurve(a, detectOnsets(a, 0.5), len, red.time, first, t1);
  const sorted = [...energy].sort((x, y) => x - y), qq = (p2: number) => sorted[Math.floor(p2 * (sorted.length - 1))];
  starts.forEach((s, i) => {
    const e = energy[i];
    const grp = (energy[i + 2] ?? -Infinity) - e > 0.4 && (energy[i + 1] ?? -Infinity) > e ? 'tension' : e <= qq(0.25) ? 'calm' : e <= qq(0.5) ? 'low' : e <= qq(0.75) ? 'high' : 'peak';
    for (const [who, m] of [['gen', gen], ['ref', ref]] as const) {
      const f = measureFeats(m, s, len); if (!f) continue;
      for (const k of FEATS) acc[who][grp][k].push(f[k]);
    }
  });
  songs++;
  process.stdout.write(`\r${songs} songs`);
  if (opt('engine') === 'hybrid') void 0;
}
console.log(`\n${songs} songs (${K}K${minStars ? `, ${minStars}+ stars` : ''}); per energy group: generated / ranked`);
const avg = (xs: number[]) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : NaN);
console.log(`${'feature'.padEnd(10)}${GROUPS.map((g) => g.padStart(14)).join('')}`);
for (const f of FEATS) console.log(`${f.padEnd(10)}${GROUPS.map((g) => `${avg(acc.gen[g][f]).toFixed(2)} / ${avg(acc.ref[g][f]).toFixed(2)}`.padStart(14)).join('')}`);
console.log(`measures  ${GROUPS.map((g) => `${acc.gen[g].spread.length} / ${acc.ref[g].spread.length}`.padStart(14)).join('')}`);
// one number: mean |generated - ranked| over the features (rows excluded: the star search sets it) and groups
const prof = FEATS.filter((f) => f !== 'rows').flatMap((f) => GROUPS.map((g) => Math.abs(avg(acc.gen[g][f]) - avg(acc.ref[g][f])))).filter(Number.isFinite);
console.log(`profile gap ${(prof.reduce((x, y) => x + y, 0) / prof.length).toFixed(4)}`);
