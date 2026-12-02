/**
 * Parallel frame pipeline for the Vibe Mapping v2 engine (shared-memory core, no platform APIs).
 *
 * The engine walks the song frame by frame and most of its work is sequential (live sounds,
 * grouping, re-strikes). Several parts are pure functions of the samples and can run on other
 * threads:
 *
 *   stage A (several workers, any order): one packed stereo FFT, prefix sums and lobe energies of
 *            a frame.
 *   stage B (one worker, frame order):    the noise floors, the running masking floor and the
 *            new-energy peak detection (detect.ts). The only live-state test (a swell may not
 *            start in a bin a live sound owns) is applied by the engine afterwards, which gives
 *            the same peaks.
 *   help tasks (any idle worker + the engine): the points of a fine envelope (envelope.ts) and
 *            the spectra of frames the post-passes revisit. Workers pick them up whenever they
 *            would otherwise wait, so the engine's own sequential work is shared out.
 *
 * Frames and peaks live in a ring of shared slots. Slot reuse waits until both the engine and
 * stage B are past the frame (they look back two analysis windows). Every number is computed by
 * the same code in the same order as on the sequential path, so results are bit-identical.
 *
 * The engine side blocks with Atomics.wait, so this runs where blocking waits are allowed (Node,
 * or a dedicated worker in a cross-origin isolated page). Spawning the workers is platform code
 * (pipeline-node.ts).
 */
import { analyzer, WIN_MS } from './spectra';
import { computeFrame, slotBytes, slotViews, updateFloors, type FrameSlot } from './frames';
import { detectNewEnergyPeaks, type Peak } from './detect';
import { envelopeCount, envelopePoint, envelopeSetup, fineEnvelope, type FineEnvelope, type FineEnvelopeFn } from './envelope';

/** Frames per stage-A work item. */
export const CHUNK_FRAMES = 32;
/** Ring slots (must exceed 2 analysis windows of frames plus room to run ahead). */
export const RING_SLOTS = 192;
/** Largest help task (envelope points or frames). */
export const HELP_MAX = 4096;
/** Frames per batch-spectra request. */
export const BATCH_FRAMES = 256;

// ctrl layout (Int32)
const NEXT_CHUNK = 0;
const MAIN_LOW = 1;
const B_LOW = 2;
const ABORT = 3;
const HEADER = 8;
const PEAK_FIELDS = 7;

// help layout (Int32 header, then Float64 params, then Float64 output)
const H_SEQ = 0;
const H_ACTIVE = 1;
const H_BUSY = 2;
const H_NEXT = 3;
const H_DONE = 4;
const H_COUNT = 5;
const H_KIND = 6;
const H_HEADER = 8;
const H_PARAMS = 16;
const KIND_ENVELOPE = 1;
const KIND_SPECTRA = 2;
/** Points (or frames) claimed per grab. */
const H_GRAB_ENV = 8;
const H_GRAB_SPEC = 2;

export interface PipelineParams {
  rate: number;
  mono: boolean;
  hop: number;
  nFrames: number;
  lag: number;
  lag2: number;
  eps: number;
  gate: number;
  gainLin: number;
  swellGainLin: number;
  floorLin: number;
  localMaskLin: number;
  localAlpha: number;
  binSpread: number;
  nearSpread: number;
}

/** Everything a worker needs for one song: shared buffers and the engine's constants. */
export interface PipelineJob {
  params: PipelineParams;
  slots: number;
  L: SharedArrayBuffer;
  R: SharedArrayBuffer;
  ctrl: SharedArrayBuffer;
  frames: SharedArrayBuffer;
  peaks: SharedArrayBuffer;
  help: SharedArrayBuffer;
  spectra: SharedArrayBuffer;
}

export class PipelineError extends Error {}

interface Views {
  ctrl: Int32Array;
  aDone: number;
  bDone: number;
  pCount: number;
  slots: FrameSlot[];
  peaks: Float64Array;
  cap: number;
  hI: Int32Array;
  hP: Float64Array;
  hOut: Float64Array;
  spec: Float32Array;
  L: Float32Array;
  R: Float32Array;
  bins: number;
}

function peakCap(rate: number): number {
  const a = analyzer(rate, WIN_MS);
  return a.maxBin - a.minBin + 1;
}

function views(job: PipelineJob): Views {
  const a = analyzer(job.params.rate, WIN_MS);
  const K = job.slots;
  const sb = slotBytes(a.bins);
  return {
    ctrl: new Int32Array(job.ctrl),
    aDone: HEADER,
    bDone: HEADER + K,
    pCount: HEADER + 2 * K,
    slots: Array.from({ length: K }, (_, i) => slotViews(job.frames, i * sb, a.bins)),
    peaks: new Float64Array(job.peaks),
    cap: peakCap(job.params.rate),
    hI: new Int32Array(job.help, 0, H_HEADER),
    hP: new Float64Array(job.help, H_HEADER * 4, H_PARAMS),
    hOut: new Float64Array(job.help, H_HEADER * 4 + H_PARAMS * 8, HELP_MAX),
    spec: new Float32Array(job.spectra),
    L: new Float32Array(job.L),
    R: new Float32Array(job.R),
    bins: a.bins,
  };
}

/** Allocate the shared buffers of one song (samples are copied into shared memory once). */
export function createPipelineJob(L: Float32Array, R: Float32Array, params: PipelineParams): PipelineJob {
  const a = analyzer(params.rate, WIN_MS);
  const K = Math.max(RING_SLOTS, params.lag2 + 2 * CHUNK_FRAMES + 2);
  const share = (x: Float32Array) => {
    const b = new SharedArrayBuffer(x.length * 4);
    new Float32Array(b).set(x);
    return b;
  };
  const Ls = share(L);
  const Rs = params.mono ? Ls : share(R);
  const ctrl = new SharedArrayBuffer((HEADER + 3 * K) * 4);
  new Int32Array(ctrl).fill(-1, HEADER, HEADER + 2 * K);
  return {
    params,
    slots: K,
    L: Ls,
    R: Rs,
    ctrl,
    frames: new SharedArrayBuffer(K * slotBytes(a.bins)),
    peaks: new SharedArrayBuffer(K * peakCap(params.rate) * PEAK_FIELDS * 8),
    help: new SharedArrayBuffer(H_HEADER * 4 + H_PARAMS * 8 + HELP_MAX * 8),
    spectra: new SharedArrayBuffer(BATCH_FRAMES * 2 * a.bins * 4),
  };
}

// ---------------------------------------------------------------- help tasks

/** Per-thread state of the help task being worked on (rebuilt when the task changes). */
interface HelpCtx {
  seq: number;
  env: ReturnType<typeof envelopeSetup> | null;
  t0: number;
  step: number;
}

function envelopeParams(hP: Float64Array): { hzs: number[]; wl: number; wr: number; winMs: number; t0: number; step: number } {
  const n = hP[0];
  const hzs: number[] = [];
  for (let i = 0; i < n; i++) hzs.push(hP[6 + i]);
  return { hzs, wl: hP[1], wr: hP[2], winMs: hP[3], t0: hP[4], step: hP[5] };
}

/**
 * Work on the active help task, if any, until it has no unclaimed items. Returns true when some
 * work was done. The engine never rewrites a task while a helper is inside (H_BUSY), so the
 * parameters read here belong to the items claimed.
 */
function helpOnce(v: Views, job: PipelineJob, ctx: HelpCtx): boolean {
  const { hI, hP, hOut } = v;
  if (Atomics.load(hI, H_ACTIVE) !== 1) return false;
  Atomics.add(hI, H_BUSY, 1);
  let did = false;
  try {
    if (Atomics.load(hI, H_ACTIVE) !== 1) return false;
    const seq = Atomics.load(hI, H_SEQ);
    const kind = hI[H_KIND];
    const count = hI[H_COUNT];
    if (kind === KIND_ENVELOPE && ctx.seq !== seq) {
      const p = envelopeParams(hP);
      ctx.env = envelopeSetup(job.params.rate, p.hzs, p.wl, p.wr, p.winMs);
      ctx.t0 = p.t0;
      ctx.step = p.step;
      ctx.seq = seq;
    }
    const grab = kind === KIND_ENVELOPE ? H_GRAB_ENV : H_GRAB_SPEC;
    for (;;) {
      const i0 = Atomics.add(hI, H_NEXT, grab);
      if (i0 >= count) break;
      const i1 = Math.min(count, i0 + grab);
      if (kind === KIND_ENVELOPE) {
        for (let j = i0; j < i1; j++) hOut[j] = envelopePoint(ctx.env!, v.L, v.R, ctx.t0 + j * ctx.step);
      } else {
        for (let j = i0; j < i1; j++) spectrumInto(v, job, j);
      }
      did = true;
      if (Atomics.add(hI, H_DONE, i1 - i0) + (i1 - i0) >= count) Atomics.notify(hI, H_DONE);
    }
  } finally {
    Atomics.sub(hI, H_BUSY, 1);
  }
  return did;
}

const spectrumAnalyzers = new Map<number, ReturnType<typeof analyzer>>();
/** Spectrum of the j-th requested frame (frame numbers are passed in the help output area). */
function spectrumInto(v: Views, job: PipelineJob, j: number): void {
  const p = job.params;
  let a = spectrumAnalyzers.get(p.rate);
  if (!a) spectrumAnalyzers.set(p.rate, (a = analyzer(p.rate, WIN_MS)));
  const f = v.hOut[j];
  const PL = v.spec.subarray(2 * j * v.bins, (2 * j + 1) * v.bins);
  const PR = v.spec.subarray((2 * j + 1) * v.bins, (2 * j + 2) * v.bins);
  if (p.mono) {
    a.power(v.L, f * p.hop, PL);
    PR.set(PL);
  } else {
    a.powerStereo(v.L, v.R, f * p.hop, PL, PR);
  }
}

/** Engine side: run one help task to completion (the engine works on it too). */
function runHelpTask(v: Views, job: PipelineJob, ctx: HelpCtx, kind: number, count: number, setParams: () => void, stallMs: number): void {
  const { hI, ctrl } = v;
  // Wait for helpers still inside the previous task.
  while (Atomics.load(hI, H_BUSY) !== 0) {
    if (Atomics.load(ctrl, ABORT) === 2) throw new PipelineError('frame worker failed');
  }
  setParams();
  hI[H_KIND] = kind;
  hI[H_COUNT] = count;
  Atomics.store(hI, H_NEXT, 0);
  Atomics.store(hI, H_DONE, 0);
  Atomics.add(hI, H_SEQ, 1);
  Atomics.store(hI, H_ACTIVE, 1);
  // Wake idle helpers (and stage-A workers waiting for ring space).
  Atomics.notify(hI, H_SEQ);
  Atomics.notify(ctrl, MAIN_LOW);
  helpOnce(v, job, ctx);
  let since = 0;
  for (;;) {
    const d = Atomics.load(hI, H_DONE);
    if (d >= count) break;
    const t0 = Date.now();
    Atomics.wait(hI, H_DONE, d, 100);
    since += Date.now() - t0;
    if (since > stallMs) throw new PipelineError('help workers stalled');
  }
  Atomics.store(hI, H_ACTIVE, 0);
}

/** Idle loop of a worker whose stage is finished: help until the job is closed. */
function helpUntilClosed(v: Views, job: PipelineJob, ctx: HelpCtx): void {
  const { ctrl, hI } = v;
  while (Atomics.load(ctrl, ABORT) === 0) {
    const seq = Atomics.load(hI, H_SEQ);
    if (helpOnce(v, job, ctx)) continue;
    Atomics.wait(hI, H_SEQ, seq, 50);
  }
}

// ---------------------------------------------------------------- stages

/** Stage A: claim chunks of frames and compute them into their ring slots; then help. */
export function runStageA(job: PipelineJob): void {
  const v = views(job);
  const { ctrl } = v;
  const p = job.params;
  const a = analyzer(p.rate, WIN_MS);
  const K = job.slots;
  const ctx: HelpCtx = { seq: -1, env: null, t0: 0, step: 1 };
  try {
    for (;;) {
      const c = Atomics.add(ctrl, NEXT_CHUNK, 1);
      const f0 = c * CHUNK_FRAMES;
      if (Atomics.load(ctrl, ABORT) !== 0) return;
      if (f0 >= p.nFrames) break;
      const f1 = Math.min(p.nFrames, f0 + CHUNK_FRAMES);
      for (let f = f0; f < f1; f++) {
        // The slot's previous frame (f - K) must be behind both readers' look-back.
        for (;;) {
          const ml = Atomics.load(ctrl, MAIN_LOW), bl = Atomics.load(ctrl, B_LOW);
          if (f - K < Math.min(ml, bl)) break;
          if (Atomics.load(ctrl, ABORT) !== 0) return;
          if (helpOnce(v, job, ctx)) continue;
          if (ml <= bl) Atomics.wait(ctrl, MAIN_LOW, ml, 50);
          else Atomics.wait(ctrl, B_LOW, bl, 50);
        }
        const k = f % K;
        computeFrame(a, v.L, v.R, p.mono, p.hop, f, v.slots[k]);
        Atomics.store(ctrl, v.aDone + k, f);
        Atomics.notify(ctrl, v.aDone + k);
      }
    }
    helpUntilClosed(v, job, ctx);
  } catch (e) {
    Atomics.store(ctrl, ABORT, 2);
    Atomics.notify(ctrl, v.bDone);
    Atomics.notify(v.hI, H_DONE);
    throw e;
  }
}

/** Stage B: noise floors, masking floor and new-energy peaks of every frame, in order; then help. */
export function runStageB(job: PipelineJob): void {
  const v = views(job);
  const { ctrl, peaks, cap } = v;
  const p = job.params;
  const a = analyzer(p.rate, WIN_MS);
  const K = job.slots;
  const floorT = new Float32Array(a.bins).fill(Infinity);
  const floorL = new Float32Array(a.bins).fill(Infinity);
  const floorR = new Float32Array(a.bins).fill(Infinity);
  const ctx: HelpCtx = { seq: -1, env: null, t0: 0, step: 1 };
  let localFrameE = 0;
  try {
    for (let f = 0; f < p.nFrames; f++) {
      Atomics.store(ctrl, B_LOW, Math.max(0, f - p.lag2));
      Atomics.notify(ctrl, B_LOW);
      const k = f % K;
      for (;;) {
        const x = Atomics.load(ctrl, v.aDone + k);
        if (x === f) break;
        if (Atomics.load(ctrl, ABORT) !== 0) return;
        Atomics.wait(ctrl, v.aDone + k, x, 50);
      }
      const cur = v.slots[k];
      updateFloors(cur, a.bins, a.minBin, a.maxBin, a.lobeHalfBins, floorT, floorL, floorR, f > 0);
      const frameTotE = cur.prefT[a.maxBin + 1] - cur.prefT[a.minBin];
      localFrameE = f === 0 ? frameTotE : localFrameE + p.localAlpha * (frameTotE - localFrameE);
      let n = 0;
      if (f >= p.lag) {
        const pre = v.slots[(f - p.lag) % K];
        const hasLag2 = f >= p.lag2;
        const pre2 = hasLag2 ? v.slots[(f - p.lag2) % K] : pre;
        const dynFloor = Math.max(p.gate * 0.5, localFrameE * p.localMaskLin);
        const found = detectNewEnergyPeaks({
          a, mono: p.mono, cur, pre, pre2, hasLag2, floorT, floorL, floorR,
          eps: p.eps, gainLin: p.gainLin, swellGainLin: p.swellGainLin, floorLin: p.floorLin,
          dynFloor, binSpread: p.binSpread, nearSpread: p.nearSpread,
        });
        n = Math.min(cap, found.length);
        let o = k * cap * PEAK_FIELDS;
        for (let i = 0; i < n; i++, o += PEAK_FIELDS) {
          const q = found[i];
          peaks[o] = q.bin;
          peaks[o + 1] = q.hz;
          peaks[o + 2] = q.e;
          peaks[o + 3] = q.l;
          peaks[o + 4] = q.r;
          peaks[o + 5] = q.x;
          peaks[o + 6] = q.detector === 'swell' ? 1 : 0;
        }
      }
      Atomics.store(ctrl, v.pCount + k, n);
      Atomics.store(ctrl, v.bDone + k, f);
      Atomics.notify(ctrl, v.bDone + k);
    }
    Atomics.store(ctrl, B_LOW, p.nFrames);
    Atomics.notify(ctrl, B_LOW);
    helpUntilClosed(v, job, ctx);
  } catch (e) {
    Atomics.store(ctrl, ABORT, 2);
    Atomics.notify(v.hI, H_DONE);
    throw e;
  }
}

// ---------------------------------------------------------------- engine side

/** The engine's side of the pipeline. */
export interface FrameFeed {
  /** Frame f (blocks until stages A and B are done with it). Frames are requested in order. */
  frame(f: number): FrameSlot;
  /** An earlier frame still held in the ring (at most two analysis windows back). */
  slot(f: number): FrameSlot;
  /** Raw new-energy peaks of frame f (swells not yet checked against live sounds). */
  peaks(f: number): Peak[];
  /** `fineEnvelope` with its points computed in parallel (identical values). */
  fineEnvelope: FineEnvelopeFn;
  /** Power spectra of up to BATCH_FRAMES frames, computed in parallel (views valid until the next call). */
  spectra(frames: number[]): { PL: Float32Array; PR: Float32Array }[];
  /** Stop the workers (call once, also after an early stop). */
  close(): void;
}

/** Engine side of a started job. `stallMs`: give up when workers make no progress for this long. */
export function feedOf(job: PipelineJob, stallMs = 15_000): FrameFeed {
  const v = views(job);
  const { ctrl, peaks, cap, hP, hOut } = v;
  const K = job.slots;
  const lag2 = job.params.lag2;
  const ctx: HelpCtx = { seq: -1, env: null, t0: 0, step: 1 };
  let closed = false;
  const feed: FrameFeed = {
    frame(f: number): FrameSlot {
      Atomics.store(ctrl, MAIN_LOW, Math.max(0, f - lag2));
      Atomics.notify(ctrl, MAIN_LOW);
      const k = f % K;
      const idx = v.bDone + k;
      let since = 0;
      for (;;) {
        const x = Atomics.load(ctrl, idx);
        if (x === f) break;
        if (Atomics.load(ctrl, ABORT) === 2) throw new PipelineError('frame worker failed');
        const t0 = Date.now();
        Atomics.wait(ctrl, idx, x, 100);
        since += Date.now() - t0;
        if (since > stallMs) throw new PipelineError('frame workers stalled');
      }
      return v.slots[k];
    },
    slot(f: number): FrameSlot {
      return v.slots[f % K];
    },
    peaks(f: number): Peak[] {
      const k = f % K;
      const n = Atomics.load(ctrl, v.pCount + k);
      const out: Peak[] = new Array(n);
      let o = k * cap * PEAK_FIELDS;
      for (let i = 0; i < n; i++, o += PEAK_FIELDS) {
        out[i] = { bin: peaks[o], hz: peaks[o + 1], e: peaks[o + 2], l: peaks[o + 3], r: peaks[o + 4], x: peaks[o + 5], detector: peaks[o + 6] ? 'swell' : 'new-energy' };
      }
      return out;
    },
    fineEnvelope(L, R, rate, partialsHz, wl, wr, winMs, t0, t1, stepMs = 1): FineEnvelope {
      const count = envelopeCount(t0, t1, stepMs);
      const hzs = partialsHz.slice(0, H_PARAMS - 6);
      if (closed || count > HELP_MAX || count < 2 * H_GRAB_ENV || hzs.length !== partialsHz.length || L.length * 4 !== job.L.byteLength) {
        return fineEnvelope(L, R, rate, partialsHz, wl, wr, winMs, t0, t1, stepMs);
      }
      runHelpTask(v, job, ctx, KIND_ENVELOPE, count, () => {
        hP[0] = hzs.length;
        hP[1] = wl;
        hP[2] = wr;
        hP[3] = winMs;
        hP[4] = t0;
        hP[5] = stepMs;
        for (let i = 0; i < hzs.length; i++) hP[6 + i] = hzs[i];
      }, stallMs);
      const t = new Float64Array(count);
      for (let j = 0; j < count; j++) t[j] = t0 + j * stepMs;
      return { winMs, stepMs, t, amp: Float64Array.from(hOut.subarray(0, count)) };
    },
    spectra(frames: number[]) {
      if (frames.length > BATCH_FRAMES) throw new RangeError('too many frames in one request');
      runHelpTask(v, job, ctx, KIND_SPECTRA, frames.length, () => {
        for (let i = 0; i < frames.length; i++) hOut[i] = frames[i];
      }, stallMs);
      const bins = v.bins;
      return frames.map((_, i) => ({
        PL: v.spec.subarray(2 * i * bins, (2 * i + 1) * bins),
        PR: v.spec.subarray((2 * i + 1) * bins, (2 * i + 2) * bins),
      }));
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (Atomics.load(ctrl, ABORT) === 0) Atomics.store(ctrl, ABORT, 1);
      Atomics.notify(ctrl, MAIN_LOW);
      Atomics.notify(ctrl, B_LOW);
      Atomics.notify(v.hI, H_SEQ);
      for (let k = 0; k < K; k++) Atomics.notify(ctrl, v.aDone + k);
    },
  };
  return feed;
}

/** Starts the workers of a job and returns the engine's feed, or null when no workers are available. */
export type FrameFeedFactory = (L: Float32Array, R: Float32Array, params: PipelineParams) => FrameFeed | null;
