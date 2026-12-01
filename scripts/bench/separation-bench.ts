/**
 * Voice and background separation against true stems: songs of the MUSDB18-HQ test set (held out
 * from Demucs' training), each with the mixture, the true vocal stem and Demucs' separated vocals.
 *
 * For each song: how close the separated voice is to the true one (SDR, dB), and how well the
 * regions the app finds in the separated voice match the regions of the true voice (found with the
 * clean-stem method): share of 20 ms frames right, precision/recall of sung frames, and how far region
 * edges are from the true edges. Tries a few settings for the separated stem's threshold (dB below its
 * loud parts) and a gate on the voice's share of the mix, and prints the results per setting.
 * The true voice is measured two ways: everything audible in the true stem (35 dB: breaths and
 * quiet noise included), or clear singing (--truth-below 25).
 *
 *   npx tsx scripts/bench/separation-bench.ts DIR [--truth-below 35|25]      (DIR/<song>/vocals22k.f32, sepvocals22k.f32, mix22k.f32: 22.05 kHz mono float32)
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stemRegions, separatedRegions, STEM_FRAME_MS, type Region } from '../../src/automap/sources';

const SR = 22050;
const dir = process.argv[2];
/** the true voice: within this many dB of its loud parts (35: everything audible, breaths included; 25: clear singing) */
const truthBelow = Number(process.argv[process.argv.indexOf('--truth-below') + 1]) || 35;
const read = (p: string) => { const b = readFileSync(p); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };

/** frames (20 ms) covered by regions */
const frames = (rs: Region[], n: number) => {
  const f = new Uint8Array(n);
  for (const r of rs) for (let i = Math.max(0, Math.floor(r.t0 / STEM_FRAME_MS)); i < Math.min(n, Math.ceil(r.t1 / STEM_FRAME_MS)); i++) f[i] = 1;
  return f;
};
/** each true start and end: distance to the nearest found start / end (ms) */
const edgeErrors = (truth: Region[], found: Region[]) => {
  const starts: number[] = [], ends: number[] = [];
  for (const t of truth) {
    starts.push(Math.min(...found.map((f) => Math.abs(f.t0 - t.t0)), 1e9));
    ends.push(Math.min(...found.map((f) => Math.abs(f.t1 - t.t1)), 1e9));
  }
  return { starts, ends };
};
const median = (x: number[]) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
function sdr(ref: Float32Array, est: Float32Array) {
  let num = 0, den = 0;
  for (let i = 0; i < Math.min(ref.length, est.length); i++) { num += ref[i] * ref[i]; den += (ref[i] - est[i]) ** 2; }
  return 10 * Math.log10(num / Math.max(den, 1e-12));
}

const songs = readdirSync(dir).filter((d) => existsSync(join(dir, d, 'sepvocals22k.f32')));
const settings: [number, number][] = [[35, 0], [30, -99], [25, -36], [30, -40], [30, -36], [30, -33], [30, -30], [35, -36]];
const agg = new Map<string, { acc: number[]; p: number[]; r: number[]; s: number[]; e: number[]; n: number[] }>();
console.log(`${songs.length} songs; the true voice within ${truthBelow} dB of its loud parts`);
for (const song of songs) {
  const truePcm = read(join(dir, song, 'vocals22k.f32')), sep = read(join(dir, song, 'sepvocals22k.f32')), mix = read(join(dir, song, 'mix22k.f32'));
  const truth = truthBelow === 35 ? stemRegions(truePcm, SR) : separatedRegions(truePcm, truePcm, SR, { below: truthBelow });
  const n = Math.ceil(truePcm.length / SR * 1000 / STEM_FRAME_MS);
  const tf = frames(truth, n);
  const sung = tf.reduce((a, b) => a + b, 0) / n;
  let line = `${song.slice(0, 38).padEnd(38)} SDR ${sdr(truePcm, sep).toFixed(1).padStart(5)} dB  sung ${(sung * 100).toFixed(0).padStart(3)}%  ${truth.length} true regions`;
  for (const [below, share] of settings) {
    const found = share === 0 ? stemRegions(sep, SR) : separatedRegions(sep, mix, SR, { below, share });
    const ff = frames(found, n);
    let tp = 0, fp = 0, fn = 0, ok = 0;
    for (let i = 0; i < n; i++) { if (ff[i] && tf[i]) tp++; else if (ff[i]) fp++; else if (tf[i]) fn++; if (ff[i] === tf[i]) ok++; }
    const e = edgeErrors(truth, found);
    const k = share === 0 ? 'clean stem' : `${below}/${share}`;
    const a = agg.get(k) ?? { acc: [], p: [], r: [], s: [], e: [], n: [] };
    a.acc.push(ok / n); if (tp + fp) a.p.push(tp / (tp + fp)); if (tp + fn) a.r.push(tp / (tp + fn)); a.s.push(...e.starts); a.e.push(...e.ends);
    a.n.push(found.length / Math.max(1, truth.length));
    agg.set(k, a);
    if (k === '30/-99') line += `  [${k}: acc ${(ok / n * 100).toFixed(0)}% P ${(tp / Math.max(1, tp + fp) * 100).toFixed(0)} R ${(tp / Math.max(1, tp + fn) * 100).toFixed(0)} ${found.length} regions]`;
  }
  console.log(line);
}
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
const within = (x: number[], ms: number) => `${Math.round((x.filter((v) => v <= ms).length / Math.max(1, x.length)) * 100)}%`;
console.log('\nsetting (dB below loud / dB against the mix, -99 = no gate; "clean stem": the method for real stems): frames right, precision and recall of sung frames, regions found per true region;');
console.log('  starts and ends of the true regions: median distance to the nearest found one, share within 50 / 100 / 250 ms');
for (const [k, a] of agg) console.log(`${k.padEnd(14)} ${(mean(a.acc) * 100).toFixed(1)}%  P ${(mean(a.p) * 100).toFixed(1)}  R ${(mean(a.r) * 100).toFixed(1)}  ${mean(a.n).toFixed(2)}x  starts ${median(a.s).toFixed(0)} ms ${within(a.s, 50)}/${within(a.s, 100)}/${within(a.s, 250)}  ends ${median(a.e).toFixed(0)} ms ${within(a.e, 50)}/${within(a.e, 100)}/${within(a.e, 250)}`);
