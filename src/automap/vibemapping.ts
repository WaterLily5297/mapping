/**
 * Vibe Mapping: the chart is the song's sounds as heard — each sound's start, its length and where
 * it sits between the left and right speakers. Nothing here was fitted to charts: no Ranked lane
 * model, no generative AI, no patterns, no difficulty target.
 *
 * 1. Sounds. Attacks are found per frequency band (attacks.ts with `perBand` and `requireRise`):
 *    the same sound reported by several detectors in one band within 12 ms is one attack, and
 *    attacks in different bands stay separate. Each band attack is then split by stereo position
 *    (below), and band attacks within 12 ms at the same position (|Δx| < 0.15) are one sound across
 *    bands. Sounds close in time stay separate when they are in different positions, or more than
 *    12 ms apart.
 *    A weak attack within 30 ms before a stronger one in its band, whose own FFT bins rose under
 *    10 dB, is the band filter's echo of that sound and is dropped.
 * 2. Start: the attack time, rounded only to the millisecond `.osu` stores. No grid, no sync lead.
 * 3. Length: a sound lasting at least `holdFromMs` is a hold to its measured end. `endBy` says how
 *    the end was found: its band fell 10 dB under the sound's peak ('level'), the next sound in the
 *    same band began ('next'; two overlapping sounds in one band cannot be followed apart), or the
 *    audio ended. The end is never changed for playability.
 * 4. Position. In the window after the attack (up to 46 ms, shorter when the band attacks again
 *    sooner) against the same window before it, each FFT bin in the attack's band, and in every band that rose with it, the left and right channels gained: the sound itself, not
 *    what was already ringing (a band that only rose because a neighbour's sound leaked through the
 *    band filters so gets that sound's position, and joins it below). Each bin's
 *    position is x = asin((R - L) / (R + L)) * 2 / pi (the equal-power pan law inverted). An
 *    energy-weighted histogram of x shows one peak per source, and a sound's position is the
 *    energy-weighted mean x of the bins near its peak (a ratio of summed energies would let a
 *    little noise pull a hard-panned sound inwards: asin is steep at the edges); separate peaks (at least 0.3 apart,
 *    each over 20% of the new energy, a dip between them) are simultaneous sounds. A sound's L and
 *    R shares come from the bins within ±0.15 of its peak (scattered bins are noise or other sounds).
 * 5. Lane: the keyboard splits -1 … 1 into equal parts. Fixed centre rule: |x| < CENTRE_PAN is
 *    centred; an odd key count puts it in the middle lane; an even one, which has no middle lane,
 *    puts it in the lane just left of the centre (lane K/2, counting from 1). Mono audio (one
 *    channel, or two identical ones) has no position, so every sound is centred.
 * 6. Collisions. Sounds are taken in a fixed order (time, then lane, position, band, source). A
 *    sound whose lane is still held, or already has a note at that millisecond, cannot be written
 *    in a valid `.osu`. It is listed with the sound that blocked it; nothing is moved or shortened.
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import { fftInPlace } from './analysis';
import { BAND_EDGES, type Attack } from './attacks';

export const CENTRE_PAN = 0.05;
/** attacks of one sound across bands, and the detectors' duplicates, lie within this (ms) */
export const SAME_SOUND_MS = 12;
const MIN_RISE = 10, ECHO_MS = 30, SAME_PLACE = 0.15, SPLIT_GAP = 0.3, SPLIT_SHARE = 0.2, WIN_MS = 46, N = 2048, HIST = 41;

export const VIBE_ATTACKS = { detect: 'both', timeFrom: 'band', timePoint: 'slope', requireRise: true, perBand: true } as const;

export interface VibeSource { name: string; attacks: Attack[]; pcm: Float32Array; rate: number; left?: Float32Array; right?: Float32Array }
export interface VibeOptions {
  keys: number;
  /** sounds lasting at least this long become holds (ms) */
  holdFromMs?: number;
  /** follow sounds through later ones on their own frequencies (default true; false: the band level alone, for comparison) */
  followEnds?: boolean;
  range?: { lo: number; hi: number };
  timing?: { time: number; beatLength: number; meter?: number }[];
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
}
export interface VibeSound {
  source: string;
  /** detected start (ms, unrounded) and the start written (ms) */
  detected: number;
  time: number;
  /** written end (ms) when the sound is a hold; the measured sustain and what ended it */
  end?: number;
  sustainMs: number;
  /**
   * how the end was found: 'level' its band fell 10 dB under the sound's peak; 'own-bins' it rang
   * on while later sounds came in, and was followed on its own frequencies (and its own channels)
   * until they fell 10 dB; 'masked' a later sound at nearly the same place took over its
   * frequencies (struck again, or two sounds the mix alone cannot tell apart): it ends there;
   * 'audio-end' the audio ended first
   */
  endBy: VibeEnd;
  /** later sounds that came in while it rang (it was followed through them) */
  through?: number;
  /** the later sound that took over its frequencies ('masked') */
  maskedBy?: number;
  /** bands the sound was found in (0 < 200 Hz, 1 < 1 kHz, 2 < 5 kHz, 3 above) */
  bands: number[];
  /** shares of the sound's new energy in the left and right channel (sum 1) */
  left: number;
  right: number;
  pan: number;
  centred: boolean;
  lane: number;
  /** written as a note, or blocked (the sound that held its lane) */
  blockedBy?: { time: number; end?: number };
}
export type VibeEnd = 'level' | 'own-bins' | 'masked' | 'audio-end';
export interface VibeResult {
  map: Beatmap;
  stars: number;
  sounds: VibeSound[];
  report: { sounds: number; notes: number; holds: number; centred: number; collisions: number; mono: boolean; perLane: number[]; endBy: Record<string, number> };
}

export function isMono(left?: Float32Array, right?: Float32Array): boolean {
  if (!left || !right) return true;
  let diff = 0, sum = 0;
  for (let i = 0; i < left.length; i += 7) { const d = left[i] - right[i]; diff += d * d; sum += left[i] * left[i] + right[i] * right[i]; }
  return sum === 0 || diff / sum < 1e-6;
}

/** equal-power pan position (-1 … 1) from the energy ratio (R - L) / (R + L) */
export const panFromRatio = (p: number) => (Math.asin(Math.max(-1, Math.min(1, p))) * 2) / Math.PI;

/** the lane of a pan position, with the fixed centre rule */
export function laneForPan(pan: number, keys: number): number {
  if (keys <= 1) return 0;
  if (Math.abs(pan) < CENTRE_PAN) return keys % 2 ? (keys - 1) / 2 : keys / 2 - 1;
  return Math.max(0, Math.min(keys - 1, Math.floor(((pan + 1) / 2) * keys)));
}

/** the positions of the sounds starting at an attack, in its band: one per stereo peak */
export interface StereoPart { pan: number; left: number; right: number; share: number; /** the FFT bins (N = 2048) the sound brought: its energy at least doubled there */ bins: number[]; /** how far those bins rose (after / before, in energy) */ rise: number }
export function stereoParts(a: Attack, left: Float32Array, right: Float32Array, rate: number, winMs = WIN_MS): StereoPart[] {
  const w = Math.max(8, Math.min(N, Math.round((Math.max(12, Math.min(WIN_MS, winMs)) * rate) / 1000)));
  const t = Math.round((a.time * rate) / 1000);
  const spec = (x: Float32Array, s0: number) => {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < w; i++) re[i] = (x[s0 + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / w));
    fftInPlace(re, im);
    const p = new Float64Array(N / 2);
    for (let k = 0; k < N / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k];
    return p;
  };
  const [lPost, rPost, lPre, rPre] = [spec(left, t), spec(right, t), spec(left, t - w), spec(right, t - w)];
  // the bins of every band rising with the attack (a band filter lets a neighbour's sound through:
  // measured with the bands it really rose in, that piece gets the sound's own position)
  const edges = [0, ...BAND_EDGES, rate / 2], hz = rate / N;
  const inBand = (k: number) => { const f = k * hz; for (let b = 0; b < 4; b++) if ((b === a.band || a.bands[b] > 0) && f >= edges[b] && f < edges[b + 1]) return true; return false; };
  // a bin counts by the energy it gained (both channels together), at the left/right balance it has after the attack
  const gain = (k: number) => Math.max(0, lPost[k] + rPost[k] - lPre[k] - rPre[k]);
  let total = 0, postTotal = 0;
  for (let k = 1; k < N / 2; k++) if (inBand(k)) { total += gain(k); postTotal += lPost[k] + rPost[k]; }
  // nothing new (a swell growing out of itself): the energy after the attack
  const useGain = total > 1e-3 * postTotal && total > 0;
  const hl = new Float64Array(HIST), hr = new Float64Array(HIST), hx = new Float64Array(HIST);
  const binH = new Int16Array(N / 2).fill(-1), binW = new Float64Array(N / 2);
  for (let k = 1; k < N / 2; k++) {
    if (!inBand(k)) continue;
    const w = useGain ? gain(k) : lPost[k] + rPost[k];
    if (w <= 0 || lPost[k] + rPost[k] <= 0) continue;
    // the balance after the attack; where the bin already held a quarter of that (another sound at
    // the same frequency), the balance of what each channel gained instead
    const held = lPre[k] + rPre[k] >= 0.25 * (lPost[k] + rPost[k]);
    const gl = Math.max(0, lPost[k] - lPre[k]), gr = Math.max(0, rPost[k] - rPre[k]);
    const [bl, br] = held && gl + gr > 0 ? [gl, gr] : [lPost[k], rPost[k]];
    const l = (w * bl) / (bl + br), r = w - l;
    const x = panFromRatio((r - l) / (r + l)), h = Math.round(((x + 1) / 2) * (HIST - 1));
    hl[h] += l; hr[h] += r; hx[h] += (l + r) * x;
    // a signature bin: the new energy dominates what was there
    if (lPost[k] + rPost[k] >= 2 * (lPre[k] + rPre[k])) { binH[k] = h; binW[k] = w; }
  }
  const xOf = (h: number) => (hl[h] + hr[h] > 0 ? hx[h] / (hl[h] + hr[h]) : 0);
  const mass = Array.from({ length: HIST }, (_, h) => hl[h] + hr[h]);
  const sum = mass.reduce((s, v) => s + v, 0);
  if (sum <= 0) return [{ pan: 0, left: 0.5, right: 0.5, share: 1, bins: [], rise: 1 }];
  const sm = mass.map((_, h) => (mass[h - 1] ?? 0) + 2 * mass[h] + (mass[h + 1] ?? 0));
  const near = (h: number) => { let m = 0; for (let j = Math.max(0, h - 3); j <= Math.min(HIST - 1, h + 3); j++) m += mass[j]; return m; };
  // peaks, strongest first, kept when far enough from stronger ones with a dip between
  const gapBins = Math.round((SPLIT_GAP / 2) * (HIST - 1));
  const peaks: number[] = [];
  const cands = sm.map((v, h) => ({ v, h })).filter(({ v, h }) => v > 0 && v >= (sm[h - 1] ?? 0) && v >= (sm[h + 1] ?? 0)).sort((x, y) => y.v - x.v || x.h - y.h);
  for (const { v, h } of cands) {
    if (!peaks.length) { peaks.push(h); continue; }
    if (near(h) < SPLIT_SHARE * sum) continue;
    if (peaks.some((p) => Math.abs(p - h) < gapBins)) continue;
    if (peaks.some((p) => { let dip = Infinity; for (let j = Math.min(p, h); j <= Math.max(p, h); j++) dip = Math.min(dip, sm[j]); return dip > 0.5 * Math.min(v, sm[p]); })) continue;
    peaks.push(h);
  }
  const parts = peaks.map(() => ({ l: 0, r: 0, x: 0 }));
  for (let h = 0; h < HIST; h++) {
    if (!mass[h]) continue;
    let best = 0;
    for (let i = 1; i < peaks.length; i++) if (Math.abs(peaks[i] - h) < Math.abs(peaks[best] - h)) best = i;
    // only bins near the peak: scattered bins are other sounds or noise
    if (Math.abs(peaks[best] - h) <= 3) { parts[best].l += hl[h]; parts[best].r += hr[h]; parts[best].x += mass[h] * xOf(h); }
  }
  const nearest = (h: number) => { let best = 0; for (let i = 1; i < peaks.length; i++) if (Math.abs(peaks[i] - h) < Math.abs(peaks[best] - h)) best = i; return Math.abs(peaks[best] - h) <= 3 ? best : -1; };
  const top = peaks.map(() => 0);
  for (let k = 0; k < N / 2; k++) if (binH[k] >= 0) { const i = nearest(binH[k]); if (i >= 0) top[i] = Math.max(top[i], binW[k]); }
  const bins: number[][] = peaks.map(() => []);
  for (let k = 0; k < N / 2; k++) if (binH[k] >= 0) { const i = nearest(binH[k]); if (i >= 0 && binW[k] >= 0.01 * top[i]) bins[i].push(k); }
  return parts
    .map(({ l, r, x }, i) => {
      let post = 0, pre = 0;
      for (const k of bins[i]) { post += lPost[k] + rPost[k]; pre += lPre[k] + rPre[k]; }
      return { pan: +(x / (l + r)).toFixed(3), left: +(l / (l + r)).toFixed(3), right: +(r / (l + r)).toFixed(3), share: +((l + r) / sum).toFixed(3), bins: bins[i], rise: post / Math.max(pre, 1e-20) };
    })
    .filter((p, i) => i === 0 || p.share >= SPLIT_SHARE)
    .sort((x, y) => x.pan - y.pan);
}

/** the end of a sound found by following its own frequencies (FFT 1024, every 10 ms) */
const FOLLOW_N = 1024, FOLLOW_HOP_MS = 10, FOLLOW_MAX_MS = 20000, FOLLOW_PLACE = 0.5;
/** a 46 ms window's energy falls 10 dB this long before its end passes the sound's -10 dB point (measured on test tones) */
export const FOLLOW_END_OFFSET_MS = 23;

/**
 * Sounds whose band went on sounding because of other sounds: those ended by a later sound in their
 * band ('masked' from attacks.ts), and those that start while an earlier sound in their band still
 * rings (their band level includes it). Each is followed on its signature bins, weighted by its own
 * left/right shares: from 20 ms after its start, the sound ends where that energy (median of three
 * frames) falls 10 dB under its strongest frame in the first 60 ms, or back to twice what those
 * frequencies held just before it (a sound barely over what was there is not followed). A later sound within
 * FOLLOW_PLACE of its position takes the bins where it doubled the energy away from the follow; if
 * that leaves under 20% of the sound's energy, the later sound took over and the sound ends at its
 * start ('masked'). A later sound at the same place in the same band that raises the sound's own
 * frequencies by 1.5 dB or more while bringing little elsewhere (under a quarter of that energy)
 * struck the same pitch again: the earlier sound ends there ('masked') and the later one is
 * followed on the earlier one's frequencies. A later sound elsewhere in the
 * stereo field is told apart by the channels.
 */
function followThrough(list: (VibeSound & { sig: number[] })[], L: Float32Array, R: Float32Array, rate: number) {
  const win = Math.round(0.046 * rate), cache = new Map<number, [Float32Array, Float32Array]>();
  const hann = Float64Array.from({ length: win }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / win));
  const re = new Float64Array(FOLLOW_N), im = new Float64Array(FOLLOW_N);
  const spec = (x: Float32Array, s0: number) => {
    re.fill(0); im.fill(0);
    for (let i = 0; i < win; i++) re[i] = (x[s0 + i] ?? 0) * hann[i];
    fftInPlace(re, im);
    const p = new Float32Array(FOLLOW_N / 2);
    for (let k = 0; k < p.length; k++) p[k] = re[k] * re[k] + im[k] * im[k];
    return p;
  };
  const frame = (ms: number) => {
    const f = Math.round(ms / FOLLOW_HOP_MS);
    let v = cache.get(f);
    if (!v) { const s0 = Math.round((f * FOLLOW_HOP_MS * rate) / 1000); v = [spec(L, s0), spec(R, s0)]; cache.set(f, v); }
    return v;
  };
  const endMs = (L.length / rate) * 1000 - 46;
  const bandsMeet = (a: VibeSound, b: VibeSound) => a.bands.some((x) => b.bands.includes(x));
  // a sound that struck an already sounding pitch again takes over that sound's frequencies
  const inherited = new Map<VibeSound, Set<number>>();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const ringing = list.slice(0, i).some((o) => o.detected < s.detected && o.detected + o.sustainMs > s.detected + 5 && bandsMeet(o, s));
    const struck = list.some((o) => o.detected > s.detected + 5 && o.detected < s.detected + s.sustainMs - 5 && Math.abs(o.pan - s.pan) < SAME_PLACE && bandsMeet(o, s));
    if (s.endBy !== 'masked' && !ringing && !struck && !inherited.has(s)) continue;
    const bins = inherited.get(s) ?? new Set(s.sig.map((k) => k >> 1));
    if (!bins.size) continue;
    const energy = (ms: number, set: Set<number>) => { const [pl, pr] = frame(ms); let e = 0; for (const k of set) e += s.left * pl[k] + s.right * pr[k]; return e; };
    const refTimes = [0, 10, 20, 30, 40, 50, 60].map((d) => s.detected + d);
    const peakOf = (set: Set<number>) => Math.max(...refTimes.map((t) => energy(t, set)));
    const first = peakOf(bins);
    // what those frequencies held just before (the noise floor, or a sound already there): the
    // sound has ended when they are back near it, even if that is less than 10 dB down
    const before = inherited.has(s) ? 0 : energy(s.detected - 46, bins);
    if (first < 4 * before) continue;
    let peak = first, through = 0, maskedBy: number | undefined;
    const later = list.filter((o) => o !== s && o.detected > s.detected + 2 && o.detected < s.detected + FOLLOW_MAX_MS);
    let j = 0, end = NaN, prevE = NaN, prevT = NaN;
    const recent: number[] = [];
    for (let t = s.detected + 20; t < Math.min(endMs, s.detected + FOLLOW_MAX_MS); t += FOLLOW_HOP_MS) {
      for (; j < later.length && later[j].detected <= t + 46; j++) {
        const o = later[j];
        through++;
        if (Math.abs(o.pan - s.pan) >= FOLLOW_PLACE) continue;
        // struck again: at the same place, in the same band, the sound's own frequencies rise by
        // 1.5 dB or more while little comes in elsewhere (a quieter other pitch does not raise them)
        if (Math.abs(o.pan - s.pan) < SAME_PLACE && bandsMeet(o, s)) {
          const [pl, pr] = frame(o.detected), own = new Set(o.sig.map((k) => k >> 1));
          let elsewhere = 0;
          for (const k of own) if (!bins.has(k)) elsewhere += s.left * pl[k] + s.right * pr[k];
          const at = energy(o.detected, bins);
          if (at >= 1.4 * energy(o.detected - 46, bins) && elsewhere < 0.25 * at) { maskedBy = o.time; if (!inherited.has(o)) inherited.set(o, new Set(bins)); break; }
        }
        for (const k of o.sig) bins.delete(k >> 1);
        if (!bins.size || peakOf(bins) < 0.2 * first) { maskedBy = o.time; break; }
        peak = peakOf(bins);
      }
      if (maskedBy !== undefined) break;
      recent.push(energy(t, bins));
      if (recent.length > 3) recent.shift();
      const e = [...recent].sort((a, b) => a - b)[recent.length >> 1];
      const floor = Math.max(peak / 10, 2 * before);
      if (e < floor) {
        // interpolate the crossing in dB between this frame and the one before
        const db = (x: number) => 10 * Math.log10(Math.max(x, 1e-20)), thr = db(floor);
        const f = Number.isFinite(prevE) && db(prevE) > thr ? (db(prevE) - thr) / (db(prevE) - db(e)) : 1;
        end = (Number.isFinite(prevT) ? prevT + f * (t - prevT) : t) + 46 - FOLLOW_END_OFFSET_MS;
        break;
      }
      prevE = e; prevT = t;
    }
    if (maskedBy !== undefined) { s.sustainMs = +(Math.max(0, list.find((o) => o.time === maskedBy)!.detected - s.detected)).toFixed(1); s.endBy = 'masked'; s.maskedBy = maskedBy; }
    else if (Number.isFinite(end)) { s.sustainMs = +Math.max(0, end - s.detected).toFixed(1); s.endBy = through ? 'own-bins' : 'level'; }
    else { s.sustainMs = +Math.max(0, Math.min(endMs + 46, s.detected + FOLLOW_MAX_MS) - s.detected).toFixed(1); s.endBy = 'audio-end'; }
    if (through) s.through = through;
  }
}

/** every sound of the sources: per band attack and stereo peak, joined across bands */
export function vibeSounds(sources: VibeSource[], o: Pick<VibeOptions, 'keys' | 'holdFromMs' | 'range' | 'followEnds'>): VibeSound[] {
  const holdFrom = o.holdFromMs ?? 100, K = Math.max(1, o.keys);
  const out: VibeSound[] = [];
  for (const s of sources) {
    const stereo = !isMono(s.left, s.right);
    const atk = [...s.attacks].sort((a, b) => a.time - b.time);
    const pieces: (VibeSound & { energy: number; sig: number[] })[] = [];
    atk.forEach((a, i) => {
      if (o.range && (a.time < o.range.lo - 0.5 || a.time > o.range.hi + 0.5)) return;
      const next = atk.slice(i + 1).find((b) => b.band === a.band);
      const parts = stereoParts(a, stereo ? s.left! : s.pcm, stereo ? s.right! : s.pcm, s.rate, next ? next.time - a.time : WIN_MS);
      const level = 10 ** (a.levels[a.band] / 10);
      for (const p of parts) {
        // a band filter's echo: a zero-phase filter spreads a sound up to ~20 ms before it, so a
        // weak attack just before a stronger one in its band, whose own frequencies did not rise
        // 10 dB, is that echo (a real sound over another at its pitch rises less, but stands alone)
        if (p.rise < MIN_RISE && next && next.time - a.time < ECHO_MS && next.rise > a.rise) continue;
        pieces.push({
          source: s.name, detected: a.time, time: Math.round(a.time), sustainMs: a.sustainMs, endBy: a.endBy === 'next' ? 'masked' : a.endBy ?? 'level', bands: [a.band],
          left: stereo ? p.left : 0.5, right: stereo ? p.right : 0.5, pan: stereo ? p.pan : 0, centred: !stereo || Math.abs(p.pan) < CENTRE_PAN, lane: 0, energy: level * p.share, sig: p.bins,
        });
      }
    });
    // one sound across bands: within SAME_SOUND_MS at the same place; the strongest piece speaks for it
    pieces.sort((a, b) => a.detected - b.detected);
    const mine: (VibeSound & { sig: number[] })[] = [];
    const used = new Uint8Array(pieces.length);
    for (let i = 0; i < pieces.length; i++) {
      if (used[i]) continue;
      const group = [i];
      for (let j = i + 1; j < pieces.length && pieces[j].detected - pieces[i].detected <= SAME_SOUND_MS; j++) {
        if (!used[j] && Math.abs(pieces[j].pan - pieces[i].pan) < SAME_PLACE && !group.some((g) => pieces[g].bands[0] === pieces[j].bands[0])) group.push(j);
      }
      for (const g of group) used[g] = 1;
      const { energy: _e, sig: _s, ...main } = group.map((g) => pieces[g]).reduce((m, p) => (p.energy > m.energy ? p : m));
      mine.push({ ...main, bands: group.map((g) => pieces[g].bands[0]).sort(), sig: [...new Set(group.flatMap((g) => pieces[g].sig))] });
    }
    if (o.followEnds !== false) followThrough(mine, stereo ? s.left! : s.pcm, stereo ? s.right! : s.pcm, s.rate);
    for (const { sig: _s, ...x } of mine) out.push(x);
  }
  for (const s of out) {
    s.lane = laneForPan(s.pan, K);
    const end = Math.round(s.detected + s.sustainMs);
    if (s.sustainMs >= holdFrom && end > s.time) s.end = end;
  }
  // the fixed order: time, lane, position, first band, source
  return out.sort((a, b) => a.time - b.time || a.lane - b.lane || a.pan - b.pan || a.bands[0] - b.bands[0] || a.source.localeCompare(b.source));
}

export function generateVibe(sources: VibeSource[], o: VibeOptions): VibeResult {
  const K = Math.max(1, o.keys);
  const sounds = vibeSounds(sources, o);
  const last: (VibeSound | null)[] = Array(K).fill(null);
  const notes: Note[] = [], perLane = Array(K).fill(0), endBy: Record<string, number> = {};
  for (const s of sounds) {
    const prev = last[s.lane];
    if (prev && s.time <= (prev.end ?? prev.time)) { s.blockedBy = { time: prev.time, end: prev.end }; continue; }
    notes.push((s.end !== undefined ? { time: s.time, column: s.lane, endTime: s.end } : { time: s.time, column: s.lane }) as Note);
    last[s.lane] = s;
    perLane[s.lane]++;
    if (s.end !== undefined) endBy[s.endBy] = (endBy[s.endBy] ?? 0) + 1;
  }
  const map = createBeatmap({ keys: K, ...o.metadata, bpm: 120, offset: 0 });
  if (o.timing?.length) map.timingPoints = o.timing.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength, meter: l.meter ?? 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }));
  map.notes = sortNotes(notes);
  return {
    map,
    stars: notes.length ? +starRating(map).stars.toFixed(2) : 0,
    sounds,
    report: {
      sounds: sounds.length, notes: notes.length, holds: notes.filter((n) => n.endTime !== undefined).length, centred: sounds.filter((s) => s.centred).length,
      collisions: sounds.filter((s) => s.blockedBy).length, mono: sources.every((s) => isMono(s.left, s.right)), perLane, endBy,
    },
  };
}
