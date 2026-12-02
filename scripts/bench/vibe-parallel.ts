/**
 * Parallel frame pipeline check for Vibe Mapping v2: every song is analysed twice, on one thread
 * and with the worker-thread pipeline (src/vibe/pipeline*.ts), and the two event lists must be
 * byte-identical (same JSON). Prints one JSON line per song and a summary; exits 1 on a mismatch
 * or when the workers did not start.
 *
 *   npx tsx scripts/bench/vibe-parallel.ts            all synthetic regimes at 22.05 / 44.1 / 48 kHz
 *   npx tsx scripts/bench/vibe-parallel.ts --quick    one song per regime family (used by the tests)
 *   npx tsx scripts/bench/vibe-parallel.ts FILE...    real songs, decoded with ffmpeg (--rate 22050)
 */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { findSounds, type FrameFeedFactory, type VibeInput } from '../../src/vibe';
import { closeFramePipeline, nodeFrameFeed, pipelineWorkers, warmFramePipeline } from '../../src/vibe/pipeline-node';
import { synthExtendedAtRate, synthStandardAtRate } from './vibe-suite';
import { synthArtifactsAtRate } from './vibe-artifacts';
import { synthStemsAtRate } from './vibe-stems';
import { overlapTestSong, vibeTestSong, SR } from './vibe-song';

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const ri = args.indexOf('--rate');
const fileRate = ri >= 0 ? Number(args.splice(ri, 2)[1]) : 22050;
const files = args.filter((a) => !a.startsWith('--'));

const songs: { name: string; inputs: () => VibeInput[] }[] = [];
const stereo = (name: string, rate: number, L: Float32Array, R: Float32Array | null): VibeInput[] => [{ name, rate, left: L, right: R }];
if (files.length) {
  for (const f of files) {
    songs.push({
      name: basename(f),
      inputs: () => {
        const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-ac', '2', '-ar', String(fileRate), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
        const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
        const n = all.length / 2;
        const L = new Float32Array(n), R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          L[i] = all[2 * i];
          R[i] = all[2 * i + 1];
        }
        return stereo(basename(f), fileRate, L, R);
      },
    });
  }
} else {
  for (const rate of quick ? [44100] : [22050, 44100, 48000]) {
    songs.push({ name: `standard@${rate}`, inputs: () => { const s = synthStandardAtRate(rate); return stereo('std', rate, s.L, s.R); } });
    songs.push({ name: `extended@${rate}`, inputs: () => { const s = synthExtendedAtRate(rate); return stereo('ext', rate, s.L, s.R); } });
    songs.push({ name: `artifacts@${rate}`, inputs: () => { const s = synthArtifactsAtRate(rate); return stereo('art', rate, s.L, s.R); } });
    if (!quick) {
      songs.push({ name: `stems@${rate}`, inputs: () => synthStemsAtRate(rate).stems.map((s) => ({ name: s.name, rate, left: s.samples, right: null })) });
    }
  }
  songs.push({ name: 'mono@22050', inputs: () => { const s = synthStandardAtRate(22050); return stereo('mono', 22050, s.L.map((x, i) => (x + s.R[i]) / 2), null); } });
  songs.push({ name: 'overlap', inputs: () => { const o = overlapTestSong(); return stereo('overlap', SR, o.L, o.R); } });
  if (!quick) songs.push({ name: 'vibe-song', inputs: () => { const v = vibeTestSong(); return stereo('vibe', SR, v.L, v.R); } });
}

const dump = (inputs: VibeInput[], frameFeed?: FrameFeedFactory) => {
  const t0 = performance.now();
  const f = findSounds(inputs, 10, { maxMs: 600_000, frameFeed });
  return { ms: performance.now() - t0, json: JSON.stringify({ events: f.events, candidates: f.candidates, guard: f.guardStoppedBy }), events: f.events.length };
};

warmFramePipeline();
let ok = true;
let anyParallel = false;
for (const s of songs) {
  const inputs = s.inputs();
  const one = dump(inputs);
  let used = 0;
  const counting: FrameFeedFactory = (L, R, p) => {
    const feed = nodeFrameFeed(L, R, p);
    if (feed) used++;
    return feed;
  };
  const par = dump(inputs, counting);
  const identical = one.json === par.json;
  ok &&= identical;
  anyParallel ||= used > 0;
  console.log(JSON.stringify({ song: s.name, events: one.events, identical, parallelInputs: `${used}/${inputs.length}`, singleThreadS: +(one.ms / 1000).toFixed(2), parallelS: +(par.ms / 1000).toFixed(2) }));
}
console.log(JSON.stringify({ workers: pipelineWorkers(), allIdentical: ok, workersStarted: anyParallel }));
await closeFramePipeline();
process.exit(ok && anyParallel ? 0 : 1);
