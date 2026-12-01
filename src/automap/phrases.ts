/**
 * Recurring phrases: where the music repeats itself, exactly, changed, or in part.
 *
 * Every bar of the chart's accepted timing (its red lines and meters, so tempo and meter changes are
 * followed) gets three short descriptions of its sound:
 * - rhythm: onset strength and the three bands at every 1/4 beat (what a mapper charts);
 * - harmony: a 12-pitch-class chroma per beat (the chords and melody);
 * - timbre: loudness and brightness of the bar.
 * Bars are compared with each other (a self-similarity matrix over bars of the same meter). A phrase
 * repeat is a run of 4+ consecutive bars that are each similar to the bars a fixed number of bars
 * later; repeats of the same passage are grouped into a family (A, A', A''...), each occurrence aligned
 * to the first bar by bar, with a per-bar similarity so changed bars show.
 *
 * These are acoustic findings only. The mapper approves a repeat (a cue) and decides what, if
 * anything, carries over to the chart; nothing here touches notes.
 */
import type { Analysis } from './analysis';
import { fftInPlace, detectOnsets } from './analysis';

export interface Line { time: number; beatLength: number; meter: number }
export interface Bar { index: number; t0: number; t1: number; beatLength: number; meter: number }
export interface Occurrence {
  /** first bar and number of bars */
  bar: number;
  bars: number;
  t0: number;
  t1: number;
  /** mean similarity to the family's first occurrence (1 for itself) */
  similarity: number;
  /** similarity of each bar to its aligned bar in the first occurrence */
  perBar: number[];
  kind: 'first' | 'same' | 'changed' | 'partial';
}
export interface Family { id: number; occurrences: Occurrence[] }
export interface PhraseAnalysis { bars: Bar[]; ssm: Float32Array; families: Family[]; threshold: number }

/** tunables (scripts/bench/phrase-bench.ts) */
/**
 * Tuned on 120 training songs against their ranked charts (scripts/bench/phrase-bench.ts): the chart
 * rhythm of two bars agrees more the more alike they sound (bars under 0.70: no more than random bar
 * pairs; 0.80+: about 0.8-0.95 rhythm overlap). With the floor at 0.78 the repeats found are charted
 * clearly alike (rhythm 0.81 vs 0.60 for random pairs; floor 0.6: 0.55 vs 0.52).
 */
export const PHRASES = { minBars: 4, minLag: 4, gap: 1, floor: 0.78, ceiling: 0.9, same: 0.8, weights: { rhythm: 0.45, harmony: 0.4, timbre: 0.15 } };

/** the bars of a timing: each red line's section in bars of its meter */
export function barsOf(lines: Line[], durationMs: number): Bar[] {
  const ls = [...lines].filter((l) => l.beatLength > 0).sort((a, b) => a.time - b.time);
  const out: Bar[] = [];
  ls.forEach((l, i) => {
    const meter = Math.max(1, Math.round(l.meter || 4)), len = l.beatLength * meter;
    if (!(len > 0) || !Number.isFinite(len)) return;
    const end = Math.min(durationMs, ls[i + 1]?.time ?? durationMs);
    let t = l.time;
    if (i === 0 && t > 0) t -= Math.floor(t / len) * len; // the first line also covers what comes before it
    for (; t + len * 0.5 < end; t += len) {
      if (t + len <= 0) continue;
      out.push({ index: out.length, t0: Math.round(t), t1: Math.round(Math.min(end, t + len)), beatLength: l.beatLength, meter });
    }
  });
  return out;
}

const WIN = 4096, HOP = 2048;
/** 12-bin chroma per frame (hop 2048 samples), from 55 Hz to 2 kHz, each frame summing to 1 */
export function chromaFrames(samples: Float32Array, sr: number): { frames: Float32Array[]; hopMs: number } {
  const n = Math.max(0, Math.floor((samples.length - WIN) / HOP) + 1);
  const bin = new Int8Array(WIN / 2).fill(-1);
  for (let k = 1; k < WIN / 2; k++) {
    const f = (k * sr) / WIN;
    if (f < 55 || f > 2000) continue;
    bin[k] = ((Math.round(12 * Math.log2(f / 440)) % 12) + 12 + 9) % 12; // 0 = C
  }
  const win = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  const frames: Float32Array[] = [];
  for (let f = 0; f < n; f++) {
    const s0 = f * HOP;
    for (let i = 0; i < WIN; i++) { re[i] = samples[s0 + i] * win[i]; im[i] = 0; }
    fftInPlace(re, im);
    const c = new Float32Array(12);
    let tot = 0;
    for (let k = 1; k < WIN / 2; k++) {
      if (bin[k] < 0) continue;
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      c[bin[k]] += m; tot += m;
    }
    if (tot > 0) for (let i = 0; i < 12; i++) c[i] /= tot;
    frames.push(c);
  }
  return { frames, hopMs: (HOP / sr) * 1000 };
}

const cos = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x > 0 && y > 0 ? d / Math.sqrt(x * y) : 0;
};
const zscore = (v: number[]) => { const m = v.reduce((s, x) => s + x, 0) / Math.max(1, v.length); const sd = Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, v.length)) || 1; return (x: number) => (x - m) / sd; };

export interface BarFeatures { rhythm: number[]; harmony: number[]; timbre: number[] }
/** rhythm (onset + bands per 1/4 beat), harmony (chroma per beat, centred) and timbre per bar */
export function barFeatures(a: Analysis, chroma: { frames: Float32Array[]; hopMs: number }, bars: Bar[]): BarFeatures[] {
  const onsets = detectOnsets(a, 0.5);
  const fd = a.frameDur * 1000, N = a.rms.length;
  const fr = (t: number) => Math.max(0, Math.min(N - 1, Math.round(t / fd)));
  const zLow = zscore(Array.from(a.bands[0].filter((_, i) => i % 4 === 0)));
  const zMid = zscore(Array.from(a.bands[1].filter((_, i) => i % 4 === 0)));
  const zHigh = zscore(Array.from(a.bands[2].filter((_, i) => i % 4 === 0)));
  const peak = (x: Float32Array, f: number, w: number) => { let m = 0; for (let j = Math.max(0, f - w); j <= Math.min(N - 1, f + w); j++) if (x[j] > m) m = x[j]; return m; };
  let oi = 0;
  return bars.map((b) => {
    const step = b.beatLength / 4, w = Math.max(1, Math.round(step / 2 / fd));
    const rhythm: number[] = [];
    for (let s = 0; s < b.meter * 4; s++) {
      const t = b.t0 + s * step, f = fr(t);
      while (oi > 0 && onsets[oi - 1].time > t - step / 2) oi--;
      while (oi < onsets.length && onsets[oi].time < t - step / 2) oi++;
      let on = 0;
      for (let j = oi; j < onsets.length && onsets[j].time < t + step / 2; j++) on = Math.max(on, onsets[j].strength);
      rhythm.push(on, zLow(peak(a.bands[0], f, w)) * 0.3, zMid(peak(a.bands[1], f, w)) * 0.3, zHigh(peak(a.bands[2], f, w)) * 0.3);
    }
    const harmony: number[] = [];
    for (let k = 0; k < b.meter; k++) {
      // a bar can start before 0 ms (a pickup before the first red line): only frames that exist count
      const c0 = Math.max(0, Math.floor((b.t0 + k * b.beatLength) / chroma.hopMs)), c1 = Math.max(c0 + 1, Math.floor((b.t0 + (k + 1) * b.beatLength) / chroma.hopMs));
      const acc = new Array(12).fill(0);
      for (let c = c0; c < c1 && c < chroma.frames.length; c++) for (let i = 0; i < 12; i++) acc[i] += chroma.frames[c][i];
      const m = acc.reduce((s, x) => s + x, 0) / 12;
      for (let i = 0; i < 12; i++) harmony.push(acc[i] - m); // centred: a flat spectrum says nothing
    }
    let r = 0, c = 0, n = 0;
    for (let f = fr(b.t0); f < fr(b.t1); f++) { r += a.rms[f]; c += a.centroid[f]; n++; }
    return { rhythm, harmony, timbre: [r / Math.max(1, n), c / Math.max(1, n)] };
  });
}

/** similarity of two bars (0 for bars of different meters) */
function barSim(x: BarFeatures, y: BarFeatures, bx: Bar, by: Bar, timbreZ: (v: number[]) => number[]): number {
  if (bx.meter !== by.meter) return 0;
  const w = PHRASES.weights;
  const tx = timbreZ(x.timbre), ty = timbreZ(y.timbre);
  const dt = Math.hypot(tx[0] - ty[0], tx[1] - ty[1]);
  return w.rhythm * cos(x.rhythm, y.rhythm) + w.harmony * cos(x.harmony, y.harmony) + w.timbre * Math.exp(-dt);
}

export function analyzePhrases(a: Analysis, samples: Float32Array, sr: number, lines: Line[]): PhraseAnalysis {
  const bars = barsOf(lines, a.durationMs);
  const feats = barFeatures(a, chromaFrames(samples, sr), bars);
  const zr = zscore(feats.map((f) => f.timbre[0])), zc = zscore(feats.map((f) => f.timbre[1]));
  const timbreZ = (v: number[]) => [zr(v[0]), zc(v[1])];
  const n = bars.length, ssm = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
    const s = i === j ? 1 : barSim(feats[i], feats[j], bars[i], bars[j], timbreZ);
    ssm[i * n + j] = s; ssm[j * n + i] = s;
  }
  // the song's own scale: bar pairs split into "alike" and "different" where the two groups separate
  // best (Otsu), kept between a floor and a ceiling for songs without a clear gap
  const off: number[] = [];
  for (let i = 0; i < n; i++) for (let j = i + PHRASES.minLag; j < n; j++) if (ssm[i * n + j] > 0) off.push(ssm[i * n + j]);
  const threshold = Math.min(PHRASES.ceiling, Math.max(PHRASES.floor, otsu(off)));
  return { bars, ssm, families: findFamilies(ssm, n, bars, threshold), threshold };
}

/** the value that best splits xs into two groups (Otsu's method on a 64-bin histogram) */
export function otsu(xs: number[]): number {
  if (xs.length < 2) return 1;
  const lo = Math.min(...xs), hi = Math.max(...xs), B = 64, h = new Array(B).fill(0);
  if (hi <= lo) return hi;
  for (const x of xs) h[Math.min(B - 1, Math.floor(((x - lo) / (hi - lo)) * B))]++;
  const total = xs.length;
  let sumAll = 0; h.forEach((c, i) => { sumAll += c * i; });
  let wB = 0, sumB = 0, best = 0, cut = 0;
  for (let i = 0; i < B; i++) {
    wB += h[i]; if (!wB || wB === total) continue;
    sumB += h[i] * i;
    const mB = sumB / wB, mF = (sumAll - sumB) / (total - wB), between = wB * (total - wB) * (mB - mF) ** 2;
    if (between > best) { best = between; cut = i; }
  }
  return lo + ((cut + 1) / B) * (hi - lo);
}

interface Run { i: number; j: number; len: number; sims: number[] }
/** runs along each diagonal (lag) of bars alike, with at most PHRASES.gap unlike bars inside */
export function diagonalRuns(ssm: Float32Array, n: number, threshold: number): Run[] {
  const runs: Run[] = [];
  for (let lag = PHRASES.minLag; lag < n; lag++) {
    let start = -1, misses = 0, sims: number[] = [];
    const close = (end: number) => {
      // trim trailing misses
      let e = end;
      while (e > start && ssm[(e - 1) * n + (e - 1 + lag)] < threshold) e--;
      const len = e - start;
      if (start >= 0 && len >= PHRASES.minBars) runs.push({ i: start, j: start + lag, len, sims: sims.slice(0, len) });
      start = -1; misses = 0; sims = [];
    };
    for (let i = 0; i + lag < n; i++) {
      const s = ssm[i * n + i + lag];
      if (s >= threshold) { if (start < 0) start = i; misses = 0; sims.push(s); }
      else if (start >= 0 && misses < PHRASES.gap) { misses++; sims.push(s); }
      else if (start >= 0) close(i - misses);
    }
    if (start >= 0) close(n - lag - misses);
  }
  return runs;
}

/** group runs whose first passage overlaps into families; each family's occurrences aligned to its first */
export function findFamilies(ssm: Float32Array, n: number, bars: Bar[], threshold: number): Family[] {
  const runs = diagonalRuns(ssm, n, threshold).sort((x, y) => y.len - x.len || x.i - y.i);
  const fams: { anchor: number; len: number; occ: Map<number, { bars: number; sims: number[] }> }[] = [];
  const overlap = (a0: number, al: number, b0: number, bl: number) => Math.max(0, Math.min(a0 + al, b0 + bl) - Math.max(a0, b0));
  for (const r of runs) {
    // the family whose first passage this run's first passage mostly covers
    let fam = fams.find((f) => overlap(f.anchor, f.len, r.i, r.len) >= Math.min(f.len, r.len) * 0.5);
    if (!fam) {
      // a passage already listed as a later occurrence is not a new family
      if (fams.some((f) => [...f.occ.entries()].some(([b, o]) => overlap(b, o.bars, r.i, r.len) >= r.len * 0.5))) continue;
      fam = { anchor: r.i, len: r.len, occ: new Map() };
      fams.push(fam);
    }
    const shift = r.i - fam.anchor, at = r.j - shift;
    if ([...fam.occ.keys()].some((b) => Math.abs(b - at) < fam!.len / 2)) continue;
    fam.occ.set(at, { bars: r.len, sims: r.sims });
  }
  const isLater = (bar: number, len: number) => fams.some((f) => [...f.occ.entries()].some(([b, o]) => b !== bar && overlap(b, o.bars, bar, len) > 0));
  return fams
    .filter((f) => f.occ.size && !isLater(f.anchor, f.len))
    .sort((x, y) => x.anchor - y.anchor)
    .map((f, id) => {
      const first: Occurrence = { bar: f.anchor, bars: f.len, t0: bars[f.anchor].t0, t1: bars[f.anchor + f.len - 1].t1, similarity: 1, perBar: new Array(f.len).fill(1), kind: 'first' };
      const later = [...f.occ.entries()].sort((x, y) => x[0] - y[0]).map(([bar, o]): Occurrence => {
        const sim = o.sims.reduce((s, x) => s + x, 0) / Math.max(1, o.sims.length);
        const last = Math.min(bars.length - 1, bar + o.bars - 1);
        const perBar = Array.from({ length: o.bars }, (_, k) => ssm[(f.anchor + k) * n + Math.min(n - 1, bar + k)]);
        // "same": alike on the whole and in every bar; one rewritten bar makes it "changed"
        const kind = o.bars < f.len * 0.75 ? 'partial' : sim >= PHRASES.same && Math.min(...perBar) >= threshold ? 'same' : 'changed';
        return { bar, bars: o.bars, t0: bars[bar].t0, t1: bars[last].t1, similarity: sim, perBar, kind };
      });
      return { id, occurrences: [first, ...later] };
    });
}
