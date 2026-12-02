/**
 * Reproduce a chart from the same six separated stems and measure its density and timing.
 * DIR holds 22.05 kHz mono f32le files named drums, bass, guitar, piano, vocals and other (.f32).
 *   npx tsx scripts/bench/instrument-chart-bench.ts DIR [keys=4] [stars=3.5] [--compare-lanes]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { dirt } from '../../src/tools/cleanliness';
import { laneGeometry } from '../../src/automap/lanescore';
import type { Beatmap } from '../../src/core/beatmap';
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
if (process.argv.includes('--compare-lanes')) {
  const measures = (map: Beatmap, keys: 4 | 7) => {
    const masks = new Map<number, number>();
    for (const n of map.notes) masks.set(n.time, (masks.get(n.time) ?? 0) | (1 << n.column));
    const geometry = laneGeometry(keys), rows = [...masks];
    let travel = 0, transitions = 0;
    for (let i = 1; i < rows.length; i++) if (rows[i][0] - rows[i - 1][0] <= 800) {
      travel += Math.abs(geometry[rows[i][1]].centre - geometry[rows[i - 1][1]].centre) / (keys - 1);
      transitions++;
    }
    const { fastJacks, handOverload, oneHandRuns, handImbalance, lockedHolds, score } = dirt(map);
    return { travel: travel / Math.max(1, transitions), fastJacks, handOverload, oneHandRuns, handImbalance, lockedHolds, score };
  };
  const timing = (map: Beatmap) => map.notes.map((n) => [n.time, n.endTime ?? -1]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const K of [4, 7] as const) {
    const before = generateFromMusic(music, { keys: K, stars: Number(stars), learnedLanes: false });
    const after = generateFromMusic(music, { keys: K, stars: Number(stars) });
    assert.deepEqual(timing(before.map), timing(after.map));
    const { notes, holds, laneArrangement } = after.report;
    assert.equal(laneArrangement?.violations, 0);
    console.log(JSON.stringify({ keys: K, notes, holds, ...laneArrangement, timingIdentical: true,
      before: { stars: before.stars, ...measures(before.map, K) }, after: { stars: after.stars, ...measures(after.map, K) },
    }));
  }
  process.exit(0);
}
const { map, report, stars: reached } = generateFromMusic(music, { keys: Number(keys), stars: Number(stars), learnedLanes: false });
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
