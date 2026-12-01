/**
 * Sound attacks to the millisecond, and what each sound is.
 *
 * The beat-tracking analysis (analysis.ts) looks at the song in 46 ms windows every 10 ms: enough
 * to find a tempo, too coarse to say exactly when a sound starts. Here the mix is split into four
 * bands (low < 200 Hz, 200 Hz–1 kHz, 1–5 kHz, > 5 kHz) and each band's energy is measured in 2 ms
 * windows every 0.5 ms. An attack is a rise of a band's energy above what it was just before (the
 * loudest 2 ms of the previous 10–50 ms): the rise is compared with the song's own rises around it,
 * so a soft attack in a quiet passage counts and a loud one in a dense passage must stand out.
 * The attack time is where that band's energy first climbs `ATTACK_RISE_DB` above the level before
 * it, interpolated between 0.5 ms steps: the start of the sound, not its peak.
 *
 * Each attack also says what kind of sound it is, from the sound itself (no grid, no tempo):
 * which bands rose and how much, its loudness, its brightness (spectral centroid), how noise-like
 * it is (flatness), its pitch when it has one (YIN), its stereo position, how sharp the rise is,
 * and how long it lasts (until it falls well below its peak or another sound starts over it).
 * Nothing here is rounded to a beat.
 */
import { fftInPlace, analyze, detectOnsets, MAP_LEAD_MS } from './analysis';

export interface Attack {
  /** ms, not rounded to anything */
  time: number;
  /** strongest rise in any band (dB) */
  rise: number;
  /** peak level per band just after the attack (dB, same scale as `level`): which bands carry the sound */
  levels: [number, number, number, number];
  /** rise per band (dB): low, low-mid, high-mid, high */
  bands: [number, number, number, number];
  /** the band that rose most (0 low … 3 high) */
  band: number;
  /** peak level just after the attack (dB, relative to the song's loudest 2 ms) */
  level: number;
  /** how much it stands out from the attacks around it (0..1, the song's own scale) */
  salience: number;
  /** spectral centroid (Hz) just after the attack */
  centroid: number;
  /** 0 tonal … 1 noise */
  flatness: number;
  /** fundamental (Hz) when the sound is pitched, else 0; and how clearly (0..1) */
  pitch: number;
  pitchClarity: number;
  /** stereo position -1 left … 1 right (0 for mono) */
  pan: number;
  /** time from the attack to the peak (ms): small = sharp hit, large = swell */
  riseMs: number;
  /** how long the sound lasts (ms): until it is SUSTAIN_DROP_DB under its peak, or the next sound in its band */
  sustainMs: number;
  /** what ended the sustain: its band fell SUSTAIN_DROP_DB under the peak, the next sound in the band began, or the audio ended */
  endBy?: 'level' | 'next' | 'audio-end';
}

export const ATTACK_HOP_MS = 0.5;
export const ATTACK_WIN_MS = 2;
/** the attack time: where the energy has climbed this far above the level before the sound */
export const ATTACK_RISE_DB = 6;
/** a band's rise must be at least this (dB) to be an attack at all */
export const MIN_RISE_DB = 5;
/** a sound has ended when its band is this far under its peak */
export const SUSTAIN_DROP_DB = 10;
/** a band takes part in a sound when it is within this many dB of the sound's loudest band */
export const BAND_RELEVANT_DB = 25;
export const BAND_EDGES = [200, 1000, 5000];

// ------------------------------------------------------------------ filters

/** RBJ biquad, applied in place on a copy */
function biquad(x: Float32Array, sr: number, type: 'lp' | 'hp', f0: number, q = Math.SQRT1_2): Float32Array {
  const w = (2 * Math.PI * Math.min(f0, sr * 0.45)) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
  const b0 = type === 'lp' ? (1 - cs) / 2 : (1 + cs) / 2, b1 = type === 'lp' ? 1 - cs : -(1 + cs), b2 = b0;
  const a0 = 1 + al, a1 = -2 * cs, a2 = 1 - al;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
/** zero-phase (forward and backward): band edges do not shift attacks in time */
function zeroPhase(x: Float32Array, sr: number, type: 'lp' | 'hp', f0: number): Float32Array {
  const f = biquad(x, sr, type, f0).reverse();
  return biquad(f, sr, type, f0).reverse();
}

export function splitBands(pcm: Float32Array, sr: number): Float32Array[] {
  const low = zeroPhase(pcm, sr, 'lp', BAND_EDGES[0]);
  const hp1 = zeroPhase(pcm, sr, 'hp', BAND_EDGES[0]);
  const lowMid = zeroPhase(hp1, sr, 'lp', BAND_EDGES[1]);
  const hp2 = zeroPhase(pcm, sr, 'hp', BAND_EDGES[1]);
  const highMid = zeroPhase(hp2, sr, 'lp', BAND_EDGES[2]);
  const high = zeroPhase(pcm, sr, 'hp', BAND_EDGES[2]);
  return [low, lowMid, highMid, high];
}

/** energy (dB) in 2 ms windows every 0.5 ms, centred on each step */
export function bandEnvelope(x: Float32Array, sr: number): Float32Array {
  const hop = (sr * ATTACK_HOP_MS) / 1000, half = Math.max(1, Math.round((sr * ATTACK_WIN_MS) / 2000));
  const n = Math.floor(x.length / hop);
  // running sum of squares
  const cs = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) cs[i + 1] = cs[i] + x[i] * x[i];
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const c = Math.round(k * hop), a = Math.max(0, c - half), b = Math.min(x.length, c + half);
    out[k] = 10 * Math.log10((cs[b] - cs[a]) / Math.max(1, b - a) + 1e-12);
  }
  return out;
}

// ------------------------------------------------------------------ detection

const maxOf = (x: Float32Array) => { let m = -Infinity; for (let i = 0; i < x.length; i++) if (x[i] > m) m = x[i]; return m; };

interface Rise { k: number; band: number; rise: number; pre: number }

/** the loudest level in [k-a, k-b) steps: what the band was doing just before step k */
function preLevel(e: Float32Array, k: number, from: number, to: number): number {
  let m = -120;
  for (let j = Math.max(0, k - from); j < Math.max(0, k - to); j++) if (e[j] > m) m = e[j];
  return m;
}

export interface AttackOptions {
  /** 0..1: lower finds fewer, only clear attacks; higher finds softer ones */
  sensitivity?: number;
  /** stereo channels, for the pan of each attack */
  left?: Float32Array;
  right?: Float32Array;
  /** where the attack time is read: the band that rose most, the whole signal, or the treble (> 1 kHz) */
  timeFrom?: 'band' | 'full' | 'treble';
  /** the attack time: where the level has climbed ATTACK_RISE_DB above the level before, or the steepest point of the rise */
  timePoint?: 'rise' | 'slope';
  /**
   * how attacks are found: a band's level rising over its recent past ('rise'), new spectral content
   * appearing in a band (spectral flux in 23 ms windows every 2.9 ms: sees a sound arriving over
   * others still ringing) ('flux'), or both
   */
  detect?: 'rise' | 'flux' | 'both';
  /**
   * every attack is a real rise: a beat-tracking onset is kept only where some band's level climbs
   * over its last 10–50 ms (otherwise the end of a short sound can read as an onset). Strict audio
   * mode uses it; the other engines keep those onsets for dense textures.
   */
  requireRise?: boolean;
  /**
   * one attack per band and moment instead of one per moment: rises in different bands within
   * 12 ms stay separate attacks (Vibe Mapping tells simultaneous sounds apart by their stereo
   * position afterwards), and a sound's sustain ends only at the next attack in its own band
   */
  perBand?: boolean;
}

export function detectAttacks(pcm: Float32Array, sr: number, o: AttackOptions = {}): Attack[] {
  const bands = splitBands(pcm, sr);
  const env = bands.map((b) => bandEnvelope(b, sr));
  const full = bandEnvelope(pcm, sr);
  const treble = o.timeFrom === 'treble' ? bandEnvelope(zeroPhase(pcm, sr, 'hp', 1000), sr) : null;
  const n = full.length;
  const steps = (ms: number) => Math.round(ms / ATTACK_HOP_MS);
  const top = maxOf(full);
  // rise per band: now (the 2 ms window) against the loudest of the 10–50 ms before
  const riseOf = env.map((e) => {
    const r = new Float32Array(n);
    for (let k = steps(50); k < n; k++) r[k] = e[k] - preLevel(e, k, steps(50), steps(10));
    return r;
  });
  // a band's rises that stand out from its own rises in the surrounding 2 s
  const sens = o.sensitivity ?? 0.5;
  const cands: Rise[] = [];
  const mode = o.detect ?? 'rise';
  if (mode !== 'rise') {
    // flux candidates: their time is refined on the band's level like the others (below)
    for (const f of fluxCandidates(pcm, sr, sens)) {
      const k = Math.max(0, Math.min(n - 1, Math.round(f.time / ATTACK_HOP_MS)));
      // the steepest rise of that band's level within 20 ms before and 8 ms after the flux peak
      const e = env[f.band];
      let best = k, d = -Infinity;
      for (let j = Math.max(1, k - steps(20)); j <= Math.min(n - 2, k + steps(8)); j++) { const sl = e[j + 1] - e[j - 1]; if (sl > d) { d = sl; best = j; } }
      // the band's level must actually rise there (3 dB over its last 10–50 ms), unless the new
      // content is strong (half of the band's strong flux peaks): a hit inside a dense texture
      if (riseOf[f.band][best] < (f.strong ? 1 : 3)) continue;
      cands.push({ k: best, band: f.band, rise: riseOf[f.band][best], pre: preLevel(e, best, steps(50), steps(10)) });
    }
  }
  if (mode !== 'rise') {
    // beat-tracking onsets (46 ms spectral flux, analysis.ts): they hear a sound arriving inside a
    // dense texture where no single band rises cleanly; their time is redone here on the band that
    // rises most around them (steepest climb within 25 ms before to 10 ms after)
    for (const on of detectOnsets(analyze(pcm, sr), 0.5)) {
      const k = Math.round((on.time + MAP_LEAD_MS) / ATTACK_HOP_MS);
      let bestB = 0, best = k, d = -Infinity;
      for (let b = 0; b < 4; b++) {
        const e = env[b];
        for (let j = Math.max(1, k - steps(25)); j <= Math.min(n - 2, k + steps(10)); j++) { const sl = e[j + 1] - e[j - 1]; if (sl > d) { d = sl; best = j; bestB = b; } }
      }
      if (o.requireRise && ![0, 1, 2, 3].some((b) => riseOf[b][best] > 0)) continue;
      cands.push({ k: best, band: bestB, rise: Math.max(riseOf[bestB][best], 3), pre: preLevel(env[bestB], best, steps(50), steps(10)) });
    }
  }
  if (mode !== 'rise') {
    // swells: a band's smoothed level climbs at least 9 dB from a trough within 120 ms (a pulsing
    // texture, a side-chained pad, a bowed or blown note): the time is the steepest point of the climb
    for (let b = 0; b < 4; b++) for (const c of swellCandidates(env[b], steps)) {
      if (env[b][c.k] < maxOf(env[b]) - 60) continue;
      cands.push({ k: c.k, band: b, rise: c.rise, pre: c.pre });
    }
  }
  for (let b = 0; b < 4 && mode !== 'flux'; b++) {
    const r = riseOf[b], e = env[b];
    // a band that is silent here cannot attack (its "rise" is noise over nothing)
    const floor = maxOf(e) - 60;
    const win = steps(1000), block = steps(250);
    let thr = 0;
    for (let k = 0; k < n; k++) {
      if (k % block === 0) {
        // the threshold: above the band's ordinary fluctuation around here (its 90th percentile of
        // rises; attacks are a few % of the time), by a margin the sensitivity eases
        const vals: number[] = [];
        for (let j = Math.max(0, k - win); j < Math.min(n, k + win); j += 4) vals.push(r[j]);
        vals.sort((x, y) => x - y);
        const p = vals.length ? vals[Math.floor(vals.length * 0.9)] : 0;
        thr = Math.max(MIN_RISE_DB, p + 6 - 6 * sens);
      }
      if (r[k] < thr || e[k] < floor) continue;
      // a local maximum of the rise within ±10 ms
      let isMax = true;
      for (let j = Math.max(0, k - steps(10)); j <= Math.min(n - 1, k + steps(10)); j++) if (r[j] > r[k] || (r[j] === r[k] && j < k)) { isMax = false; break; }
      if (isMax) cands.push({ k, band: b, rise: r[k], pre: preLevel(e, k, steps(50), steps(10)) });
    }
  }
  // a band counts only where it carries the sound: within BAND_RELEVANT_DB of the loudest band just
  // after (a click's rise in an otherwise empty band, or the hiss of a silent band, is not a sound)
  const bandPeak = (b: number, k: number) => { let m = -120; for (let j = k; j < Math.min(n, k + steps(40)); j++) if (env[b][j] > m) m = env[b][j]; return m; };
  const relevant = (c: Rise) => { const own = bandPeak(c.band, c.k); let loud = -120; for (let b = 0; b < 4; b++) loud = Math.max(loud, bandPeak(b, c.k)); return own >= loud - BAND_RELEVANT_DB; };
  for (let i = cands.length - 1; i >= 0; i--) if (!relevant(cands[i])) cands.splice(i, 1);
  if (o.perBand) {
    // per band, a quiet passage's noise flickers (in 2 ms windows a narrow band's noise swings
    // over 10 dB): a sound stands at least 12 dB over the band's local floor (its 20th percentile
    // within 2 s, every 250 ms) and within 50 dB of the song's loudest moment
    const block = steps(250), floors = env.map((e) => {
      const f = new Float32Array(Math.ceil(n / block));
      for (let i = 0; i < f.length; i++) {
        const v: number[] = [];
        for (let j = Math.max(0, (i - 8) * block); j < Math.min(n, (i + 9) * block); j += 8) v.push(e[j]);
        v.sort((x, y) => x - y);
        f[i] = v[Math.floor(v.length * 0.2)] ?? -120;
      }
      return f;
    });
    for (let i = cands.length - 1; i >= 0; i--) { const c = cands[i]; const p = bandPeak(c.band, c.k); if (p < floors[c.band][Math.floor(c.k / block)] + 12 || p < top - 50) cands.splice(i, 1); }
  }
  // one attack per moment: rises of several bands within 12 ms are one sound
  cands.sort((x, y) => x.k - y.k);
  const groups: Rise[][] = [], open: (Rise[] | undefined)[] = [];
  for (const c of cands) {
    // the same sound found by several detectors (rise, flux, swell, beat onset) is one group
    const g = o.perBand ? open[c.band] : groups[groups.length - 1];
    if (g && c.k - g[0].k <= steps(12)) g.push(c); else { const ng = [c]; groups.push(ng); open[c.band] = ng; }
  }
  const out: Attack[] = [];
  for (const g of groups) {
    const main = g.reduce((m, c) => (c.rise > m.rise ? c : m));
    const e = env[main.band];
    const time = attackTime(o.timeFrom === 'full' ? full : o.timeFrom === 'treble' ? treble! : e, main.k, o.timePoint ?? 'rise', steps);
    let k = Math.max(0, Math.round(time / ATTACK_HOP_MS));
    // peak within 60 ms
    let pk = main.k, peak = e[main.k];
    for (let j = main.k; j < Math.min(n, main.k + steps(60)); j++) if (e[j] > peak) { peak = e[j]; pk = j; }
    let fullPeak = -120;
    for (let j = k; j < Math.min(n, k + steps(60)); j++) fullPeak = Math.max(fullPeak, full[j]);
    const bandsRise: [number, number, number, number] = [0, 0, 0, 0];
    for (let b = 0; b < 4; b++) {
      let m = 0;
      for (let j = Math.max(0, main.k - steps(12)); j < Math.min(n, main.k + steps(12)); j++) m = Math.max(m, riseOf[b][j]);
      bandsRise[b] = +m.toFixed(1);
    }
    const levels = [0, 1, 2, 3].map((b) => +(bandPeak(b, k) - top).toFixed(1)) as [number, number, number, number];
    const loudest = Math.max(...levels);
    // bands that do not carry the sound do not count as rising with it
    for (let b = 0; b < 4; b++) if (levels[b] < loudest - BAND_RELEVANT_DB) bandsRise[b] = 0;
    out.push({
      time: +time.toFixed(2), rise: +main.rise.toFixed(1), bands: bandsRise, levels, band: main.band, level: +(fullPeak - top).toFixed(1),
      salience: 0, centroid: 0, flatness: 0, pitch: 0, pitchClarity: 0, pan: 0,
      riseMs: +((pk - k) * ATTACK_HOP_MS).toFixed(1), sustainMs: 0,
    });
  }
  // refined times can bring two groups together: one sound per 12 ms (the stronger rise wins)
  out.sort((x, y) => x.time - y.time);
  for (let i = out.length - 1; i > 0; i--) {
    // per band: the nearest earlier attack in the same band
    let j = i - 1;
    if (o.perBand) while (j >= 0 && out[j].band !== out[i].band && out[i].time - out[j].time <= 12) j--;
    if (j < 0 || out[i].time - out[j].time > 12 || (o.perBand && out[j].band !== out[i].band)) continue;
    const [keep, drop] = out[i].rise > out[j].rise ? [i, j] : [j, i];
    for (let b = 0; b < 4; b++) out[keep].bands[b] = Math.max(out[keep].bands[b], out[drop].bands[b]);
    out.splice(drop, 1);
  }
  // how long each sound lasts: until its band is SUSTAIN_DROP_DB under the peak, or the next sound in
  // that band (one whose strongest band it is, or that rises at least 3 dB there): in a pulsing
  // texture each pulse is a new sound, not the continuation of the last one
  for (let i = 0; i < out.length; i++) {
    const a = out[i], e = env[a.band];
    const k0 = Math.round(a.time / ATTACK_HOP_MS);
    let peak = -120, kp = k0;
    for (let j = k0; j < Math.min(n, k0 + steps(60)); j++) if (e[j] > peak) { peak = e[j]; kp = j; }
    let next = n;
    for (let j = i + 1; j < out.length; j++) if (out[j].band === a.band || (!o.perBand && out[j].bands[a.band] >= 3)) { next = Math.round(out[j].time / ATTACK_HOP_MS); break; }
    let k = kp;
    // a 20 ms median of the band level, so a vibrato or a tremolo dip does not end the sound
    const lvl = (j: number) => { const w: number[] = []; for (let q = j - steps(10); q <= j + steps(10); q += 4) w.push(e[Math.max(0, Math.min(n - 1, q))]); w.sort((x, y) => x - y); return w[w.length >> 1]; };
    while (k < next && k < n - 1 && lvl(k) > peak - SUSTAIN_DROP_DB) k += 4;
    a.sustainMs = +((Math.min(k, next) - k0) * ATTACK_HOP_MS).toFixed(1);
    a.endBy = k >= next ? 'next' : k >= n - 1 ? 'audio-end' : 'level';
  }
  describeAttacks(out, pcm, sr, o.left, o.right);
  // salience: the rise and the level against the attacks of the surrounding 4 s
  for (let i = 0; i < out.length; i++) {
    const near = out.filter((x) => Math.abs(x.time - out[i].time) <= 2000);
    const rank = (f: (x: Attack) => number) => near.filter((x) => f(x) < f(out[i])).length / Math.max(1, near.length - 1);
    out[i].salience = +(0.6 * rank((x) => x.rise) + 0.4 * rank((x) => x.level)).toFixed(3);
  }
  return out;
}

/** swell starts in a band level curve (0.5 ms steps): trough -> at least 9 dB higher within 120 ms, at most one per 80 ms */
export function swellCandidates(e: Float32Array, steps: (ms: number) => number): { k: number; rise: number; pre: number }[] {
  const n = e.length, H = steps(2), sm = new Float32Array(Math.ceil(n / H));
  // 10 ms moving average of the level, every 2 ms
  const w = steps(5);
  for (let i = 0; i < sm.length; i++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, i * H - w); j <= Math.min(n - 1, i * H + w); j += 2) { s += e[j]; c++; }
    sm[i] = s / Math.max(1, c);
  }
  const out: { k: number; rise: number; pre: number }[] = [];
  const near = 15, ahead = 60; // ±30 ms for a trough, 120 ms to the top (in 2 ms steps)
  let last = -Infinity;
  for (let i = near; i < sm.length - 1; i++) {
    let trough = true;
    for (let j = i - near; j <= Math.min(sm.length - 1, i + near); j++) if (sm[j] < sm[i]) { trough = false; break; }
    if (!trough) continue;
    let top = i;
    for (let j = i; j <= Math.min(sm.length - 1, i + ahead); j++) if (sm[j] > sm[top]) top = j;
    const rise = sm[top] - sm[i];
    if (rise < 9 || i - last < 40) continue;
    // new energy, not a wobble: the top reaches the level of the 400 ms before (beating inside a
    // fading chord tops out lower each time; a pulse in a texture keeps its height)
    let before = -Infinity;
    for (let j = Math.max(0, i - 200); j < i; j++) before = Math.max(before, sm[j]);
    if (sm[top] < before - 1) continue;
    // the steepest point of the climb, back on the 0.5 ms curve
    let best = i, d = -Infinity;
    for (let j = i; j < top; j++) { const sl = sm[j + 1] - sm[j]; if (sl > d) { d = sl; best = j; } }
    out.push({ k: Math.min(n - 1, best * H + (H >> 1)), rise, pre: sm[i] });
    last = i;
  }
  return out;
}

/**
 * Spectral-flux candidates: 512-sample windows (23 ms at 22.05 kHz) every 64 samples (2.9 ms), the
 * positive change of log magnitude per band, peaks above the band's own median + 3 MADs (eased by
 * the sensitivity) in the surrounding 2 s, at least 30 ms apart in a band. Returns the window centre
 * of each peak and its band.
 */
export function fluxCandidates(pcm: Float32Array, sr: number, sens = 0.5): { time: number; band: number; strength: number; strong: boolean }[] {
  const N = 512, H = 64, frames = Math.max(0, Math.floor((pcm.length - N) / H));
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const hz = sr / N, edges = [1, Math.round(BAND_EDGES[0] / hz), Math.round(BAND_EDGES[1] / hz), Math.round(BAND_EDGES[2] / hz), N / 2];
  const re = new Float64Array(N), im = new Float64Array(N);
  let prev = new Float64Array(N / 2), cur = new Float64Array(N / 2);
  const flux = [0, 1, 2, 3].map(() => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < N; i++) { re[i] = pcm[f * H + i] * win[i]; im[i] = 0; }
    fftInPlace(re, im);
    for (let k = 1; k < N / 2; k++) cur[k] = Math.log1p(1000 * Math.hypot(re[k], im[k]));
    if (f > 0) for (let b = 0; b < 4; b++) {
      let s = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) { const d = cur[k] - prev[k]; if (d > 0) s += d; }
      flux[b][f] = s / Math.max(1, edges[b + 1] - edges[b]);
    }
    [prev, cur] = [cur, prev];
  }
  const out: { time: number; band: number; strength: number; strong: boolean }[] = [];
  const frameMs = (H / sr) * 1000, half = Math.round(1000 / frameMs), gap = Math.round(30 / frameMs), block = Math.round(250 / frameMs);
  for (let b = 0; b < 4; b++) {
    const x = flux[b];
    // a floor for the whole song: a fifth of the band's strong flux peaks (its 99.5th percentile), so
    // the ripple of a drone or a noise bed does not count in a quiet passage
    const sorted = Float32Array.from(x).sort();
    const p995 = sorted[Math.floor(sorted.length * 0.995)] ?? 0, floor = 0.2 * p995;
    let thr = Infinity, last = -gap;
    for (let f = 1; f < frames - 1; f++) {
      if (f % block === 1) {
        const vals: number[] = [];
        for (let j = Math.max(0, f - half); j < Math.min(frames, f + half); j += 2) vals.push(x[j]);
        vals.sort((p, q) => p - q);
        const med = vals[vals.length >> 1] ?? 0;
        const mad = (vals.map((v) => Math.abs(v - med)).sort((p, q) => p - q)[vals.length >> 1] ?? 0) || 1e-6;
        thr = med + (4.5 - 3 * sens) * mad;
      }
      if (x[f] < thr || x[f] < floor || x[f] < x[f - 1] || x[f] < x[f + 1] || f - last < gap) continue;
      last = f;
      out.push({ time: ((f * H + N / 2) / sr) * 1000, band: b, strength: x[f], strong: x[f] >= 0.5 * p995 });
    }
  }
  return out.sort((p, q) => p.time - q.time);
}

/**
 * The attack time (ms) on a level curve, around the rise found at step k: where it first climbs
 * ATTACK_RISE_DB above its level of the 10–50 ms before ('rise'), or its steepest climb ('slope'),
 * interpolated between steps.
 */
function attackTime(e: Float32Array, k0: number, point: 'rise' | 'slope', steps: (ms: number) => number): number {
  const pre = preLevel(e, k0, steps(50), steps(10));
  if (point === 'slope') {
    let best = k0, d = -Infinity;
    for (let j = Math.max(1, k0 - steps(15)); j <= Math.min(e.length - 2, k0 + steps(5)); j++) {
      const s = e[j + 1] - e[j - 1];
      if (s > d) { d = s; best = j; }
    }
    // the vertex of a parabola through the slopes around the steepest step
    const sl = (j: number) => (e[Math.min(e.length - 1, j + 1)] - e[Math.max(0, j - 1)]);
    const a = sl(best - 1), b = sl(best), c = sl(best + 1), den = a - 2 * b + c;
    const off = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    return (best + off) * ATTACK_HOP_MS;
  }
  const target = pre + ATTACK_RISE_DB;
  let k = k0;
  while (k > k0 - steps(40) && k > 0 && e[k - 1] >= target) k--;
  const frac = k > 0 && e[k] !== e[k - 1] ? Math.max(0, Math.min(1, (target - e[k - 1]) / (e[k] - e[k - 1]))) : 0;
  return (k - 1 + frac) * ATTACK_HOP_MS;
}

// ------------------------------------------------------------------ what each sound is

const WIN = 2048;
/** centroid, flatness, pitch (YIN) and pan of each attack, from 93 ms just after it */
export function describeAttacks(list: Attack[], pcm: Float32Array, sr: number, left?: Float32Array, right?: Float32Array): void {
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  const hann = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  for (const a of list) {
    const s0 = Math.round(((a.time + 5) / 1000) * sr);
    // spectrum of the first 93 ms (shorter sounds: what is there)
    for (let i = 0; i < WIN; i++) { re[i] = (pcm[s0 + i] ?? 0) * hann[i]; im[i] = 0; }
    fftInPlace(re, im);
    let num = 0, den = 0, logs = 0, lin = 0, cnt = 0;
    for (let k = 1; k < WIN / 2; k++) {
      const m = Math.hypot(re[k], im[k]) + 1e-9, f = (k * sr) / WIN;
      num += f * m; den += m;
      if (f > 60 && f < 8000) { logs += Math.log(m); lin += m; cnt++; }
    }
    a.centroid = Math.round(den ? num / den : 0);
    a.flatness = +(cnt ? Math.exp(logs / cnt) / (lin / cnt) : 0).toFixed(3);
    // pitch only where there can be one (a noise burst has none)
    const y = a.flatness < 0.5 ? yin(pcm, s0, Math.round(sr * 0.046), sr) : { f0: 0, clarity: 0 };
    a.pitch = y.clarity >= 0.5 ? +y.f0.toFixed(1) : 0;
    a.pitchClarity = +y.clarity.toFixed(2);
    if (left && right) {
      let l = 0, r = 0;
      for (let i = s0; i < s0 + Math.round(sr * 0.05) && i < left.length; i++) { l += left[i] * left[i]; r += right[i] * right[i]; }
      a.pan = l + r > 0 ? +((r - l) / (r + l)).toFixed(2) : 0;
    }
  }
}

/** YIN fundamental (Hz) of n samples from s0, 55–1500 Hz; clarity 1 - the dip's depth */
export function yin(x: Float32Array, s0: number, n: number, sr: number): { f0: number; clarity: number } {
  const tauMin = Math.floor(sr / 1500), tauMax = Math.min(Math.floor(sr / 55), Math.floor(n / 2));
  const d = new Float64Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0;
    for (let i = 0; i < n - tau; i++) { const v = (x[s0 + i] ?? 0) - (x[s0 + i + tau] ?? 0); s += v * v; }
    d[tau] = s;
  }
  // cumulative mean normalised difference
  let run = 0, best = -1;
  const cm = new Float64Array(tauMax + 1);
  cm[0] = 1;
  for (let tau = 1; tau <= tauMax; tau++) { run += d[tau]; cm[tau] = run > 0 ? (d[tau] * tau) / run : 1; }
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (cm[tau] < 0.2) { while (tau + 1 <= tauMax && cm[tau + 1] < cm[tau]) tau++; best = tau; break; }
  }
  if (best < 0) { let m = Infinity; for (let tau = tauMin; tau <= tauMax; tau++) if (cm[tau] < m) { m = cm[tau]; best = tau; } }
  if (best <= 0) return { f0: 0, clarity: 0 };
  // parabolic interpolation of the dip
  const a = cm[best - 1] ?? cm[best], b = cm[best], c = cm[best + 1] ?? cm[best];
  const den = a - 2 * b + c, off = den > 0 ? (0.5 * (a - c)) / den : 0;
  return { f0: sr / (best + off), clarity: Math.max(0, Math.min(1, 1 - b)) };
}
