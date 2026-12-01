/**
 * Reproduce a chart from the same six separated stems and measure its density and timing.
 * DIR holds 22.05 kHz mono f32le files named drums, bass, guitar, piano, vocals and other (.f32).
 *   npx tsx scripts/bench/instrument-chart-bench.ts DIR [keys=4] [stars=3.5]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INSTRUMENT_PARTS, instrumentName } from '../../src/automap/instrumentparts';
import { buildMusicMap } from '../../src/automap/musicmap';
import { generateFromMusic, musicEvents, type MusicEvent } from '../../src/automap/musicchart';
import { SYNC_LEAD_MS } from '../../src/automap/sounddriven';

const [dir, keys = '4', stars = '3.5'] = process.argv.slice(2);
if (!dir) throw new Error('usage: instrument-chart-bench.ts DIR [keys] [stars]');
const music = buildMusicMap(INSTRUMENT_PARTS.map((name) => {
  const data = readFileSync(join(dir, `${name}.f32`));
  return { instrument: instrumentName(name), pcm: new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4), rate: 22050, source: 'separated' };
}));
const { map, report, stars: reached } = generateFromMusic(music, { keys: Number(keys), stars: Number(stars) });
const head = (t: number) => Math.round(t + SYNC_LEAD_MS);
const attacks = new Set(music.parts.flatMap((p) => p.sounds.map((s) => head(s.time))));
const events = new Map<number, MusicEvent[]>();
for (const e of musicEvents(music)) {
  const row = events.get(head(e.t)) ?? [];
  row.push(e);
  events.set(head(e.t), row);
}
const rows = [...new Set(map.notes.map((n) => n.time))];
let end = 0, peakNotesPerSecond = 0, longestGapMs = 0;
for (const [i, n] of map.notes.entries()) {
  while (end < map.notes.length && map.notes[end].time < n.time + 1000) end++;
  peakNotesPerSecond = Math.max(peakNotesPerSecond, end - i);
}
for (let i = 1; i < rows.length; i++) longestGapMs = Math.max(longestGapMs, rows[i] - rows[i - 1]);
console.log(JSON.stringify({
  reached, notes: report.notes, rows: rows.length, peakNotesPerSecond, longestGapMs,
  chartLeaps: report.leaps, pitchTransitions: report.melodySteps,
  acousticRows: rows.filter((t) => attacks.has(t)).length,
  unmatchedHeads: map.notes.filter((n) => !events.has(n.time)).length,
  holds: report.holds,
  unmatchedEnds: map.notes.filter((n) => n.endTime !== undefined && !events.get(n.time)?.some((e) => e.end !== undefined && head(e.end) === n.endTime)).length,
  parts: music.parts.map((p) => ({
    instrument: p.instrument, attacks: p.sounds.length, notes: p.notes.length,
    leaps: p.notes.filter((n) => n.kind === 'leap').length,
    octaves: p.notes.filter((n) => Math.abs(n.interval) === 12).length,
  })),
}, null, 2));
