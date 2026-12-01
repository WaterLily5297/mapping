/**
 * Try the sound-driven generator on one song: attacks found, what kind of sounds, and charts at
 * 3, 4.5 and 6 stars with what playability changed.
 *
 *   ffmpeg -i song.mp3 -ac 2 -ar 22050 -f f32le song.f32
 *   npx tsx scripts/bench/sound-driven-try.ts song.f32 OUT_DIR [rise|flux|both]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { detectAttacks } from '../../src/automap/attacks';
import { generateSoundDriven, soundPositions, streamOf } from '../../src/automap/sounddriven';
import { writeOsu } from '../../src/core/beatmap';
const b = readFileSync(process.argv[2]); const st = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
const n = st.length / 2, L = new Float32Array(n), R = new Float32Array(n), M = new Float32Array(n);
for (let i = 0; i < n; i++) { L[i] = st[2 * i]; R[i] = st[2 * i + 1]; M[i] = (L[i] + R[i]) / 2; }
const t0 = performance.now();
const det = (process.argv[4] ?? 'both') as 'rise' | 'flux' | 'both';
const atk = detectAttacks(M, 22050, { left: L, right: R, detect: det, timeFrom: 'band', timePoint: 'slope' });
console.log('attacks', atk.length, 'in', (performance.now() - t0).toFixed(0), 'ms');
const kinds: Record<string, number> = {}; for (const a of atk) kinds[streamOf(a)] = (kinds[streamOf(a)] ?? 0) + 1; console.log('kinds', JSON.stringify(kinds));
const per10: number[] = []; for (const a of atk) per10[Math.floor(a.time / 10000)] = (per10[Math.floor(a.time / 10000)] ?? 0) + 1; console.log('attacks/10s', Array.from(per10, (x) => x ?? 0).join(' '));
for (const stars of [3, 4.5, 6]) {
  const t1 = performance.now();
  const r = generateSoundDriven(atk, { keys: 4, stars, metadata: { title: 'Sound-driven try', artist: '?', version: 'Sound-driven ' + stars, audioFilename: 'audio.mp3' }, timing: [{ time: 70, beatLength: 60000 / 144 }] });
  console.log(stars, '->', r.stars, JSON.stringify(r.report), (performance.now() - t1).toFixed(0), 'ms');
  writeFileSync(process.argv[3] + '/sd-' + stars + '.osu', writeOsu(r.map));
}
