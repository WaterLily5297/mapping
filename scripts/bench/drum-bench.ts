/**
 * Drum hits against annotated data (MDB Drums, 23 MedleyDB tracks, drum-only and full-mix audio):
 * the app's attack detection, then the rule-based kick/snare/hat/tom (musicmap.ts drumHit).
 *
 *   npx tsx scripts/bench/drum-bench.ts "<MDB Drums dir>" [--cache FILE]
 *
 * Onsets: a detected attack within 30 ms of an annotation, one-to-one (precision / recall / F1,
 * timing error detected - annotated). Classes: over matched KD/SD/HH/CY/TT hits (cymbals count as
 * "hat", the app has no cymbal kind); OT matches are shown but not scored. --cache FILE stores the
 * hits (features and labels) as JSON for train-drum-class.ts.
 */
import { writeFileSync } from 'node:fs';
import { collect, tracks, summarize, f1, HITS, ANNOT_CLASSES, type Hit, type Source } from './drumdata';
import type { DrumHit } from '../../src/automap/musicmap';

export function printReport(title: string, by: Map<string, { hits: Hit[]; annots: number }>, pred?: (h: Hit) => DrumHit, perTrack = true, onsets = true) {
  console.log(`\n## ${title}\n\n| track | onset P | R | F1 | median abs ms | p90 ms | class acc | macro-F1 |\n|---|---|---|---|---|---|---|---|`);
  const pct = (x: number) => (100 * x).toFixed(1);
  const row = (name: string, hits: Hit[], annots: number) => {
    const s = summarize(hits, annots, pred), o = f1(s.onset);
    const on = onsets ? `${pct(o.p)} | ${pct(o.r)} | ${pct(o.f)} | ${s.medAbs.toFixed(1)} | ${s.p90Abs.toFixed(1)}` : '- | - | - | - | -';
    console.log(`| ${name} | ${on} | ${pct(s.acc)} | ${pct(s.macroF)} |`);
    return s;
  };
  if (perTrack) for (const [t, v] of by) row(t, v.hits, v.annots);
  const all = [...by.values()], tot = row('**all**', all.flatMap((v) => v.hits), all.reduce((s, v) => s + v.annots, 0));
  console.log(`\nmedian signed error ${tot.medErr.toFixed(1)} ms; class scores over ${tot.n} matched KD/SD/HH/CY/TT hits; per-class F1 ${HITS.map((k, i) => `${k} ${pct(tot.classF[i])}`).join(', ')}\n`);
  console.log(`| annotated \\ predicted | ${HITS.join(' | ')} |\n|---|---|---|---|---|`);
  for (const c of ANNOT_CLASSES) console.log(`| ${c} | ${HITS.map((k) => tot.conf[c][k]).join(' | ')} |`);
}

if (process.argv[1]?.endsWith('drum-bench.ts')) {
  const dir = process.argv[2], cache = process.argv.includes('--cache') ? process.argv[process.argv.indexOf('--cache') + 1] : '';
  const all: Hit[] = [];
  for (const source of ['drums', 'mix'] as Source[]) {
    const by = new Map<string, { hits: Hit[]; annots: number }>();
    for (const t of tracks(dir)) { const r = collect(dir, t, source); by.set(t, r); all.push(...r.hits); }
    printReport(source === 'drums' ? 'Drum-only audio, rules' : 'Full mix, rules', by);
  }
  if (cache) writeFileSync(cache, JSON.stringify(all));
}
