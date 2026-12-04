/**
 * Apply maniamap's current AI post-processing to a raw V32 chart, step by step.
 *
 *   npx tsx experiments/v33/eval/deliver.ts RAW.osu OUT.osu --keys 7 --stars 4.5 [--seed 1]
 *     [--tags style/chordjack,...] [--no-align-motifs] [--keep-loops]
 *
 * Writes OUT.osu (the delivered chart) and OUT.osu.trace.json (each stage: applied /
 * reverted / skipped and how many notes it changed). This isolates postprocessAiMap,
 * the same call `maniamap ai` makes per candidate; best-of-N selection, Advanced
 * Settings shaping and section stitching are not applied here and are reported as such.
 * The audio profile is omitted, so ceiling trimming (which needs it) is skipped.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { postprocessAiMap } from '../../../src/ai/postprocess';
import { writeOsu } from '../../../src/core/beatmap';

const args = process.argv.slice(2);
const [raw, out] = args;
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
if (!raw || !out || !value('keys')) {
  console.error('usage: deliver.ts RAW.osu OUT.osu --keys K [--stars S] [--seed N] [--tags a,b] [--no-align-motifs] [--keep-loops]');
  process.exit(2);
}
const keys = Number(value('keys'));
const tags = value('tags')?.split(',').filter(Boolean);
const r = postprocessAiMap(readFileSync(raw, 'utf8'), {
  keys,
  stars: value('stars') ? Number(value('stars')) : undefined,
  audioFilename: undefined,
  requestedTags: tags,
  alignMotifs: !flag('no-align-motifs'),
  varyLoops: !flag('keep-loops'),
  seed: value('seed') ? Number(value('seed')) : undefined,
});
writeFileSync(out, writeOsu(r.map));
writeFileSync(`${out}.trace.json`, JSON.stringify({
  raw: basename(raw), keys, tags: tags ?? [], notes: r.map.notes.length, removedOverlaps: r.removedOverlaps,
  fastJacksMoved: r.fastJacksMoved ?? 0, motifBarsReused: r.motifBarsReused ?? 0, loopBarsVaried: r.loopBarsVaried ?? 0,
  lnReleasesAligned: r.lnReleasesAligned ?? 0, trimmedOvermapNotes: r.trimmedOvermapNotes ?? 0,
  trace: r.trace ?? [], notApplied: ['best-of-N selection', 'Advanced Settings shaping', 'section stitching', 'ceiling trim (no audio profile)'],
}, null, 2));
console.log(`${basename(out)}: ${r.map.notes.length} notes; ${(r.trace ?? []).filter((t) => t.status === 'applied').map((t) => `${t.step}(${t.changed})`).join(', ') || 'no changes'}`);
