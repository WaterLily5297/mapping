/**
 * Shapes of AI sections (compare-ai.ts runs) against the same windows of the ranked charts.
 *
 *   npx tsx scripts/bench/ai-shapes.ts DATA_DIR RUN_DIR [RUN_DIR...]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseOsu, type Beatmap } from '../../src/core/beatmap';
import { analyzeShapes, shapeMixOf, MIX_SHAPES } from '../../src/analysis/shapes';
const [dataDir, ...runs] = process.argv.slice(2);
const sets = readdirSync(dataDir);
const cut = (m: Beatmap, t0: number, t1: number) => ({ ...m, notes: m.notes.filter((n) => n.time >= t0 && n.time <= t1) });
const acc: Record<string, { mix: number[][]; dims: Record<string, number[]> }> = {};
const add = (who: string, m: Beatmap) => {
  const sh = analyzeShapes(m), mix = shapeMixOf(sh.share);
  const a = (acc[who] ??= { mix: [], dims: {} });
  a.mix.push(MIX_SHAPES.map((k) => mix[k]));
  for (const [k, v] of Object.entries(sh.dims)) if (typeof v === 'number') (a.dims[k] ??= []).push(v);
};
const seenRef = new Set<string>();
for (const run of runs) {
  const res = (JSON.parse(readFileSync(join(run, 'results.json'), 'utf8')) as { song: string; ref: string; ai: unknown }[]).filter((x) => x.ai && typeof x.ai === 'object');
  const files = readdirSync(run).filter((f) => f.endsWith('-ai.osu')).sort((a, b) => parseInt(a) - parseInt(b));
  files.forEach((f, i) => {
    const r = res[i]; if (!r) return;
    const ai = parseOsu(readFileSync(join(run, f), 'utf8'));
    if (ai.notes.length < 20) return;
    const t0 = Math.min(...ai.notes.map((n) => n.time)), t1 = Math.max(...ai.notes.map((n) => n.time));
    const set = sets.find((s) => s.startsWith(r.song.split(' ')[0] + ' '));
    if (!set) return;
    add('AI', ai);
    const key = `${set}|${r.ref}`;
    if (!seenRef.has(key)) { seenRef.add(key); add('ranked', cut(parseOsu(readFileSync(join(dataDir, set, r.ref), 'utf8')), t0, t1)); }
  });
}
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
console.log(`sections: AI ${acc.AI.mix.length}, ranked ${acc.ranked.mix.length} (same windows)`);
console.log('shape          ranked   AI');
MIX_SHAPES.forEach((k, i) => console.log(`  ${k.padEnd(12)} ${mean(acc.ranked.mix.map((m) => m[i])).toFixed(3)}  ${mean(acc.AI.mix.map((m) => m[i])).toFixed(3)}`));
for (const k of ['movement', 'handAlternation', 'twoHands', 'symmetricChords', 'jacks', 'notesPerRow']) console.log(`  ${k.padEnd(16)} ${mean(acc.ranked.dims[k]).toFixed(3)}  ${mean(acc.AI.dims[k]).toFixed(3)}`);
