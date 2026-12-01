/**
 * Where instruments and voices start and stop: regions per source, each with a confidence, an
 * uncertainty on both edges, and where it came from.
 *
 * Three kinds of input, from most to least trustworthy:
 * - stems the mapper supplies (vocals.wav, drums.wav, ...): a stem is one part on its own, so its
 *   regions are where it is audible. High confidence.
 * - MIDI the mapper supplies (core/midi.ts): regions where a track plays notes.
 * - the mix alone: harmonic/percussive separation (median filtering of the spectrogram, a classic
 *   signal-processing method; no trained model) splits the mix into drums (noise-like hits), bass
 *   (low pitched) and a mid-range pitched part. These are estimates: low confidence, labelled as such,
 *   and at the scale of sections (a drop, a breakdown, where the bass stops). The mid-range part is
 *   "melody or vocals": a voice and a lead synth look alike here. We tried telling them apart by
 *   pitch movement (vibrato, glides): on real songs instrumental tracks moved as much as sung ones,
 *   so no vocal label is guessed from the mix. Separate the voice (src/ai/separation.ts) or load a vocal stem for that.
 *
 * Everything here is an acoustic finding. It never changes the chart, and it knows nothing about
 * lanes: the same regions serve 1K and 18K.
 */
import { fftInPlace } from './analysis';

export interface Region {
  t0: number;
  t1: number;
  /** how far each edge could be off (ms): the time the level took to cross from silent to playing */
  t0Err: number;
  t1Err: number;
  /** 0..1: how clearly this part is playing here (and how far the method can be trusted) */
  confidence: number;
}
export interface DetectedSource {
  /** what is playing: "vocals", "drums", "bass", a track name... */
  source: string;
  regions: Region[];
}

export interface RegionOptions {
  /** level (dB) at or above which a part starts playing, and below which it stops */
  on: number;
  off: number;
  /** shorter regions are dropped; shorter gaps are bridged (ms) */
  minMs: number;
  gapMs: number;
  /** median smoothing of the level before deciding (ms) */
  smoothMs: number;
  /** the most this method can be trusted (0..1) */
  cap: number;
}

// ------------------------------------------------------------------ levels -> regions

function movingMedian(x: Float32Array, half: number): Float32Array {
  if (half <= 0) return x.slice();
  const out = new Float32Array(x.length), buf: number[] = [];
  for (let i = 0; i < x.length; i++) {
    buf.length = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(x.length - 1, i + half); k++) buf.push(x[k]);
    buf.sort((a, b) => a - b);
    out[i] = buf[buf.length >> 1];
  }
  return out;
}

/**
 * Regions where a level curve (dB per frame) is playing, by hysteresis: on at `on`, off below `off`.
 * Each edge sits halfway through the crossing from `off` to `on`, and its uncertainty is half that
 * crossing plus half a frame.
 */
export function activityRegions(levelDb: Float32Array, frameMs: number, o: RegionOptions): Region[] {
  const lv = movingMedian(levelDb, Math.round(o.smoothMs / frameMs / 2));
  const n = lv.length;
  const spans: [number, number][] = [];
  let start = -1;
  for (let i = 0; i < n; i++) {
    if (start < 0 && lv[i] >= o.on) start = i;
    else if (start >= 0 && lv[i] < o.off) { spans.push([start, i]); start = -1; }
  }
  if (start >= 0) spans.push([start, n]);
  // bridge short gaps, then drop short regions
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && (s[0] - last[1]) * frameMs < o.gapMs) last[1] = s[1];
    else merged.push([s[0], s[1]]);
  }
  const out: Region[] = [];
  for (const [a, b] of merged) {
    if ((b - a) * frameMs < o.minMs) continue;
    // the crossing at the start: from the last quiet frame before it to the first playing frame
    let q = a;
    while (q > 0 && lv[q - 1] >= o.off) q--;
    const s0 = Math.max(0, q - 1), s1 = a;
    // and at the end: from the last playing frame to the first quiet one
    let e0 = b - 1;
    while (e0 > a && lv[e0] < o.on) e0--;
    const e1 = b;
    // how far above the threshold it plays, over the frames that play (bridged gaps aside), and how
    // much of the region plays at all: a region that is mostly bridged gaps is no region
    let sum = 0, on = 0;
    for (let i = a; i < b; i++) if (lv[i] >= o.off) { sum += lv[i]; on++; }
    const fill = on / (b - a);
    if (fill < 0.5) continue;
    const margin = sum / on - o.on;
    out.push({
      t0: Math.round(((s0 + s1) / 2) * frameMs),
      t1: Math.round(((e0 + 1 + e1) / 2) * frameMs),
      t0Err: Math.round(((s1 - s0) / 2 + 0.5) * frameMs),
      t1Err: Math.round(((e1 - e0 - 1) / 2 + 0.5) * frameMs),
      confidence: +((o.cap * fill) / (1 + Math.exp(-margin / 4))).toFixed(2),
    });
  }
  return out;
}

function meanFilter(x: Float32Array, half: number): Float32Array {
  const out = new Float32Array(x.length);
  let sum = 0, lo = 0, hi = -1;
  for (let i = 0; i < x.length; i++) {
    while (hi < Math.min(x.length - 1, i + half)) sum += x[++hi];
    while (lo < i - half) sum -= x[lo++];
    out[i] = Math.max(0, sum / (hi - lo + 1));
  }
  return out;
}

const percentile = (x: Float32Array, p: number) => {
  const s = Float32Array.from(x).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))] ?? -100;
};
const dB = (e: number) => 10 * Math.log10(e + 1e-12);

// ------------------------------------------------------------------ stems

export const STEM_FRAME_MS = 20;
/** RMS level per 20 ms frame (dB) */
export function levelCurve(pcm: Float32Array, rate: number, frameMs = STEM_FRAME_MS): Float32Array {
  const hop = Math.max(1, Math.round((rate * frameMs) / 1000)), n = Math.max(1, Math.floor(pcm.length / hop));
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let e = 0;
    for (let i = f * hop; i < (f + 1) * hop && i < pcm.length; i++) e += pcm[i] * pcm[i];
    out[f] = dB(e / hop);
  }
  return out;
}

/** a stem's name from its file name: "Song - Vocals.wav" -> vocals */
export function stemName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').toLowerCase();
  const known: [RegExp, string][] = [
    [/vocal|vox|voice|sing|acapella|a cappella/, 'vocals'], [/drum|perc|kit/, 'drums'], [/bass/, 'bass'],
    [/piano|keys|keyboard/, 'piano'], [/guitar|gtr/, 'guitar'], [/string|violin|cello/, 'strings'], [/synth|lead/, 'synth'],
  ];
  for (const [re, name] of known) if (re.test(base)) return name;
  const tail = base.split(/[\s_\-–()[\]]+/).filter(Boolean).pop();
  return tail ?? base;
}

/**
 * A stem's regions: playing where its level is within 35 dB of its loud parts (and above -70 dBFS).
 * `gapMs` bridges breaths and short rests: the default joins a sung line into one region.
 */
export function stemRegions(pcm: Float32Array, rate: number, opts: { gapMs?: number; minMs?: number; offsetMs?: number } = {}): Region[] {
  const lv = levelCurve(pcm, rate);
  const loud = percentile(lv, 0.95);
  const on = Math.max(loud - 35, -70);
  return activityRegions(lv, STEM_FRAME_MS, { on, off: on - 6, minMs: opts.minMs ?? 250, gapMs: opts.gapMs ?? 600, smoothMs: 60, cap: 0.95 })
    .map((r) => shift(r, opts.offsetMs ?? 0));
}

/**
 * Settings for a part separated from the mix (voice or background, src/ai/separation.ts), tuned on
 * held-out songs with true stems (scripts/bench/separation-bench.ts). A separated part plays within
 * `below` dB of its loud parts (30 dB, a little tighter than a real stem's 35: a separator drops a
 * voice's breaths) and only where it is at least `share` dB against the mix (−30: where the band is
 * loud and the voice silent, the separated voice still holds a faint leakage of the band; −99 turns
 * the gate off). `cap` is the most a separated region can be trusted.
 */
export const SEPARATED = { below: 30, share: -30, cap: 0.9 };

export function separatedRegions(stem: Float32Array, mix: Float32Array, rate: number, opts: { gapMs?: number; below?: number; share?: number } = {}): Region[] {
  const below = opts.below ?? SEPARATED.below, share = opts.share ?? SEPARATED.share;
  const lv = levelCurve(stem, rate), lm = share > -99 ? levelCurve(mix, rate) : null;
  const loud = percentile(lv, 0.95);
  const gated = lm ? lv.map((l, i) => (l - (lm[i] ?? -120) >= share ? l : -120)) : lv;
  const on = Math.max(loud - below, -70);
  return activityRegions(gated, STEM_FRAME_MS, { on, off: on - 6, minMs: 250, gapMs: opts.gapMs ?? 600, smoothMs: 60, cap: SEPARATED.cap });
}

const shift = (r: Region, ms: number): Region => (ms ? { ...r, t0: r.t0 + ms, t1: r.t1 + ms } : r);

/** rises only: onset strength of a level curve, or of an energy curve */
export function rises(lv: Float32Array): Float32Array {
  const out = new Float32Array(lv.length);
  for (let i = 1; i < lv.length; i++) out[i] = Math.max(0, lv[i] - lv[i - 1]);
  return out;
}

/**
 * How far a part (a stem's level, or a MIDI track's note starts) is shifted against the mix: the lag
 * (ms; positive = the part's events come later than the mix's) that best lines up their onsets,
 * within ±maxMs, and how clearly it won (standard deviations above the other lags).
 */
export function alignOnsets(mix: Float32Array, part: Float32Array, frameMs: number, maxMs = 2000): { lagMs: number; clarity: number; ambiguous: boolean } {
  const L = Math.round(maxMs / frameMs), n = Math.min(mix.length, part.length);
  const mean = (x: Float32Array) => { let s = 0; for (let i = 0; i < n; i++) s += x[i]; return s / Math.max(1, n); };
  const ma = mean(mix), mb = mean(part);
  const scores: number[] = [];
  for (let lag = -L; lag <= L; lag++) {
    let s = 0;
    for (let i = Math.max(0, lag); i < n && i - lag < n; i++) s += (mix[i - lag] - ma) * (part[i] - mb);
    scores.push(s);
  }
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
  // clarity: how far the best lag stands above the others (in their spread)
  const others = scores.filter((_, i) => Math.abs(i - best) > 3);
  const m = others.reduce((a, b) => a + b, 0) / Math.max(1, others.length);
  const sd = Math.sqrt(others.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, others.length)) || 1;
  // a steady beat lines up one beat early or late almost as well: then the offset is not known
  const second = Math.max(-Infinity, ...others);
  return { lagMs: (best - L) * frameMs, clarity: +((scores[best] - m) / sd).toFixed(1), ambiguous: second > 0.9 * scores[best] };
}

/** a stem lines up with the mix when its offset is this clear (in standard deviations) */
export const ALIGN_CLEAR = 6;

/**
 * A stem against the mix: its regions, moved by the offset found, and the offset itself for the
 * mapper to see. The offset is used only when one lag clearly wins; otherwise (a steady beat fits a
 * beat early as well) the stem is taken as it is: stems exported from one session start together.
 */
export function analyzeStem(mixPcm: Float32Array, stemPcm: Float32Array, rate: number, opts: { gapMs?: number } = {}): { regions: Region[]; offsetMs: number; clarity: number; ambiguous: boolean } {
  const al = alignOnsets(rises(levelCurve(mixPcm, rate)), rises(levelCurve(stemPcm, rate)), STEM_FRAME_MS);
  const offsetMs = al.clarity >= ALIGN_CLEAR && !al.ambiguous ? -al.lagMs : 0;
  return { regions: stemRegions(stemPcm, rate, { gapMs: opts.gapMs, offsetMs }), offsetMs, clarity: al.clarity, ambiguous: al.ambiguous };
}

/**
 * A MIDI file's note starts against the mix (both as 20 ms onset curves): the shift (ms) to add to
 * the MIDI times, used only when one lag clearly wins within ±5 s (0 otherwise), and how clear it was.
 */
export function alignToMix(mixPcm: Float32Array, rate: number, partOnsets: Float32Array): { offsetMs: number; clarity: number; ambiguous: boolean } {
  const al = alignOnsets(rises(levelCurve(mixPcm, rate)), partOnsets, STEM_FRAME_MS, 5000);
  return { offsetMs: al.clarity >= ALIGN_CLEAR && !al.ambiguous ? -al.lagMs : 0, clarity: al.clarity, ambiguous: al.ambiguous };
}

// ------------------------------------------------------------------ the mix alone

export const MIX_RATE = 11025;
const N = 1024, HOP = 256, KERNEL = 17;
export const MIX_FRAME_MS = (HOP / MIX_RATE) * 1000;

/** 22.05 kHz (or any rate) down to 11.025 kHz, with a windowed-sinc low-pass */
export function toMixRate(pcm: Float32Array, rate: number): Float32Array {
  if (rate === MIX_RATE) return pcm;
  const ratio = rate / MIX_RATE, n = Math.floor(pcm.length / ratio), out = new Float32Array(n);
  const taps = 16, fc = 0.45 / ratio;
  const h: number[] = [];
  for (let k = -taps; k <= taps; k++) h.push((k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k)) * (0.54 + 0.46 * Math.cos((Math.PI * k) / taps)));
  for (let i = 0; i < n; i++) {
    const c = Math.round(i * ratio);
    let s = 0;
    for (let k = -taps; k <= taps; k++) s += (pcm[c + k] ?? 0) * h[k + taps];
    out[i] = s;
  }
  return out;
}

function median(buf: Float64Array, len: number): number {
  // insertion sort: len is 17
  for (let i = 1; i < len; i++) {
    const v = buf[i];
    let j = i - 1;
    for (; j >= 0 && buf[j] > v; j--) buf[j + 1] = buf[j];
    buf[j + 1] = v;
  }
  return buf[len >> 1];
}

export interface MixFrames {
  frameMs: number;
  /**
   * energy per frame of the percussive part, the low pitched part (40–250 Hz), the mid pitched part
   * (250–3400 Hz) and the whole mix; and of the percussive part and the whole mix above 250 Hz (where
   * a loud bass does not drown the snare and hats)
   */
  perc: Float32Array;
  percHi: Float32Array;
  totalHi: Float32Array;
  /** spectral flatness of the percussive part above 250 Hz: noise-like hits (snare, hats) near 1, a note's attack near 0 */
  percFlat: Float32Array;
  low: Float32Array;
  mid: Float32Array;
  total: Float32Array;
}

/** harmonic/percussive separation, frame by frame (a sliding window of KERNEL frames; no full spectrogram is kept) */
export function mixFrames(pcm: Float32Array, rate: number): MixFrames {
  const x = toMixRate(pcm, rate);
  const frames = Math.max(1, Math.floor((x.length - N) / HOP) + 1), bins = N / 2;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const hz = MIX_RATE / N, b40 = Math.round(40 / hz), b250 = Math.round(250 / hz), b3400 = Math.round(3400 / hz);
  const ring: Float32Array[] = [];
  const re = new Float64Array(N), im = new Float64Array(N), buf = new Float64Array(KERNEL), H = new Float64Array(bins);
  const out: MixFrames = { frameMs: MIX_FRAME_MS, perc: new Float32Array(frames), percHi: new Float32Array(frames), percFlat: new Float32Array(frames), totalHi: new Float32Array(frames), low: new Float32Array(frames), mid: new Float32Array(frames), total: new Float32Array(frames) };
  const spectrum = (f: number) => {
    const mag = new Float32Array(bins);
    if (f >= frames) return mag;
    for (let i = 0; i < N; i++) { re[i] = (x[f * HOP + i] ?? 0) * win[i]; im[i] = 0; }
    fftInPlace(re, im);
    for (let k = 0; k < bins; k++) mag[k] = Math.hypot(re[k], im[k]);
    return mag;
  };
  const half = KERNEL >> 1;
  for (let k = 0; k < half; k++) ring.push(new Float32Array(bins));
  for (let k = 0; k <= half; k++) ring.push(spectrum(k));
  for (let f = 0; f < frames; f++) {
    const X = ring[half];
    for (let k = 0; k < bins; k++) {
      for (let j = 0; j < KERNEL; j++) buf[j] = ring[j][k];
      H[k] = median(buf, KERNEL);
    }
    let logSum = 0, linSum = 0, cnt = 0;
    let perc = 0, percHi = 0, totalHi = 0, low = 0, mid = 0, total = 0;
    for (let k = 1; k < bins; k++) {
      let len = 0;
      for (let j = Math.max(0, k - half); j <= Math.min(bins - 1, k + half); j++) buf[len++] = X[j];
      const P = median(buf, len);
      const h2 = H[k] * H[k], p2 = P * P, e = X[k] * X[k];
      const mh = h2 / (h2 + p2 + 1e-12);
      total += e;
      perc += e * (1 - mh);
      if (k >= b250) {
        totalHi += e; percHi += e * (1 - mh);
        const pm = X[k] * (1 - mh) + 1e-9;
        logSum += Math.log(pm); linSum += pm; cnt++;
      }
      if (k >= b40 && k < b250) low += e * mh;
      else if (k >= b250 && k < b3400) mid += e * mh;
    }
    out.percFlat[f] = cnt ? Math.exp(logSum / cnt) / (linSum / cnt) : 0;
    out.perc[f] = perc; out.percHi[f] = percHi; out.totalHi[f] = totalHi; out.low[f] = low; out.mid[f] = mid; out.total[f] = total;
    ring.shift();
    ring.push(spectrum(f + half + 1));
  }
  return out;
}

/** what the mix estimate can be trusted with, at most */
export const MIX_CAP = { drums: 0.6, bass: 0.5, mid: 0.4 };
/** a part counts as playing only when it carries at least this share of the mix's energy */
export const MIX_SHARE = { bass: 0.06, mid: 0.08 };

/** what the mix estimate calls the mid-range pitched part: it cannot tell a voice from a lead instrument */
export const MID_NAME = 'melody or vocals';

/**
 * The mix estimate: drums (percussive), bass (low pitched) and the mid-range pitched part, as regions
 * at the scale of sections (2 s or more, gaps under 1.5 s bridged).
 */
export function mixEstimate(pcm: Float32Array, rate: number, frames?: MixFrames): DetectedSource[] {
  const m = frames ?? mixFrames(pcm, rate);
  const n = m.total.length, half = Math.round(250 / m.frameMs);
  /** a part's level (dB), counted only where it carries at least `share` of `of`'s energy */
  const part = (e0: Float32Array, share: number, of0: Float32Array) => {
    // energies averaged over half a second first: drum hits and syllables come and go within a section
    const e = meanFilter(e0, half), of = meanFilter(of0, half);
    const lv = new Float32Array(n);
    for (let i = 0; i < n; i++) lv[i] = of[i] > 0 && e[i] >= share * of[i] ? dB(e[i]) : -120;
    return lv;
  };
  const regionsOf = (lv: Float32Array, below: number, cap: number) => {
    const loud = percentile(lv, 0.9);
    if (loud <= -100) return [];
    const on = loud - below;
    return activityRegions(lv, m.frameMs, { on, off: on - 6, minMs: 2000, gapMs: 1500, smoothMs: 250, cap });
  };
  const out: DetectedSource[] = [
    // drums by the rises of the noise-like percussive energy above 250 Hz (snare, hats, the click of a
    // kick): a loud bass does not hide them there, a steady tone's leak does not rise, and a note's
    // attack is narrow-band (flatness near 0), not noise
    { source: 'drums', regions: regionsOf(part(rises(m.percHi.map((e, i) => e * m.percFlat[i] ** 2)), 0, m.totalHi), 12, MIX_CAP.drums) },
    { source: 'bass', regions: regionsOf(part(m.low, MIX_SHARE.bass, m.total), 18, MIX_CAP.bass) },
  ];
  out.push({ source: MID_NAME, regions: regionsOf(part(m.mid, MIX_SHARE.mid, m.total), 18, MIX_CAP.mid) });
  return out.filter((s) => s.regions.length);
}
