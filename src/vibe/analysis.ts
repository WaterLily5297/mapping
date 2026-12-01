/**
 * Stage 3: Extended musical analysis over extracted SoundEvents.
 *
 * Strictly descriptive (read-only): annotates instrument/role estimates with explicit confidence,
 * computes dynamics without flattening quiet-vs-loud contrast, summarizes drums/rhythm, melody,
 * bass, harmony, and segment-level mood/energy with explicit uncertainty.
 *
 * NEVER alters note timestamps, LN durations, stereo panning, or assigned lanes in strict mode.
 * Zero external pretrained weights.
 */
import type {
  InstrumentEstimate,
  MusicalAnalysis,
  MusicalSegment,
  SegmentMood,
  SoundEvent,
} from './types';

const SEGMENT_MS = 4000;

function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

/** Acoustic heuristic classification of instrument label & musical role with explicit confidence. */
export function classifyEventInstrument(ev: SoundEvent): InstrumentEstimate {
  const durMs = Math.max(0, ev.endMs - ev.startMs);
  const { brightnessHz, noisiness, harmonicity, attackMs } = ev.timbre;
  const f0 = ev.pitchHz;

  // Unpitched / percussive sounds
  if (f0 === null || noisiness >= 0.65 || harmonicity < 0.25) {
    if (brightnessHz < 220 && durMs < 260) {
      return { label: 'kick', role: 'drums', confidence: +Math.min(0.9, 0.55 + 0.35 * (1 - brightnessHz / 220)).toFixed(2) };
    }
    if (brightnessHz > 4200 && durMs < 250) {
      return { label: 'hat', role: 'drums', confidence: +Math.min(0.9, 0.55 + 0.35 * Math.min(1, (brightnessHz - 4200) / 4000)).toFixed(2) };
    }
    if (brightnessHz >= 220 && brightnessHz <= 4200 && durMs < 260 && attackMs <= 15) {
      return { label: 'snare', role: 'drums', confidence: +Math.min(0.8, 0.45 + 0.35 * noisiness).toFixed(2) };
    }
    if (durMs < 250) {
      return { label: 'percussion', role: 'drums', confidence: +Math.min(0.75, 0.4 + 0.3 * noisiness).toFixed(2) };
    }
    return { label: 'texture', role: 'texture', confidence: +Math.min(0.7, 0.35 + 0.3 * noisiness).toFixed(2) };
  }

  // Low-register pitched -> bass
  if (f0 < 155 || (f0 < 210 && brightnessHz < 700)) {
    const conf = Math.min(0.9, 0.55 + 0.35 * ev.pitchClarity);
    return { label: 'bass', role: 'bass', confidence: +conf.toFixed(2) };
  }

  // Slow-attack long-sustain pitched -> pad / harmony
  if (attackMs >= 25 && durMs >= 350) {
    const conf = Math.min(0.85, 0.45 + 0.35 * ev.pitchClarity);
    return { label: 'pad', role: 'harmony', confidence: +conf.toFixed(2) };
  }

  // Sustained harmonic accompaniment vs melodic lead
  if (durMs >= 500 && f0 < 440) {
    const conf = Math.min(0.8, 0.4 + 0.35 * ev.pitchClarity);
    return { label: 'harmony', role: 'harmony', confidence: +conf.toFixed(2) };
  }

  // Clear pitched mid/high register -> melody
  const conf = Math.min(0.85, 0.45 + 0.4 * ev.pitchClarity);
  return { label: 'melody', role: 'melody', confidence: +conf.toFixed(2) };
}

/** Rough IOI histogram pulse estimate (descriptive only, never used for grid snapping). */
function estimateDescriptivePulse(events: SoundEvent[]): number | null {
  if (events.length < 12) return null;
  const times = events.map((e) => e.startMs).sort((a, b) => a - b);
  const iois: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const dt = times[i] - times[i - 1];
    if (dt >= 80 && dt <= 1200) iois.push(dt);
  }
  if (iois.length < 8) return null;
  // Fold IOIs into [300, 600] ms (100..200 BPM) and pick histogram mode
  const bins = new Float64Array(61); // 5 ms resolution from 300..600 ms
  for (let dt of iois) {
    let guard = 0;
    while (dt < 300 && guard++ < 8) dt *= 2;
    while (dt > 600 && guard++ < 8) dt /= 2;
    if (dt >= 300 && dt <= 600) {
      const idx = Math.round((dt - 300) / 5);
      if (idx >= 0 && idx < bins.length) bins[idx] += 1;
    }
  }
  let best = 0;
  for (let i = 1; i < bins.length; i++) if (bins[i] > bins[best]) best = i;
  if (bins[best] < 3) return null;
  const beatMs = 300 + best * 5;
  return +(60000 / beatMs).toFixed(1);
}

/**
 * Annotates `events` with descriptive `instrument` estimates and returns song-wide
 * `MusicalAnalysis` (dynamics, segments, mood/energy with uncertainty, role distribution).
 */
export function analyzeEvents(events: SoundEvent[], durationMs: number): MusicalAnalysis {
  const instrumentShare: Record<string, number> = {};
  const roleShare: Record<string, number> = {};

  for (const ev of events) {
    ev.instrument = classifyEventInstrument(ev);
    instrumentShare[ev.instrument.label] = (instrumentShare[ev.instrument.label] ?? 0) + 1;
    roleShare[ev.instrument.role] = (roleShare[ev.instrument.role] ?? 0) + 1;
  }

  const totalEv = Math.max(1, events.length);
  for (const k of Object.keys(instrumentShare)) instrumentShare[k] = +(instrumentShare[k] / totalEv).toFixed(3);
  for (const k of Object.keys(roleShare)) roleShare[k] = +(roleShare[k] / totalEv).toFixed(3);

  const levels = events.map((e) => e.timbre.levelDb).filter(Number.isFinite).sort((a, b) => a - b);
  const dynamicFloorDb = levels.length ? +levels[Math.floor(levels.length * 0.1)].toFixed(1) : -60;
  const dynamicPeakDb = levels.length ? +levels[levels.length - 1].toFixed(1) : 0;
  const dynamicContrastDb = +Math.max(0, dynamicPeakDb - dynamicFloorDb).toFixed(1);

  const segments: MusicalSegment[] = [];
  const totalDur = Math.max(durationMs, events.length ? events[events.length - 1].endMs : 0);
  const nSeg = Math.max(1, Math.ceil(totalDur / SEGMENT_MS));

  // Global reference rate for contrast-preserving segment energy
  const segRates: number[] = [];
  for (let i = 0; i < nSeg; i++) {
    const t0 = i * SEGMENT_MS;
    const t1 = Math.min(totalDur, (i + 1) * SEGMENT_MS);
    const durS = Math.max(0.25, (t1 - t0) / 1000);
    const cnt = events.filter((e) => e.startMs >= t0 && e.startMs < t1).length;
    segRates.push(cnt / durS);
  }
  const peakRate = Math.max(1, ...segRates);

  let prevEnergy = 0;
  for (let i = 0; i < nSeg; i++) {
    const t0 = i * SEGMENT_MS;
    const t1 = Math.min(totalDur, (i + 1) * SEGMENT_MS);
    const durS = Math.max(0.25, (t1 - t0) / 1000);
    const segEv = events.filter((e) => e.startMs >= t0 && e.startMs < t1);
    const eventRateHz = +(segEv.length / durS).toFixed(2);
    const drumEv = segEv.filter((e) => e.instrument.role === 'drums');
    const drumRateHz = +(drumEv.length / durS).toFixed(2);
    const bassPresent = segEv.some((e) => e.instrument.role === 'bass');
    const melEv = segEv.filter((e) => e.instrument.role === 'melody' && e.pitchHz !== null);
    const melodyMidiMean = melEv.length
      ? +(melEv.reduce((s, e) => s + hzToMidi(e.pitchHz!), 0) / melEv.length).toFixed(1)
      : null;

    const pitchedMidis = segEv.filter((e) => e.pitchHz !== null).map((e) => hzToMidi(e.pitchHz!));
    let harmonySpread = 0;
    if (pitchedMidis.length >= 2) {
      const lo = Math.min(...pitchedMidis);
      const hi = Math.max(...pitchedMidis);
      harmonySpread = +Math.min(1, (hi - lo) / 36).toFixed(2);
    }

    const segLevels = segEv.map((e) => e.timbre.levelDb);
    const meanLevelDb = segLevels.length
      ? +(segLevels.reduce((s, v) => s + v, 0) / segLevels.length).toFixed(1)
      : dynamicFloorDb;
    const peakLevelDb = segLevels.length ? +Math.max(...segLevels).toFixed(1) : dynamicFloorDb;
    const dynamicRangeDb = segLevels.length
      ? +(Math.max(...segLevels) - Math.min(...segLevels)).toFixed(1)
      : 0;

    // Contrast-preserving energy: combines absolute dB contrast against song peak AND relative event rate
    const levelNorm =
      dynamicContrastDb > 1
        ? Math.max(0, Math.min(1, (meanLevelDb - dynamicFloorDb) / Math.max(6, dynamicContrastDb)))
        : segEv.length > 0
          ? 0.5
          : 0;
    const rateNorm = Math.min(1, eventRateHz / peakRate);
    const energy = +(segEv.length === 0 ? 0 : 0.6 * levelNorm + 0.4 * rateNorm).toFixed(2);

    // Mood classification (descriptive only)
    const sustainShare = segEv.length
      ? segEv.filter((e) => e.endMs - e.startMs >= 250).length / segEv.length
      : 0;
    let mood: SegmentMood;
    if (segEv.length === 0 || eventRateHz < 0.5) mood = 'sparse';
    else if (energy >= 0.75 && (drumRateHz >= 1.5 || eventRateHz >= peakRate * 0.7)) mood = 'intense';
    else if (energy >= 0.5 && drumRateHz >= 1.0) mood = 'driving';
    else if (energy - prevEnergy >= 0.18 && energy >= 0.3) mood = 'building';
    else if (sustainShare >= 0.45 && drumRateHz < 0.8) mood = 'ambient';
    else mood = 'calm';

    // Explicit uncertainty: rises when few events, low instrument confidence, or high dynamic variance
    const avgInstConf = segEv.length
      ? segEv.reduce((s, e) => s + e.instrument.confidence, 0) / segEv.length
      : 0;
    const countFactor = segEv.length < 4 ? 0.45 : segEv.length < 10 ? 0.2 : 0.05;
    const confFactor = (1 - avgInstConf) * 0.45;
    const boundaryFactor = Math.abs(energy - 0.5) < 0.12 ? 0.12 : 0.03;
    const uncertainty = +Math.max(0.05, Math.min(0.98, countFactor + confFactor + boundaryFactor)).toFixed(2);

    segments.push({
      t0Ms: Math.round(t0),
      t1Ms: Math.round(t1),
      meanLevelDb,
      peakLevelDb,
      dynamicRangeDb,
      eventRateHz,
      drumRateHz,
      melodyMidiMean,
      bassPresent,
      harmonySpread,
      mood,
      energy,
      uncertainty,
    });
    prevEnergy = energy;
  }

  return {
    dynamicFloorDb,
    dynamicPeakDb,
    dynamicContrastDb,
    segments,
    instrumentShare,
    roleShare,
    estimatedPulseBpm: estimateDescriptivePulse(events),
  };
}
