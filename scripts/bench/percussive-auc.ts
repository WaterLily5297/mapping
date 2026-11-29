/**
 * Would percussive separation tell where ranked mappers write bursts? HPSS (median filter along
 * time = harmonic, along frequency = percussive, soft masks) on a 5 ms STFT, percussive spectral
 * flux, peaks as onsets. AUC per grid class of "a percussive onset within half a fine-grid step"
 * strength, against the existing detector, on held-out songs.
 *
 *   npx tsx scripts/bench/percussive-auc.ts DATA_DIR --keys 7 [--max 15] [--min-stars 5]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOsu, getKeys, isLN, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { analyze, detectOnsets } from '../../src/automap/analysis';
import { gridTicksFor, gridDivisors } from '../../src/automap/rhythm';
import { tickClass } from '../../src/automap/gridtargets';
import { starRating } from '../../src/analysis/difficulty';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0], K = Number(opt('keys', '7')), max = Number(opt('max', '15')), minStars = Number(opt('min-stars', '5'));
const SR = 22050, N = 1024, HOP = 110; // ~5 ms
function decode(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const b = r.stdout as Buffer;
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
}
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) {
      const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
      re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
      const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
}
const B = 256; // bins used (up to ~5.5 kHz)
function percussiveOnsets(x: Float32Array): { time: number; strength: number }[] {
  const frames = Math.floor((x.length - N) / HOP);
  const S = new Float32Array(frames * B);
  const win = new Float64Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < N; i++) { re[i] = x[f * HOP + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < B; k++) S[f * B + k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  }
  const med = (arr: number[]) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };
  const L = 8; // half-width: 17 frames (~85 ms) along time, 17 bins along frequency
  const P = new Float32Array(frames * B);
  const tmp: number[] = [];
  for (let f = 0; f < frames; f++) for (let k = 0; k < B; k++) {
    tmp.length = 0; for (let j = Math.max(0, f - L); j <= Math.min(frames - 1, f + L); j++) tmp.push(S[j * B + k]); const h = med(tmp);
    tmp.length = 0; for (let j = Math.max(0, k - L); j <= Math.min(B - 1, k + L); j++) tmp.push(S[f * B + j]); const p = med(tmp);
    const m = p * p / (p * p + h * h + 1e-12);
    P[f * B + k] = S[f * B + k] * m;
  }
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) { let s = 0; for (let k = 0; k < B; k++) { const d = Math.log1p(P[f * B + k]) - Math.log1p(P[(f - 1) * B + k]); if (d > 0) s += d; } flux[f] = s; }
  const out: { time: number; strength: number }[] = [];
  const w = 3, avg = 40; // +-15 ms peak, 200 ms mean
  let mx = 0; for (const v of flux) if (v > mx) mx = v;
  for (let f = avg; f < frames - avg; f++) {
    let peak = true; for (let j = f - w; j <= f + w; j++) if (flux[j] > flux[f]) { peak = false; break; }
    if (!peak) continue;
    let m = 0; for (let j = f - avg; j <= f + avg; j++) m += flux[j]; m /= 2 * avg + 1;
    if (flux[f] > m * 1.3 && flux[f] > mx * 0.03) out.push({ time: (f * HOP + N / 2) / SR * 1000, strength: flux[f] / mx });
  }
  return out;
}
function auc(P: number[], Nn: number[]) {
  const all = [...P.map((v) => [v, 1]), ...Nn.map((v) => [v, 0])].sort((a, b) => a[0] - b[0]);
  let sumP = 0;
  for (let i = 0; i < all.length;) { let j = i; while (j < all.length && all[j][0] === all[i][0]) j++; const r = (i + 1 + j) / 2; for (let k = i; k < j; k++) if (all[k][1]) sumP += r; i = j; }
  return (sumP - (P.length * (P.length + 1)) / 2) / Math.max(1, P.length * Nn.length);
}
const near = (ons: { time: number; strength: number }[], t: number, half: number) => { let m = 0; for (const o of ons) if (Math.abs(o.time - t) <= half && o.strength > m) m = o.strength; return m; };
const posP: number[][] = [[], [], []], negP: number[][] = [[], [], []], posO: number[][] = [[], [], []], negO: number[][] = [[], [], []];
let songs = 0;
for (const set of readdirSync(dir).sort()) {
  if (songs >= max) break;
  const p = join(dir, set); let files: string[]; try { files = readdirSync(p); } catch { continue; }
  const audio = files.find((f) => /^audio\./.test(f)); if (!audio) continue;
  const ref = files.filter((f) => f.endsWith('.osu')).map((f) => { try { return parseOsu(readFileSync(join(p, f), 'utf8')); } catch { return null; } })
    .filter((m): m is Beatmap => !!m && getKeys(m) === K && redLines(m).length === 1 && m.notes.length > 300 && m.notes.filter(isLN).length / m.notes.length < 0.2)
    .map((m) => ({ m, s: starRating(m).stars })).filter((x) => x.s >= minStars).sort((a, b) => b.s - a.s)[0];
  if (!ref) continue;
  const red = redLines(ref.m)[0];
  const x = decode(join(p, audio));
  const perc = percussiveOnsets(x);
  const old = detectOnsets(analyze(x, SR), 0.5);
  const divs = gridDivisors(red.beatLength, Math.max(ref.s, 5.5)), finest = Math.max(...divs), half = red.beatLength / finest / 2;
  const t0 = Math.min(...ref.m.notes.map((n) => n.time)), t1 = Math.max(...ref.m.notes.map((n) => n.time));
  const times = [...new Set(ref.m.notes.map((n) => n.time))].sort((a, b) => a - b);
  const hitAt = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const mm = (lo + hi) >> 1; if (times[mm] < t) lo = mm + 1; else hi = mm; } return Math.min(Math.abs((times[lo] ?? 1e12) - t), Math.abs((times[lo - 1] ?? -1e12) - t)) <= 12; };
  // onset lists are sorted: walk with a window for speed
  const ticks = gridTicksFor(ref.m, divs, t0, t1);
  let iP = 0, iO = 0;
  for (const tk of ticks) {
    while (iP < perc.length && perc[iP].time < tk.t - half) iP++;
    while (iO < old.length && old[iO].time < tk.t - half) iO++;
    const c = tickClass(tk.beatFrac), hit = hitAt(tk.t);
    (hit ? posP : negP)[c].push(near(perc.slice(iP, iP + 6), tk.t, half));
    (hit ? posO : negO)[c].push(near(old.slice(iO, iO + 6), tk.t, half));
  }
  songs++; process.stdout.write(`\r${songs} songs`);
}
console.log(`\n${songs} songs (${K}K, ${minStars}+ stars): AUC of the strongest onset within half a fine-grid step`);
['1/2 grid', '1/4 grid only', 'finer'].forEach((n, c) => console.log(`${n.padEnd(14)} existing detector ${auc(posO[c], negO[c]).toFixed(3)}   percussive (HPSS) ${auc(posP[c], negP[c]).toFixed(3)}`));
