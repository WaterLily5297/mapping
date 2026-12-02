/**
 * Comprehensive 12-regime synthetic benchmark & 1-to-1 matched evaluator for Vibe Mapping v2.
 *
 * Strictly separates:
 * - Analysis error (ground truth vs. detected SoundEvents: precision, recall, F1, signed & abs
 *   onset error, end error, early-cut / over-extend, pan & lane error, over-merge, over-split).
 * - Export error (detected written SoundEvents vs. `.osu` round-trip verification).
 */
import { laneOf, runVibe2, type SoundEvent, type VibeInput, type VibeTrace } from '../../src/vibe';

export interface BenchTruth {
  id: string;
  t: number;
  len: number;
  pan: number;
  f: number | null;
  regime: string;
  expectRestruckAt?: number;
  expectBlocked?: boolean;
  expectEndReason?: string[];
  kind?: 'tone' | 'perc' | 'swell' | 'reverb' | 'diffuse';
}

export interface MatchedEval {
  regime: string;
  sampleRate: number;
  truthCount: number;
  detectedCount: number;
  matchedCount: number;
  missedCount: number;
  extraCount: number;
  precision: number;
  recall: number;
  f1: number;
  overMergeCount: number;
  overSplitCount: number;
  onsetSignedMs: { median: number; p90: number; maxAbs: number };
  onsetAbsMs: { median: number; p90: number; p95: number; max: number };
  endSignedMs: { median: number; p90: number; maxAbs: number; earlyCut: number; overExtend: number };
  panAbsErr: { median: number; p90: number; max: number };
  laneMismatchCount: number;
  exportRate: number;
  collisionCount: number;
  exportError: {
    ok: boolean;
    maxStartDiffMs: number;
    maxEndDiffMs: number;
    laneMismatches: number;
    shortenedHolds: number;
    errors: string[];
  };
  failures: string[];
}

const pct = (xs: number[], p: number): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(3);
};

/** Synthesize the standard 33-event Vibe test song at ANY sample rate (22.05 / 44.1 / 48 kHz). */
export function synthStandardAtRate(rate: number): { L: Float32Array; R: Float32Array; truth: BenchTruth[] } {
  const seconds = 16;
  const L = new Float32Array(seconds * rate);
  const R = new Float32Array(seconds * rate);
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < L.length; i++) {
    L[i] = 0.002 * (rnd() * 2 - 1);
    R[i] = 0.002 * (rnd() * 2 - 1);
  }
  const truth: BenchTruth[] = [];
  const addTone = (t: number, len: number, f: number, pan: number, regime: string, amp = 0.3, expectBlocked = false) => {
    const th = ((pan + 1) * Math.PI) / 4;
    const gl = Math.cos(th), gr = Math.sin(th);
    const s0 = Math.round((t * rate) / 1000);
    const n = Math.round((len * rate) / 1000);
    const a = 0.002 * rate, rel = 0.02 * rate;
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / a, (n - i) / rel);
      const v = amp * env * (Math.sin((2 * Math.PI * f * i) / rate) + 0.3 * Math.sin((4 * Math.PI * f * i) / rate));
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
    truth.push({ id: `${regime}#${truth.length}`, t, len, pan, f, regime, expectBlocked, kind: 'tone' });
  };

  // 1. L/C/R across bands
  let t = 413;
  for (const f of [300, 650, 2600, 7000]) {
    for (const pan of [-1, 0, 1]) {
      addTone(t, 70, f, pan, 'lcr-single');
      t += 347;
    }
  }
  // 2. Off-grid close run (55-93 ms)
  t = 5011;
  const gaps = [61, 87, 55, 93, 72, 58, 81];
  const pans = [-0.6, 0.4, -0.2, 0.8, -0.9, 0.1, 0.6, -0.4];
  const fs = [450, 2600, 650, 3100, 450, 1500, 2600, 650];
  for (let i = 0; i < 8; i++) {
    addTone(t, 45, fs[i], pans[i], 'offgrid-run');
    t += gaps[i] ?? 0;
  }
  // 3. Varied sustain holds
  t = 6203;
  for (const [len, pan, f] of [[150, -0.8, 450], [300, 0.2, 2600], [600, 0.8, 650], [1200, -0.3, 3100]] as const) {
    addTone(t, len, f, pan, 'varied-sustain');
    t += len + 211;
  }
  // 4. Simultaneous sounds
  addTone(10307, 70, 300, -1, 'simultaneous');
  addTone(10307, 70, 2600, 1, 'simultaneous');
  addTone(10811, 200, 450, -0.7, 'simultaneous');
  addTone(10811, 200, 650, 0.7, 'simultaneous');
  addTone(11423, 70, 300, -1, 'simultaneous');
  addTone(11423, 70, 2600, 0, 'simultaneous');
  addTone(11423, 70, 7000, 1, 'simultaneous');
  // 5. Same-lane LN collision
  addTone(12402, 1200, 300, -1, 'ln-collision');
  addTone(12917, 80, 3100, -1, 'ln-collision', 0.45, true);

  return { L, R, truth };
}

/**
 * Extended adversarial synthetic suite covering close hits (38 ms), soft attacks/swells,
 * percussive noise bursts during sustain, harmonics+reverb tail, same-band overlaps,
 * same-pitch different-pan overlaps, re-articulations, and low-confidence diffuse stereo.
 */
export function synthExtendedAtRate(rate: number): { L: Float32Array; R: Float32Array; truth: BenchTruth[] } {
  const seconds = 22;
  const L = new Float32Array(seconds * rate);
  const R = new Float32Array(seconds * rate);
  let seed = 19;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < L.length; i++) {
    L[i] = 0.0015 * (rnd() * 2 - 1);
    R[i] = 0.0015 * (rnd() * 2 - 1);
  }
  const truth: BenchTruth[] = [];

  const addTone = (
    t: number,
    len: number,
    f: number,
    pan: number,
    regime: string,
    opts: { amp?: number; attackMs?: number; relMs?: number; harms?: number[]; reverbMs?: number } = {},
  ) => {
    const amp = opts.amp ?? 0.3;
    const att = ((opts.attackMs ?? 2) * rate) / 1000;
    const rel = ((opts.relMs ?? 20) * rate) / 1000;
    const harms = opts.harms ?? [1, 0.35, 0.15];
    const th = ((pan + 1) * Math.PI) / 4;
    const gl = Math.cos(th), gr = Math.sin(th);
    const s0 = Math.round((t * rate) / 1000);
    const n = Math.round((len * rate) / 1000);
    const revN = Math.round(((opts.reverbMs ?? 0) * rate) / 1000);
    for (let i = 0; i < n + revN && s0 + i < L.length; i++) {
      let env = 0;
      if (i < n) {
        env = Math.min(1, att > 0 ? i / att : 1, rel > 0 ? (n - i) / rel : 1);
      } else if (revN > 0) {
        // Low-level exponential reverb tail starting at -12 dB
        env = 0.22 * Math.exp(-(i - n) / (revN * 0.45));
      }
      let sig = 0;
      for (let h = 0; h < harms.length; h++) {
        if ((h + 1) * f < rate * 0.45) sig += harms[h] * Math.sin((2 * Math.PI * (h + 1) * f * i) / rate);
      }
      const v = amp * env * sig;
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
    truth.push({ id: `${regime}#${truth.length}`, t, len, pan, f, regime, kind: opts.reverbMs ? 'reverb' : opts.attackMs && opts.attackMs > 20 ? 'swell' : 'tone' });
  };

  // A. Close hits (38 ms and 46 ms apart at different pitches/pans)
  addTone(500, 32, 520, -0.7, 'close-hits');
  addTone(538, 32, 1320, 0.6, 'close-hits');
  addTone(584, 35, 880, 0.0, 'close-hits');

  // B. Soft attack / swell (45 ms linear attack ramp)
  addTone(1600, 700, 440, -0.4, 'soft-attack', { attackMs: 45, amp: 0.32 });

  // C. Percussive broadband hit during a sustained tone
  addTone(3200, 1100, 360, -0.6, 'perc-during-sustain');
  {
    const tPerc = 3650;
    const s0 = Math.round((tPerc * rate) / 1000);
    const n = Math.round(0.045 * rate);
    const th = ((0.7 + 1) * Math.PI) / 4;
    const gl = Math.cos(th), gr = Math.sin(th);
    // Band-limited noise burst (1.8..6.5 kHz, sample-rate invariant)
    const lpA = 1 - Math.exp((-2 * Math.PI * 6500) / rate);
    const hpA = 1 - Math.exp((-2 * Math.PI * 1800) / rate);
    let lp1 = 0, lp2 = 0;
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / (0.001 * rate)) * Math.exp(-i / (0.015 * rate));
      const w = rnd() * 2 - 1;
      lp1 += lpA * (w - lp1);
      lp2 += hpA * (lp1 - lp2);
      const bp = lp1 - lp2;
      const v = 0.7 * env * bp;
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
    truth.push({ id: `perc-during-sustain#${truth.length}`, t: tPerc, len: 45, pan: 0.7, f: null, regime: 'perc-during-sustain', kind: 'perc' });
  }

  // D. Harmonics + reverb tail (rich 4-harmonic tone with -12 dB 500 ms room tail)
  addTone(5200, 500, 523.25, 0.4, 'harmonics-reverb', { harms: [1, 0.5, 0.25, 0.12], reverbMs: 500 });

  // E. Same-band overlap (same place, different pitch)
  addTone(7000, 1200, 450, -0.5, 'same-band-overlap');
  addTone(7350, 300, 680, -0.5, 'same-band-overlap');

  // F. Same-pitch different-pan overlap
  addTone(9200, 1000, 650, -0.8, 'same-pitch-diff-pan');
  addTone(9500, 350, 650, 0.8, 'same-pitch-diff-pan');

  // G. Re-articulation (same pitch struck again while decaying)
  {
    const t0 = 11500;
    const th = ((0.2 + 1) * Math.PI) / 4;
    const s0 = Math.round((t0 * rate) / 1000);
    const total = Math.round(0.95 * rate);
    for (let i = 0; i < total && s0 + i < L.length; i++) {
      const ms = (i / rate) * 1000;
      const since = ms < 450 ? ms : ms - 450;
      const env = Math.min(1, since / 2, (950 - ms) / 20) * Math.exp(-since / 1400) * 0.32;
      const v = env * (Math.sin((2 * Math.PI * 440 * i) / rate) + 0.3 * Math.sin((4 * Math.PI * 440 * i) / rate));
      L[s0 + i] += Math.cos(th) * v;
      R[s0 + i] += Math.sin(th) * v;
    }
    truth.push({ id: `restrike#${truth.length}`, t: t0, len: 450, pan: 0.2, f: 440, regime: 'restrike', expectRestruckAt: t0 + 450, kind: 'tone' });
    truth.push({ id: `restrike#${truth.length}`, t: t0 + 450, len: 500, pan: 0.2, f: 440, regime: 'restrike', kind: 'tone' });
  }

  // H. True-centered stereo vs. low-confidence diffuse stereo (L has 500 Hz, R has 1000 Hz at same instant -> diffuse)
  addTone(13500, 300, 500, 0.0, 'true-center');
  {
    // Diffuse/wide stereo chord at exact same start: 500 Hz hard-left, 500*2=1000 Hz hard-right
    const t0 = 15000, len = 300;
    const s0 = Math.round((t0 * rate) / 1000), n = Math.round((len * rate) / 1000);
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / (0.002 * rate), (n - i) / (0.02 * rate)) * 0.28;
      L[s0 + i] += env * Math.sin((2 * Math.PI * 500 * i) / rate);
      R[s0 + i] += env * Math.sin((2 * Math.PI * 1000 * i) / rate);
    }
    truth.push({ id: `split-pan-harmonic#${truth.length}`, t: t0, len, pan: -1.0, f: 500, regime: 'split-pan-harmonic', kind: 'tone' });
    truth.push({ id: `split-pan-harmonic#${truth.length}`, t: t0, len, pan: 1.0, f: 1000, regime: 'split-pan-harmonic', kind: 'tone' });
  }

  return { L, R, truth };
}

/**
 * 1-to-1 matched evaluation of Vibe Mapping v2 against ground-truth sounds.
 * Strictly separates analysis error from `.osu` export/round-trip error.
 */
export function evaluateMatchedVibe2(
  name: string,
  L: Float32Array,
  R: Float32Array | null,
  rate: number,
  truth: BenchTruth[],
  keys = 7,
  holdFromMs = 100,
  /** several inputs (e.g. mono stems with their placement) instead of L/R; truth positions apply */
  opts: { inputs?: VibeInput[] } = {},
): { eval: MatchedEval; trace: VibeTrace } {
  const { trace } = runVibe2(
    opts.inputs ?? [{ name, rate, left: L, right: R, info: { kind: 'synthetic', decode: `synth ${rate} Hz` } }],
    { keys, holdFromMs },
  );
  const stereo = !!R || !!opts.inputs;
  const events = trace.events;

  // Greedy optimal 1-to-1 matching by (onset diff, pan diff) within tolerant matching gate
  const pairs: { ti: number; ei: number; cost: number }[] = [];
  for (let ti = 0; ti < truth.length; ti++) {
    const tr = truth[ti];
    const maxOnset = tr.kind === 'swell' ? 35 : 14;
    const maxPan = stereo ? 0.35 : 2.1;
    for (let ei = 0; ei < events.length; ei++) {
      const ev = events[ei];
      const dt = Math.abs(ev.startMs - tr.t);
      const dp = Math.abs(ev.stereo.pan - (stereo ? tr.pan : 0));
      if (dt <= maxOnset && dp <= maxPan) {
        pairs.push({ ti, ei, cost: dt + dp * 25 });
      }
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);

  const matchedT = new Set<number>();
  const matchedE = new Set<number>();
  const matches: [BenchTruth, SoundEvent][] = [];
  for (const p of pairs) {
    if (matchedT.has(p.ti) || matchedE.has(p.ei)) continue;
    matchedT.add(p.ti);
    matchedE.add(p.ei);
    matches.push([truth[p.ti], events[p.ei]]);
  }

  const onsetSigned: number[] = [];
  const onsetAbs: number[] = [];
  const endSigned: number[] = [];
  const panErr: number[] = [];
  let earlyCut = 0;
  let overExtend = 0;
  let laneMismatchCount = 0;
  const failures: string[] = [];

  for (const [tr, ev] of matches) {
    const dt = ev.startMs - tr.t;
    onsetSigned.push(dt);
    onsetAbs.push(Math.abs(dt));
    const expectedPan = stereo ? tr.pan : 0;
    const dp = Math.abs(ev.stereo.pan - expectedPan);
    panErr.push(dp);
    const expectedLane = laneOf(expectedPan, keys, trace.settings.centreRule);
    if (ev.lane !== expectedLane) {
      laneMismatchCount++;
      failures.push(`lane mismatch ${tr.id}: got ${ev.lane}, want ${expectedLane} (pan ${ev.stereo.pan} vs ${expectedPan})`);
    }
    if (tr.len >= holdFromMs) {
      const targetEnd = tr.expectRestruckAt ?? tr.t + tr.len;
      const de = ev.endMs - targetEnd;
      endSigned.push(de);
      if (de < -35) earlyCut++;
      if (de > 35) overExtend++;
    }
  }

  // Over-merge: two truths within 15 ms where one was missed and a single detected event sits near both
  let overMergeCount = 0;
  for (let ti = 0; ti < truth.length; ti++) {
    if (matchedT.has(ti)) continue;
    const tr = truth[ti];
    failures.push(`missed ${tr.id} (${tr.regime}) @ ${tr.t}ms pan=${tr.pan}`);
    const nearMatched = matches.some(([mt]) => Math.abs(mt.t - tr.t) <= 15);
    if (nearMatched) overMergeCount++;
  }

  // Over-split: unmatched extra events within 25 ms of a matched truth
  let overSplitCount = 0;
  for (let ei = 0; ei < events.length; ei++) {
    if (matchedE.has(ei)) continue;
    const ev = events[ei];
    failures.push(`extra event ${ev.id} @ ${ev.startMs}ms pan=${ev.stereo.pan} f0=${ev.pitchHz}`);
    if (truth.some((tr) => Math.abs(ev.startMs - tr.t) <= 25)) overSplitCount++;
  }

  const precision = events.length ? matches.length / events.length : 1;
  const recall = truth.length ? matches.length / truth.length : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    trace,
    eval: {
      regime: name,
      sampleRate: rate,
      truthCount: truth.length,
      detectedCount: events.length,
      matchedCount: matches.length,
      missedCount: truth.length - matches.length,
      extraCount: events.length - matches.length,
      precision: +precision.toFixed(4),
      recall: +recall.toFixed(4),
      f1: +f1.toFixed(4),
      overMergeCount,
      overSplitCount,
      onsetSignedMs: {
        median: pct(onsetSigned, 0.5),
        p90: pct(onsetSigned, 0.9),
        maxAbs: onsetAbs.length ? +Math.max(...onsetAbs).toFixed(3) : 0,
      },
      onsetAbsMs: {
        median: pct(onsetAbs, 0.5),
        p90: pct(onsetAbs, 0.9),
        p95: pct(onsetAbs, 0.95),
        max: onsetAbs.length ? +Math.max(...onsetAbs).toFixed(3) : 0,
      },
      endSignedMs: {
        median: pct(endSigned, 0.5),
        p90: pct(endSigned, 0.9),
        maxAbs: endSigned.length ? +Math.max(...endSigned.map(Math.abs)).toFixed(1) : 0,
        earlyCut,
        overExtend,
      },
      panAbsErr: {
        median: pct(panErr, 0.5),
        p90: pct(panErr, 0.9),
        max: panErr.length ? +Math.max(...panErr).toFixed(4) : 0,
      },
      laneMismatchCount,
      exportRate: +(trace.summary.written / Math.max(1, trace.summary.events)).toFixed(4),
      collisionCount: trace.summary.blocked,
      exportError: {
        ok: trace.exportVerification.ok,
        maxStartDiffMs: trace.exportVerification.maxStartDiffMs,
        maxEndDiffMs: trace.exportVerification.maxEndDiffMs,
        laneMismatches: trace.exportVerification.laneMismatches,
        shortenedHolds: trace.exportVerification.shortenedHolds,
        errors: trace.exportVerification.errors,
      },
      failures,
    },
  };
}
