/**
 * Multi-Directional Audio Intelligence Analyzer (pure TypeScript, browser + Node).
 *
 * Extracts 6 orthogonal musical feature tracks from any audio recording in a single fast pass,
 * ready for rich frontend visualization in Studio and Editor without coupling to `src/vibe/*`
 * or standalone Feel-Scoring:
 *   1. 4-band frequency energy (Sub/Bass <160 Hz, Low-Mid 160-600 Hz, Vocal/Presence 600-2500 Hz, High/Air >2500 Hz)
 *   2. Percussive (transient attacks) vs. Harmonic (sustained tonal/LN beds) separation
 *   3. Stereo spatial panning (L <-> C <-> R) & Mid/Side stereo width
 *   4. Spectral brightness (centroid) & timbral novelty curve (drops / entrances)
 *   5. Dynamic energy arc & labeled musical sections (Calm / Groove / Build / Climax)
 *   6. Rhythmic subdivision energy profile (1/2, 1/4, 1/3 triplets, 1/6-1/8 bursts) & syncopation
 */
import { fftInPlace, WIN } from './analysis';

export type SectionMood = 'Calm' | 'Groove' | 'Build' | 'Climax';

export interface AudioSection {
  t0: number;
  t1: number;
  mood: SectionMood;
  energy: number;
  percussive: number;
}

export interface SubdivisionProfile {
  halfBeat: number;
  quarterBeat: number;
  triplet: number;
  fastBurst: number;
  syncopation: number;
  dominant: '1/2' | '1/4' | '1/3 triplet' | '1/6–1/8 bursts';
}

export interface AudioProfile {
  durationMs: number;
  /** Number of downsampled timeline columns (typically 120..240) for direct canvas rendering. */
  bins: number;
  hasStereo: boolean;
  /** Downsampled 0..1 normalized timelines (length = `bins`). */
  tracks: {
    subBass: number[];
    lowMid: number[];
    vocalMid: number[];
    highAir: number[];
    percussive: number[];
    harmonic: number[];
    /** Signed stereo pan per bin in [-1 (left), +1 (right)]. */
    pan: number[];
    /** Stereo width (Side / (Mid + Side)) per bin in [0, 1]. */
    width: number[];
    brightness: number[];
    novelty: number[];
    energy: number[];
  };
  /** Global KPI summary for chips & readouts. */
  summary: {
    bandShare: { subBass: number; lowMid: number; vocalMid: number; highAir: number };
    percussiveShare: number;
    harmonicShare: number;
    stereoWidth: number;
    panBias: number;
    brightness: number;
    dynamicRangeDb: number;
    subdivision: SubdivisionProfile;
  };
  sections: AudioSection[];
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function downsample(arr: Float32Array, bins: number, mode: 'mean' | 'max' = 'mean'): number[] {
  const out = new Array<number>(bins).fill(0);
  if (!arr.length || bins <= 0) return out;
  const step = arr.length / bins;
  for (let b = 0; b < bins; b++) {
    const i0 = Math.floor(b * step);
    const i1 = Math.max(i0 + 1, Math.min(arr.length, Math.floor((b + 1) * step)));
    let acc = 0;
    for (let i = i0; i < i1; i++) {
      acc = mode === 'max' ? Math.max(acc, arr[i]) : acc + arr[i];
    }
    out[b] = +(mode === 'max' ? acc : acc / (i1 - i0)).toFixed(4);
  }
  return out;
}

function normArray(arr: Float32Array): void {
  let peak = 0;
  for (let i = 0; i < arr.length; i++) if (arr[i] > peak) peak = arr[i];
  if (peak > 1e-9) for (let i = 0; i < arr.length; i++) arr[i] /= peak;
}

/**
 * Compute a complete 6-direction audio intelligence profile from mono (and optional stereo) PCM.
 */
export function analyzeAudioProfile(
  mono: Float32Array,
  rate: number,
  opts: { left?: Float32Array; right?: Float32Array; bpm?: number; offset?: number; bins?: number } = {},
): AudioProfile {
  const durationMs = Math.max(1, Math.round((mono.length / Math.max(1, rate)) * 1000));
  const bins = clamp(opts.bins ?? Math.min(220, Math.max(80, Math.round(durationMs / 600))), 32, 300);
  const N = WIN; // 1024
  // ~20 ms hop keeps a 3-minute song under ~9,000 frames (< 60 ms runtime)
  const hop = Math.max(256, Math.round(rate * 0.02));
  const frames = Math.max(1, Math.floor((mono.length - N) / hop) + 1);
  const half = N / 2;
  const hzPerBin = rate / N;

  const bSubEnd = Math.max(2, Math.min(half - 1, Math.round(160 / hzPerBin)));
  const bLowEnd = Math.max(bSubEnd + 1, Math.min(half - 1, Math.round(600 / hzPerBin)));
  const bMidEnd = Math.max(bLowEnd + 1, Math.min(half - 1, Math.round(2500 / hzPerBin)));

  const hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const prevMag = new Float32Array(half);
  const curMag = new Float32Array(half);

  const subArr = new Float32Array(frames);
  const lowArr = new Float32Array(frames);
  const midArr = new Float32Array(frames);
  const airArr = new Float32Array(frames);
  const rmsArr = new Float32Array(frames);
  const fluxArr = new Float32Array(frames);
  const brightArr = new Float32Array(frames);
  const panArr = new Float32Array(frames);
  const widthArr = new Float32Array(frames);

  const hasStereo = !!(opts.left && opts.right && opts.left.length >= mono.length && opts.right.length >= mono.length);
  const L = opts.left;
  const R = opts.right;

  let subTotal = 0, lowTotal = 0, midTotal = 0, airTotal = 0;
  let stereoWidthSum = 0, panSum = 0, brightSum = 0, activeFrames = 0;

  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    let sumSq = 0;
    for (let i = 0; i < N; i++) {
      const s = start + i < mono.length ? mono[start + i] : 0;
      sumSq += s * s;
      re[i] = s * hann[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / N);
    rmsArr[f] = rms;

    fftInPlace(re, im);

    let subE = 0, lowE = 0, midE = 0, airE = 0;
    let flux = 0, magSum = 0, weightedBin = 0;
    for (let k = 1; k < half; k++) {
      const m = Math.hypot(re[k], im[k]);
      curMag[k] = m;
      const diff = m - prevMag[k];
      if (diff > 0) flux += diff;
      prevMag[k] = m;
      magSum += m;
      weightedBin += m * k;
      if (k < bSubEnd) subE += m;
      else if (k < bLowEnd) lowE += m;
      else if (k < bMidEnd) midE += m;
      else airE += m;
    }
    subArr[f] = subE;
    lowArr[f] = lowE;
    midArr[f] = midE;
    airArr[f] = airE;
    fluxArr[f] = flux;
    const cent = magSum > 1e-6 ? clamp(Math.log2(1 + (weightedBin / magSum) * hzPerBin / 120) / 6.5, 0, 1) : 0;
    brightArr[f] = cent;

    subTotal += subE;
    lowTotal += lowE;
    midTotal += midE;
    airTotal += airE;

    if (rms > 0.005) {
      brightSum += cent;
      activeFrames++;
    }

    if (hasStereo && L && R) {
      let eL = 0, eR = 0, eMid = 0, eSide = 0;
      for (let i = 0; i < N; i += 2) {
        const idx = start + i;
        if (idx >= L.length) break;
        const lv = L[idx], rv = R[idx];
        eL += lv * lv;
        eR += rv * rv;
        const m = 0.5 * (lv + rv);
        const s = 0.5 * (lv - rv);
        eMid += m * m;
        eSide += s * s;
      }
      const denomLR = eL + eR + 1e-12;
      const pan = clamp((eR - eL) / denomLR, -1, 1);
      const width = clamp(Math.sqrt(eSide) / (Math.sqrt(eMid) + Math.sqrt(eSide) + 1e-9), 0, 1);
      panArr[f] = pan;
      widthArr[f] = width;
      if (rms > 0.005) {
        stereoWidthSum += width;
        panSum += pan;
      }
    }
  }

  // Fast temporal harmonic vs. percussive envelope separation:
  // Sustained envelope = local minimum/smoothed floor over +-8 frames (~320 ms);
  // Percussive envelope = positive transient flux + sharp RMS excess above sustained floor.
  const harmArr = new Float32Array(frames);
  const percArr = new Float32Array(frames);
  const rad = 8;
  let percTotal = 0, harmTotal = 0;
  for (let f = 0; f < frames; f++) {
    const lo = Math.max(0, f - rad);
    const hi = Math.min(frames - 1, f + rad);
    let minRms = rmsArr[f];
    let avgRms = 0;
    for (let j = lo; j <= hi; j++) {
      if (rmsArr[j] < minRms) minRms = rmsArr[j];
      avgRms += rmsArr[j];
    }
    avgRms /= hi - lo + 1;
    // Harmonic sustain tracks the steady floor; percussive tracks transient spikes above the floor
    const harm = 0.65 * minRms + 0.35 * avgRms;
    const transient = Math.max(0, rmsArr[f] - minRms) + fluxArr[f] * 0.004;
    harmArr[f] = harm;
    percArr[f] = transient;
    harmTotal += harm;
    percTotal += transient;
  }

  // Novelty curve (checkerboard energy + spectral contrast over +-1.2 s)
  const novArr = new Float32Array(frames);
  const novWin = Math.max(6, Math.round(1.2 / (hop / rate)));
  for (let f = 0; f < frames; f++) {
    const a0 = Math.max(0, f - novWin);
    const b1 = Math.min(frames - 1, f + novWin);
    let preE = 0, postE = 0, preB = 0, postB = 0;
    const preN = Math.max(1, f - a0);
    const postN = Math.max(1, b1 - f);
    for (let j = a0; j < f; j++) { preE += rmsArr[j]; preB += brightArr[j]; }
    for (let j = f; j < b1; j++) { postE += rmsArr[j]; postB += brightArr[j]; }
    novArr[f] = Math.abs(postE / postN - preE / preN) * 2.2 + Math.abs(postB / postN - preB / preN) * 0.8;
  }

  // Dynamic range (dB between 90th and 15th percentile active RMS)
  const sortedRms = Array.from(rmsArr).filter((v) => v > 1e-4).sort((a, b) => a - b);
  const r15 = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.15)] : 0.01;
  const r90 = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.9)] : 0.1;
  const dynamicRangeDb = +clamp(20 * Math.log10(Math.max(1.01, r90 / Math.max(1e-5, r15))), 0, 36).toFixed(1);

  // Rhythmic subdivision & syncopation profile (when BPM is known)
  const frameMs = (hop / rate) * 1000;
  const winLatencyMs = (WIN * 0.65 / rate) * 1000;
  const subdivision = computeSubdivisionProfile(fluxArr, frameMs, winLatencyMs, opts.bpm ?? 0, opts.offset ?? 0);

  // Normalize timelines to [0, 1] for crisp visualization
  const rmsCopy = new Float32Array(rmsArr);
  normArray(subArr);
  normArray(lowArr);
  normArray(midArr);
  normArray(airArr);
  normArray(percArr);
  normArray(harmArr);
  normArray(novArr);
  normArray(rmsCopy);

  // Auto-segment into 4..10 readable musical sections (Calm / Groove / Build / Climax)
  const sections = segmentSections(rmsCopy, percArr, novArr, frameMs, durationMs);

  const bandSum = subTotal + lowTotal + midTotal + airTotal + 1e-9;
  const phSum = percTotal + harmTotal + 1e-9;

  return {
    durationMs,
    bins,
    hasStereo,
    tracks: {
      subBass: downsample(subArr, bins, 'mean'),
      lowMid: downsample(lowArr, bins, 'mean'),
      vocalMid: downsample(midArr, bins, 'mean'),
      highAir: downsample(airArr, bins, 'mean'),
      percussive: downsample(percArr, bins, 'max'),
      harmonic: downsample(harmArr, bins, 'mean'),
      pan: downsample(panArr, bins, 'mean'),
      width: downsample(widthArr, bins, 'mean'),
      brightness: downsample(brightArr, bins, 'mean'),
      novelty: downsample(novArr, bins, 'max'),
      energy: downsample(rmsCopy, bins, 'mean'),
    },
    summary: {
      bandShare: {
        subBass: +(subTotal / bandSum).toFixed(3),
        lowMid: +(lowTotal / bandSum).toFixed(3),
        vocalMid: +(midTotal / bandSum).toFixed(3),
        highAir: +(airTotal / bandSum).toFixed(3),
      },
      percussiveShare: +(percTotal / phSum).toFixed(3),
      harmonicShare: +(harmTotal / phSum).toFixed(3),
      stereoWidth: activeFrames ? +(stereoWidthSum / activeFrames).toFixed(3) : 0,
      panBias: activeFrames ? +(panSum / activeFrames).toFixed(3) : 0,
      brightness: activeFrames ? +(brightSum / activeFrames).toFixed(3) : 0,
      dynamicRangeDb,
      subdivision,
    },
    sections,
  };
}

function computeSubdivisionProfile(flux: Float32Array, frameMs: number, winLatencyMs: number, bpm: number, offsetMs: number): SubdivisionProfile {
  if (!(bpm >= 50 && bpm <= 300) || flux.length < 20) {
    return { halfBeat: 0.35, quarterBeat: 0.45, triplet: 0.1, fastBurst: 0.1, syncopation: 0.25, dominant: '1/4' };
  }
  const beatMs = 60000 / bpm;
  let eHalf = 0, eQuarter = 0, eTriplet = 0, eFast = 0;
  let onBeat = 0, offBeat = 0;
  for (let i = 1; i < flux.length - 1; i++) {
    const v = flux[i];
    if (v <= flux[i - 1] || v < flux[i + 1]) continue;
    const t = i * frameMs + winLatencyMs;
    const ph = (((t - offsetMs) % beatMs) + beatMs) % beatMs;
    const frac = ph / beatMs;
    const d1 = Math.min(frac, 1 - frac);
    const d2 = Math.abs(frac - 0.5);
    const d4 = Math.min(Math.abs(frac - 0.25), Math.abs(frac - 0.75));
    const d3 = Math.min(Math.abs(frac - 1 / 3), Math.abs(frac - 2 / 3));
    const tol = Math.max(0.065, (frameMs * 1.35) / beatMs);
    // Assign to the closest matching musical grid line so 1/3 triplets aren't swallowed by nearby grids
    const bestGrid = Math.min(d1, d2, d4, d3);
    if (bestGrid <= tol) {
      if (d1 === bestGrid) { eHalf += v; onBeat += v; }
      else if (d2 === bestGrid) { eHalf += v; offBeat += v * 0.6; }
      else if (d4 === bestGrid) { eQuarter += v; offBeat += v; }
      else { eTriplet += v; offBeat += v; }
    } else {
      eFast += v;
      offBeat += v;
    }
  }
  const tot = eHalf + eQuarter + eTriplet + eFast + 1e-9;
  const halfBeat = +(eHalf / tot).toFixed(3);
  const quarterBeat = +(eQuarter / tot).toFixed(3);
  const triplet = +(eTriplet / tot).toFixed(3);
  const fastBurst = +(eFast / tot).toFixed(3);
  const syncopation = +clamp(offBeat / (onBeat + offBeat + 1e-9), 0, 1).toFixed(3);
  let dominant: SubdivisionProfile['dominant'] = '1/4';
  if (triplet >= 0.28 && triplet >= quarterBeat * 0.85) dominant = '1/3 triplet';
  else if (fastBurst >= 0.30) dominant = '1/6–1/8 bursts';
  else if (halfBeat >= quarterBeat * 1.45) dominant = '1/2';
  return { halfBeat, quarterBeat, triplet, fastBurst, syncopation, dominant };
}

function segmentSections(
  energy: Float32Array,
  perc: Float32Array,
  novelty: Float32Array,
  frameMs: number,
  durationMs: number,
): AudioSection[] {
  const n = energy.length;
  if (n < 4) return [{ t0: 0, t1: durationMs, mood: 'Groove', energy: 0.5, percussive: 0.5 }];
  const minSegFrames = Math.max(10, Math.round(Math.min(8000, durationMs / 6) / frameMs));
  const cuts: number[] = [0];
  let lastCut = 0;
  for (let i = minSegFrames; i < n - minSegFrames; i++) {
    if (i - lastCut < minSegFrames) continue;
    if (novelty[i] >= 0.42 && novelty[i] >= novelty[i - 1] && novelty[i] >= novelty[i + 1]) {
      cuts.push(i);
      lastCut = i;
      if (cuts.length >= 10) break;
    }
  }
  cuts.push(n);

  const raw = [];
  for (let s = 0; s < cuts.length - 1; s++) {
    const a = cuts[s], b = cuts[s + 1];
    let eSum = 0, pSum = 0;
    for (let i = a; i < b; i++) { eSum += energy[i]; pSum += perc[i]; }
    const len = Math.max(1, b - a);
    const eMid = a + Math.floor(len / 2);
    let eFirst = 0, eSecond = 0;
    for (let i = a; i < eMid; i++) eFirst += energy[i];
    for (let i = eMid; i < b; i++) eSecond += energy[i];
    const slope = eSecond / Math.max(1, b - eMid) - eFirst / Math.max(1, eMid - a);
    raw.push({
      t0: Math.round(a * frameMs),
      t1: s === cuts.length - 2 ? durationMs : Math.round(b * frameMs),
      energy: +(eSum / len).toFixed(3),
      percussive: +(pSum / len).toFixed(3),
      slope,
    });
  }
  const meanE = raw.reduce((s, r) => s + r.energy, 0) / raw.length;
  return raw.map((r) => {
    let mood: SectionMood = 'Groove';
    if (r.energy >= Math.max(0.62, meanE * 1.18)) mood = 'Climax';
    else if (r.energy <= Math.min(0.36, meanE * 0.72)) mood = 'Calm';
    else if (r.slope >= 0.10) mood = 'Build';
    return { t0: r.t0, t1: r.t1, mood, energy: r.energy, percussive: r.percussive };
  });
}
