/**
 * Measure instrument analysis against the released MUSDB18-HQ test stems. Each song directory
 * contains aligned 22.05 kHz mono f32le files: mix, bass, drums, vocals, other, and sep-<part>
 * for the six htdemucs_6s stems. Guitar, piano and other are summed for attribution because the
 * reference has a single other stem. Vocal-note scores use the same tracker on both vocal stems.
 *
 *   npx tsx scripts/bench/instrument-bench.ts DIR
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectAttacks } from '../../src/automap/attacks';
import { INSTRUMENT_PARTS, instrumentName } from '../../src/automap/instrumentparts';
import { buildMusicMap } from '../../src/automap/musicmap';
import type { MelodyNote } from '../../src/automap/melody';

const rate = 22050, dir = process.argv[2];
const classes = ['drums', 'bass', 'vocals', 'other'] as const;
const pct = (n: number, d: number) => d ? `${(100 * n / d).toFixed(1)}% (${n}/${d})` : 'n/a';

function dominant(stems: Float32Array[], time: number): number {
  const lo = Math.max(0, Math.round(time * rate / 1000)), hi = lo + Math.round(0.04 * rate);
  const energy = stems.map((pcm) => pcm.subarray(lo, hi).reduce((sum, x) => sum + x * x, 0));
  return energy.indexOf(Math.max(...energy));
}

function matchNotes(truth: MelodyNote[], estimate: MelodyNote[]): number {
  const used = new Set<MelodyNote>();
  for (const actual of truth) {
    const match = estimate.filter((note) => !used.has(note) && Math.abs(note.t0 - actual.t0) <= 50 && Math.abs(note.midi - actual.midi) <= 0.5)
      .sort((a, b) => Math.abs(a.t0 - actual.t0) - Math.abs(b.t0 - actual.t0))[0];
    if (match) used.add(match);
  }
  return used.size;
}

if (!dir) throw new Error('usage: instrument-bench.ts DIR');
const songs = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
if (!songs.length) throw new Error('No song directories found.');
const totals = { right: 0, attacks: 0, matched: 0, truth: 0, estimate: 0, vocal: 0, singing: 0 };
const confusion = classes.map(() => classes.map(() => 0));
for (const song of songs) {
  const read = (name: string) => {
    const data = readFileSync(join(dir, song, `${name}.f32`));
    return new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
  };
  const mix = read('mix'), truth = classes.map(read);
  const parts = INSTRUMENT_PARTS.map((name) => ({ instrument: instrumentName(name), pcm: read(`sep-${name}`), rate, source: 'separated' as const }));
  const est = classes.map((name) => parts.find((p) => p.instrument === instrumentName(name))!.pcm);
  const guitar = parts.find((p) => p.instrument === 'guitar')!.pcm, piano = parts.find((p) => p.instrument === 'piano')!.pcm;
  est[3] = est[3].map((value, i) => value + (guitar[i] ?? 0) + (piano[i] ?? 0));
  const attacks = detectAttacks(mix, rate, { detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  let right = 0;
  for (const attack of attacks) {
    const a = dominant(truth, attack.time), b = dominant(est, attack.time);
    confusion[a][b]++;
    if (a === b) right++;
  }
  const reference = buildMusicMap([{ instrument: 'vocal', pcm: truth[2], rate, source: 'stem' }]).parts[0].notes;
  const music = buildMusicMap(parts), estimated = music.parts.find((p) => p.instrument === 'vocal')!.notes;
  const matched = matchNotes(reference, estimated);
  const singing = music.windows.filter((w) => reference.reduce((ms, n) => ms + Math.max(0, Math.min(n.t1, w.t1) - Math.max(n.t0, w.t0)), 0) >= 0.25 * (w.t1 - w.t0));
  const vocal = singing.filter((w) => w.main === 'vocal').length;
  for (const [key, value] of Object.entries({ right, attacks: attacks.length, matched, truth: reference.length, estimate: estimated.length, vocal, singing: singing.length })) totals[key as keyof typeof totals] += value;
  console.log(`${song} | attacks ${pct(right, attacks.length)} | vocal note precision ${pct(matched, estimated.length)}, recall ${pct(matched, reference.length)} | vocal lead ${pct(vocal, singing.length)}`);
}
console.log(`${songs.length} songs | attacks ${pct(totals.right, totals.attacks)} | vocal note precision ${pct(totals.matched, totals.estimate)}, recall ${pct(totals.matched, totals.truth)} | vocal lead ${pct(totals.vocal, totals.singing)}`);
console.log('Confusion matrix (reference rows, estimated columns)', classes.join(' / '), JSON.stringify(confusion));
