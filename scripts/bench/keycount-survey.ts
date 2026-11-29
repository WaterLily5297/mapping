/**
 * Survey of osu!mania key counts in the project-riz/osu-beatmaps dataset (ranked / approved /
 * qualified / loved maps of all modes): streams the given shards, reads only the json of each
 * sample, and counts mania maps per key count, status and star band. Nothing is written but the
 * summary.
 *
 *   npx tsx scripts/bench/keycount-survey.ts --shards 0,10,20,30 --out survey.json
 */
import { writeFileSync } from 'node:fs';
import { readTar, openUrl, shardUrl, type ApiBeatmap } from '../../src/data/fetch';
import { parseOsu, getKeys } from '../../src/core/beatmap';
import { starRating } from '../../src/analysis/difficulty';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const shards = (opt('shards') ?? '0').split(',').map(Number);
const out = opt('out');
/** with --maps FILE: per-map stats from the chart text (rows per second, notes per row, Star Rating Rebirth; specialStyle = the N+1 scratch-column layout) */
const mapsOut = opt('maps');
/** key counts without per-map stats (--skip-stats 4,7: plenty of those elsewhere) */
const SKIP_STATS = (opt('skip-stats') ?? '').split(',').filter(Boolean).map(Number);
const perMap: { id: number; set: number; keys: number; status: number; osuStars: number; srr: number; rowsPerSec: number; notesPerRow: number; chordShare: number; ln: number; specialStyle: boolean }[] = [];

type Row = { maps: number; sets: Set<number>; status: Record<string, number>; stars: number[]; ln: number[]; mappers: Set<string> };
const by = new Map<number, Row>();
let scanned = 0, mania = 0;
for (const shard of shards) {
  const conn = openUrl(shardUrl('compressed', shard));
  try {
  for await (const { name, data } of readTar(conn.stream)) {
    if (!name.endsWith('.json')) continue;
    let j: { beatmaps: ApiBeatmap[] };
    try { j = JSON.parse(data.toString('utf8').replace(/:\s*(NaN|-?Infinity)(?=\s*[,}\]])/g, ': null')); } catch { continue; }
    for (const b of j.beatmaps) {
      scanned++;
      if (Number(b.mode) !== 3) continue;
      mania++;
      const k = Math.round(Number(b.diff_size));
      const r = by.get(k) ?? { maps: 0, sets: new Set(), status: {}, stars: [], ln: [], mappers: new Set() };
      r.maps++; r.sets.add(Number(b.beatmapset_id)); r.mappers.add(String(b.creator));
      const st = ({ 1: 'ranked', 2: 'approved', 3: 'qualified', 4: 'loved' } as Record<string, string>)[String(b.approved)] ?? String(b.approved);
      r.status[st] = (r.status[st] ?? 0) + 1;
      r.stars.push(Number(b.difficultyrating) || 0);
      const tot = Number(b.count_normal) + Number(b.count_slider);
      r.ln.push(tot ? Number(b.count_slider) / tot : 0);
      by.set(k, r);
      if (mapsOut && b.content && !SKIP_STATS.includes(k)) {
        try {
          const m = parseOsu(b.content);
          if (m.notes.length >= 50) {
            const rows = new Map<number, number>(); for (const n of m.notes) rows.set(n.time, (rows.get(n.time) ?? 0) + 1);
            let t0 = Infinity, t1 = -Infinity; for (const n of m.notes) { if (n.time < t0) t0 = n.time; if (n.time > t1) t1 = n.time; }
            perMap.push({ id: Number(b.beatmap_id), set: Number(b.beatmapset_id), keys: getKeys(m), status: Number(b.approved), osuStars: +Number(b.difficultyrating).toFixed(2),
              srr: +starRating(m).stars.toFixed(2), rowsPerSec: +(rows.size / Math.max(1, (t1 - t0) / 1000)).toFixed(2), notesPerRow: +(m.notes.length / rows.size).toFixed(3),
              chordShare: +([...rows.values()].filter((c) => c > 1).length / rows.size).toFixed(3), ln: +(tot ? Number(b.count_slider) / tot : 0).toFixed(3),
              specialStyle: /SpecialStyle:\s*1/.test(b.content) });
          }
        } catch { /* unreadable chart */ }
      }
    }
  }
  } catch (e) { console.log(`shard ${shard}: stream broke (${(e as Error).message}); counted what arrived`); }
  conn.close();
  if (mapsOut) writeFileSync(mapsOut, JSON.stringify(perMap));
  if (out) writeFileSync(out, JSON.stringify({ shards: shards.slice(0, shards.indexOf(shard) + 1), scanned, mania, rows: summary() }, null, 2));
  console.log(`shard ${shard}: ${scanned} maps scanned, ${mania} mania`);
}
function summary() {
const med = (x: number[]) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const rows = [...by.entries()].sort((a, b) => a[0] - b[0]).map(([k, r]) => ({
  keys: k, maps: r.maps, sets: r.sets.size, mappers: r.mappers.size, status: r.status,
  starsMedian: +med(r.stars).toFixed(2), stars6plus: r.stars.filter((s) => s >= 6).length, lnMedian: +med(r.ln).toFixed(2),
}));
return rows;
}
const rows = summary();
console.log('keys   maps   sets  mappers  6*+  stars(med)  LN(med)  status');
for (const r of rows) console.log(`${String(r.keys).padStart(3)}K ${String(r.maps).padStart(6)} ${String(r.sets).padStart(6)} ${String(r.mappers).padStart(8)} ${String(r.stars6plus).padStart(4)} ${String(r.starsMedian).padStart(11)} ${String(r.lnMedian).padStart(8)}  ${JSON.stringify(r.status)}`);
if (out) writeFileSync(out, JSON.stringify({ shards, scanned, mania, rows }, null, 2));
if (mapsOut) writeFileSync(mapsOut, JSON.stringify(perMap));
