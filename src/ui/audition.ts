/**
 * Collision auditioning for the Compose workbench: short clips of the song cut around a Strict
 * Vibe v2 collision, optionally band-isolated to one sound's partials, with onset ticks, played
 * through WebAudio next to (not instead of) the song. Read-only: it never changes the trace or chart.
 *
 * The clip building is pure (no DOM) and unit tested; playClip is the only WebAudio part.
 */
import type { SoundEvent } from '../vibe/types';

export interface Clip {
  left: Float32Array;
  right: Float32Array;
  rate: number;
}

export interface ClipSpec {
  fromMs: number;
  toMs: number;
  /** keep only this band (Hz): two cascaded band-pass biquads, then peak-normalised */
  band?: [number, number];
  /** short sine ticks at these absolute times (ms), e.g. the blocked and blocking onsets */
  ticks?: { ms: number; hz: number }[];
}

/** RBJ band-pass (constant 0 dB peak gain), applied twice for a steeper skirt. */
export function bandPass(x: Float32Array, rate: number, loHz: number, hiHz: number): Float32Array {
  const nyq = rate / 2;
  const lo = Math.max(10, Math.min(loHz, nyq * 0.95)), hi = Math.max(lo * 1.05, Math.min(hiHz, nyq * 0.98));
  const f0 = Math.sqrt(lo * hi), bw = hi - lo;
  const Q = Math.max(0.3, Math.min(30, f0 / bw));
  const w0 = (2 * Math.PI * f0) / rate, alpha = Math.sin(w0) / (2 * Q), cs = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = alpha / a0, b2 = -alpha / a0, a1 = (-2 * cs) / a0, a2 = (1 - alpha) / a0;
  let y = x;
  for (let pass = 0; pass < 2; pass++) {
    const out = new Float32Array(y.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < y.length; i++) {
      const v = b0 * y[i] + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = y[i]; y2 = y1; y1 = v;
      out[i] = v;
    }
    y = out;
  }
  return y;
}

/** The band (Hz) that holds a sound's measured partials, or its brightness for unpitched sounds. */
export function eventBand(ev: Pick<SoundEvent, 'pitchHz' | 'partialsHz' | 'timbre'>, rate: number): [number, number] {
  const nyq = rate / 2;
  const parts = ev.partialsHz.filter((p) => p > 0 && p < nyq);
  if (parts.length) {
    const lo = Math.min(...parts, ev.pitchHz ?? Infinity), hi = Math.max(...parts);
    return [Math.max(20, lo * 0.8), Math.min(nyq * 0.98, Math.max(hi * 1.25, lo * 2))];
  }
  if (ev.pitchHz) return [Math.max(20, ev.pitchHz * 0.8), Math.min(nyq * 0.98, ev.pitchHz * 4)];
  const c = Math.max(60, ev.timbre.brightnessHz || 1000);
  return [Math.max(20, c / 2.5), Math.min(nyq * 0.98, c * 2.5)];
}

/** Cut, optionally band-isolate, fade and tick one clip from the song's channels. */
export function renderClip(left: Float32Array, right: Float32Array | null, rate: number, spec: ClipSpec): Clip {
  const a = Math.max(0, Math.floor((spec.fromMs * rate) / 1000));
  const b = Math.max(a + 1, Math.min(left.length, Math.ceil((spec.toMs * rate) / 1000)));
  let L = left.slice(a, b), R = (right ?? left).slice(a, b);
  if (spec.band) {
    L = bandPass(L, rate, spec.band[0], spec.band[1]);
    R = bandPass(R, rate, spec.band[0], spec.band[1]);
    let peak = 0;
    for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    // bring a quiet isolated band up to a listenable level, at most +24 dB
    const gain = peak > 1e-6 ? Math.min(16, 0.8 / peak) : 1;
    for (let i = 0; i < L.length; i++) { L[i] *= gain; R[i] *= gain; }
  }
  const fade = Math.min(Math.floor(L.length / 2), Math.round(rate * 0.005));
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    L[i] *= g; R[i] *= g; L[L.length - 1 - i] *= g; R[R.length - 1 - i] *= g;
  }
  for (const t of spec.ticks ?? []) {
    const at = Math.round(((t.ms - spec.fromMs) * rate) / 1000), len = Math.round(rate * 0.012);
    for (let i = 0; i < len; i++) {
      const j = at + i;
      if (j < 0 || j >= L.length) continue;
      const v = 0.35 * Math.sin((2 * Math.PI * t.hz * i) / rate) * Math.exp(-i / (len / 4));
      L[j] += v; R[j] += v;
    }
  }
  for (let i = 0; i < L.length; i++) { L[i] = Math.max(-1, Math.min(1, L[i])); R[i] = Math.max(-1, Math.min(1, R[i])); }
  return { left: L, right: R, rate };
}

/** Clips one after another with `gapMs` of silence between. */
export function concatClips(clips: Clip[], gapMs = 250): Clip {
  const rate = clips[0]?.rate ?? 22050, gap = Math.round((gapMs * rate) / 1000);
  const n = clips.reduce((s, c) => s + c.left.length, 0) + gap * Math.max(0, clips.length - 1);
  const left = new Float32Array(n), right = new Float32Array(n);
  let p = 0;
  clips.forEach((c, i) => { left.set(c.left, p); right.set(c.right, p); p += c.left.length + (i < clips.length - 1 ? gap : 0); });
  return { left, right, rate };
}

/** How long a clip of an event lasts: its measured sound, capped so long holds stay short to audition. */
export function eventClipRange(ev: Pick<SoundEvent, 'startMs' | 'endMs'>, maxMs = 1600): { fromMs: number; toMs: number } {
  return { fromMs: Math.max(0, ev.startMs - 80), toMs: ev.startMs + Math.min(maxMs, Math.max(120, ev.endMs - ev.startMs)) + 150 };
}

let ctx: AudioContext | null = null;
let current: AudioBufferSourceNode | null = null;

/** Play a clip now through WebAudio, stopping any clip still playing. Resolves when it ends. */
export async function playClip(clip: Clip): Promise<void> {
  stopClip();
  ctx ??= new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  const buf = ctx.createBuffer(2, clip.left.length, clip.rate);
  buf.copyToChannel(clip.left, 0);
  buf.copyToChannel(clip.right, 1);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  current = src;
  await new Promise<void>((resolve) => {
    src.onended = () => { if (current === src) current = null; resolve(); };
    src.start();
  });
}

export function stopClip() {
  if (current) { try { current.stop(); } catch { /* already stopped */ } current = null; }
}
