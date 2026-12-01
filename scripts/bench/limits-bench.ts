/**
 * Playability limits of ranked charts by key count and star band: per chart, the 5th percentile of the time
 * between two notes in a lane and between two rows, and the 98th percentile chord size (medians per band).
 * Used for RANKED_LIMITS in src/automap/sounddriven.ts.
 *
 *   npx tsx scripts/bench/limits-bench.ts DATA_DIR [DATA_DIR...]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseOsu, getKeys } from '../../src/core/beatmap';
import { starRating } from '../../src/analysis/difficulty';
const dirs = process.argv.slice(2);
const buckets = new Map<string, { jack: number[]; row: number[]; chord: number[] }>();
for (const dir of dirs) for (const d of readdirSync(dir)) {
  const p = join(dir, d); if (!statSync(p).isDirectory()) continue;
  for (const f of readdirSync(p).filter((x) => x.endsWith('.osu'))) {
    let m; try { m = parseOsu(readFileSync(join(p, f), 'utf8')); } catch { continue; }
    const K = getKeys(m);
    if (m.notes.length < 200) continue;
    const st = starRating(m).stars, b = `${K}K ${Math.min(8, Math.max(1, Math.floor(st)))}`;
    const B = buckets.get(b) ?? { jack: [], row: [], chord: [] }; buckets.set(b, B);
    const byLane: number[][] = Array.from({ length: K }, () => []);
    const rows = new Map<number, number>();
    for (const n of m.notes) { byLane[n.column]?.push(n.time); rows.set(n.time, (rows.get(n.time) ?? 0) + 1); }
    const q = (x: number[], p: number) => { const s = [...x].sort((a, c) => a - c); return s[Math.floor(p * (s.length - 1))]; };
    const jacks: number[] = []; for (const l of byLane) { l.sort((a, c) => a - c); for (let i = 1; i < l.length; i++) jacks.push(l[i] - l[i - 1]); }
    const rt = [...rows.keys()].sort((a, c) => a - c); const gaps: number[] = []; for (let i = 1; i < rt.length; i++) gaps.push(rt[i] - rt[i - 1]);
    B.jack.push(q(jacks, 0.05)); B.row.push(q(gaps, 0.05)); B.chord.push(q([...rows.values()], 0.98));
  }
}
const med = (x: number[]) => { const s = [...x].sort((a, c) => a - c); return s[s.length >> 1]; };
for (const [b, B] of [...buckets.entries()].sort((x, y) => parseInt(x[0]) - parseInt(y[0]) || x[0].localeCompare(y[0]))) console.log(`${b}-${Number(b.split(' ')[1]) + 1} stars: ${B.jack.length} charts; per chart 5th percentile of the lane repeat ${med(B.jack)} ms, of the gap between rows ${med(B.row)} ms; 98th percentile chord ${med(B.chord)}`);
