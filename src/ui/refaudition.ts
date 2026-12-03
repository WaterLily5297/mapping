/**
 * Lightweight zero-asset Web Audio hitsound & metronome audition player for the Pattern Reference
 * Library. Plays crisp synthesized mania hitsounds (stereo-panned across 1K–18K, accented on
 * downbeats/chords, with subtle sustain tones for LNs) while driving a live SVG playhead cursor.
 */
import type { RefNote } from '../analysis/patternlib';

export interface AuditionCallbacks {
  onBeat: (beat: number | null) => void;
  onStop?: () => void;
}

export class RefAuditionPlayer {
  private ctx: AudioContext | null = null;
  private raf = 0;
  private timer = 0;
  private playing = false;

  isPlaying(): boolean {
    return this.playing;
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx) this.ctx = new Ctor();
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  private triggerHit(ctx: AudioContext, at: number, col: number, keys: number, chordSize: number, accent: boolean, lnSec: number): void {
    const pan = keys <= 1 ? 0 : ((col / (keys - 1)) * 2 - 1) * 0.55;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, at);
    const vol = Math.min(0.28, (accent ? 0.18 : 0.12) * (chordSize > 1 ? 0.85 : 1));
    master.gain.exponentialRampToValueAtTime(vol, at + 0.004);
    master.gain.exponentialRampToValueAtTime(0.0001, at + (lnSec > 0 ? Math.max(0.09, lnSec) : 0.065));

    // Subtle stereo panning when available
    if (typeof ctx.createStereoPanner === 'function') {
      const p = ctx.createStereoPanner();
      p.pan.setValueAtTime(pan, at);
      master.connect(p);
      p.connect(ctx.destination);
    } else {
      master.connect(ctx.destination);
    }

    // Crisp percussive tap oscillator
    const osc = ctx.createOscillator();
    const baseFreq = 260 + (col / Math.max(1, keys - 1)) * 320;
    osc.type = chordSize >= 2 || accent ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(baseFreq * 1.45, at);
    osc.frequency.exponentialRampToValueAtTime(baseFreq, at + 0.03);
    osc.connect(master);
    osc.start(at);
    osc.stop(at + (lnSec > 0 ? Math.max(0.11, lnSec + 0.03) : 0.075));

    // Gentle release tick for LNs
    if (lnSec > 0.06) {
      const rel = ctx.createOscillator();
      const rg = ctx.createGain();
      rel.type = 'sine';
      rel.frequency.setValueAtTime(baseFreq * 1.6, at + lnSec);
      rg.gain.setValueAtTime(0.0001, at + lnSec);
      rg.gain.exponentialRampToValueAtTime(0.07, at + lnSec + 0.004);
      rg.gain.exponentialRampToValueAtTime(0.0001, at + lnSec + 0.045);
      rel.connect(rg);
      rg.connect(ctx.destination);
      rel.start(at + lnSec);
      rel.stop(at + lnSec + 0.05);
    }
  }

  private triggerMetronome(ctx: AudioContext, at: number, downbeat: boolean): void {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(downbeat ? 1120 : 840, at);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(downbeat ? 0.065 : 0.038, at + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.035);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.04);
  }

  play(
    notes: readonly RefNote[],
    keys: number,
    bpm: number,
    beats: number,
    cb: AuditionCallbacks,
    metronome = true,
  ): void {
    this.stop(cb);
    const ctx = this.ensureContext();
    const safeBpm = Math.max(40, Math.min(320, bpm || 160));
    const beatSec = 60 / safeBpm;
    const totalSec = Math.max(0.5, beats * beatSec);
    this.playing = true;

    // Group row chord sizes for balanced gain
    const rowCounts = new Map<number, number>();
    for (const rn of notes) {
      const q = Math.round(rn.beat * 48);
      rowCounts.set(q, (rowCounts.get(q) ?? 0) + 1);
    }

    const startPerf = performance.now();
    if (ctx) {
      const t0 = ctx.currentTime + 0.04;
      if (metronome) {
        for (let b = 0; b < beats; b++) this.triggerMetronome(ctx, t0 + b * beatSec, b % 4 === 0);
      }
      for (const rn of notes) {
        const at = t0 + rn.beat * beatSec;
        const chordSize = rowCounts.get(Math.round(rn.beat * 48)) ?? 1;
        const lnSec = rn.lnBeats && rn.lnBeats > 0 ? rn.lnBeats * beatSec : 0;
        this.triggerHit(ctx, at, rn.col, keys, chordSize, !!rn.accent || chordSize >= 2, lnSec);
      }
    }

    const tick = () => {
      if (!this.playing) return;
      const elapsedSec = (performance.now() - startPerf) / 1000 - 0.04;
      if (elapsedSec >= totalSec + 0.06) {
        this.stop(cb);
        return;
      }
      cb.onBeat(Math.max(0, Math.min(beats, elapsedSec / beatSec)));
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.timer = window.setTimeout(() => this.stop(cb), Math.round((totalSec + 0.12) * 1000));
  }

  stop(cb?: AuditionCallbacks): void {
    const wasPlaying = this.playing;
    this.playing = false;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
    if (wasPlaying) {
      cb?.onBeat(null);
      cb?.onStop?.();
    }
  }
}
