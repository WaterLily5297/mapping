/**
 * Acoustic-artifact stress regimes for Strict Vibe Mapping v2.
 *
 * These regimes model the mechanisms suspected of producing false same-lane LN collisions on
 * dense masters (beating sub-bass, detuned unisons, modal reverb tails, inharmonic attack
 * partials), next to true re-articulations that must still be detected. Ground truth is known
 * by construction: a beating envelope is ONE sound, a fresh attack after decay is TWO.
 *
 * Fully synthetic and deterministic (seeded LCG), sample-rate invariant, no external data.
 */
import type { BenchTruth } from './vibe-suite';

export interface ArtifactSong {
  L: Float32Array;
  R: Float32Array;
  truth: BenchTruth[];
}

export function synthArtifactsAtRate(rate: number): ArtifactSong {
  const seconds = 21;
  const L = new Float32Array(seconds * rate);
  const R = new Float32Array(seconds * rate);
  let seed = 23;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < L.length; i++) {
    L[i] = 0.0015 * (rnd() * 2 - 1);
    R[i] = 0.0015 * (rnd() * 2 - 1);
  }
  const truth: BenchTruth[] = [];
  const gains = (pan: number) => {
    const th = ((pan + 1) * Math.PI) / 4;
    return [Math.cos(th), Math.sin(th)] as const;
  };
  /** Sum of sinusoids [hz, amp, phase] with a shared gate envelope (2 ms attack, 20 ms release). */
  const addPartials = (t: number, len: number, pan: number, partials: [number, number, number][], tailMs = 0, tailModes: [number, number, number][] = []) => {
    const [gl, gr] = gains(pan);
    const s0 = Math.round((t * rate) / 1000);
    const n = Math.round((len * rate) / 1000);
    const att = 0.002 * rate;
    const rel = 0.02 * rate;
    const tailN = Math.round((tailMs * rate) / 1000);
    for (let i = 0; i < n + tailN && s0 + i < L.length; i++) {
      let v = 0;
      if (i < n) {
        const env = Math.min(1, i / att, (n - i) / rel);
        for (const [hz, amp, ph] of partials) v += amp * Math.sin((2 * Math.PI * hz * i) / rate + ph);
        v *= env;
      }
      if (tailN > 0 && i >= n - rel) {
        // Modal reverb tail: closely spaced room modes (a few Hz apart) ringing down together.
        const k = i - (n - rel);
        const env = Math.min(1, k / rel) * Math.exp(-(k / rate) / (tailMs / 1000 / 4.5));
        let w = 0;
        for (const [hz, amp, ph] of tailModes) w += amp * Math.sin((2 * Math.PI * hz * i) / rate + ph);
        v += env * w;
      }
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
  };

  // A. Sub-bass beating: 47.58 Hz with a 2.5 Hz detuned partner (layered sub / room mode). ONE sound.
  addPartials(500, 3000, 0.0, [[47.58, 0.26, 0], [50.08, 0.17, 1.1], [95.16, 0.06, 0.3]]);
  truth.push({ id: `subbass-beat-2.5Hz#${truth.length}`, t: 500, len: 3000, pan: 0, f: 47.58, regime: 'subbass-beat', kind: 'tone' });

  // B. Sub-bass beating at 6 Hz (faster pumping-like envelope), off-centre. ONE sound.
  addPartials(4300, 2000, -0.3, [[47.58, 0.24, 0], [53.58, 0.2, 2.0]]);
  truth.push({ id: `subbass-beat-6Hz#${truth.length}`, t: 4300, len: 2000, pan: -0.3, f: 47.58, regime: 'subbass-beat', kind: 'tone' });

  // C. Detuned unison (chorus / supersaw pair) in the mid range: 220 Hz vs 223.4 Hz. ONE sound.
  addPartials(7000, 2000, 0.5, [[220, 0.2, 0], [223.4, 0.16, 0.7], [440, 0.08, 0], [446.8, 0.06, 1.9]]);
  truth.push({ id: `unison-beat#${truth.length}`, t: 7000, len: 2000, pan: 0.5, f: 220, regime: 'unison-beat', kind: 'tone' });

  // D. True sub-bass re-articulation: 47.58 Hz struck, decays, struck again 520 ms later. TWO sounds.
  {
    const t0 = 9700;
    const [gl, gr] = gains(0.0);
    const s0 = Math.round((t0 * rate) / 1000);
    const total = Math.round(1.15 * rate);
    for (let i = 0; i < total && s0 + i < L.length; i++) {
      const ms = (i / rate) * 1000;
      const since = ms < 520 ? ms : ms - 520;
      const env = Math.min(1, since / 2, (1150 - ms) / 20) * Math.exp(-since / 1400) * 0.34;
      const v = env * (Math.sin((2 * Math.PI * 47.58 * i) / rate) + 0.25 * Math.sin((2 * Math.PI * 95.16 * i) / rate));
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
    truth.push({ id: `subbass-restrike#${truth.length}`, t: t0, len: 520, pan: 0, f: 47.58, regime: 'subbass-restrike', expectRestruckAt: t0 + 520, kind: 'tone' });
    truth.push({ id: `subbass-restrike#${truth.length}`, t: t0 + 520, len: 630, pan: 0, f: 47.58, regime: 'subbass-restrike', kind: 'tone' });
  }

  // E. Inharmonic attack transient (struck-bar / hammer partials decaying within ~12 ms) on top of
  //    a harmonic tone. ONE sound: the transient partials belong to the same strike.
  {
    const t0 = 12000, f0 = 330, len = 900;
    addPartials(t0, len, -0.6, [[f0, 0.26, 0], [2 * f0, 0.1, 0], [3 * f0, 0.05, 0]]);
    const [gl, gr] = gains(-0.6);
    const s0 = Math.round((t0 * rate) / 1000);
    const n = Math.round(0.06 * rate);
    const inh: [number, number][] = [[2.76 * f0, 0.22], [5.4 * f0, 0.16], [8.93 * f0, 0.1]];
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / (0.001 * rate)) * Math.exp(-i / (0.012 * rate));
      let v = 0;
      for (const [hz, amp] of inh) v += amp * Math.sin((2 * Math.PI * hz * i) / rate);
      L[s0 + i] += gl * env * v;
      R[s0 + i] += gr * env * v;
    }
    truth.push({ id: `inharmonic-attack#${truth.length}`, t: t0, len, pan: -0.6, f: f0, regime: 'inharmonic-attack', kind: 'tone' });
  }

  // F. Modal reverb tail: 600 Hz note whose room tail is a cluster of modes 1.7–4.6 Hz apart
  //    (beating tail). ONE sound; the tail must not re-trigger.
  {
    const ph = () => rnd() * 2 * Math.PI;
    addPartials(14500, 450, 0.35, [[600, 0.26, 0], [1200, 0.08, 0]], 900, [
      [598.3, 0.035, ph()], [600.0, 0.04, ph()], [601.7, 0.03, ph()], [604.6, 0.025, ph()], [1199.0, 0.012, ph()],
    ]);
    truth.push({ id: `modal-tail#${truth.length}`, t: 14500, len: 450, pan: 0.35, f: 600, regime: 'modal-tail', kind: 'reverb' });
  }

  // G. True mid-range re-articulation right after a beating unison stopped being steady:
  //    330 Hz detuned pair, struck again 400 ms in with a fresh attack. TWO sounds.
  {
    const t0 = 17200;
    const [gl, gr] = gains(-0.2);
    const s0 = Math.round((t0 * rate) / 1000);
    const total = Math.round(1.0 * rate);
    for (let i = 0; i < total && s0 + i < L.length; i++) {
      const ms = (i / rate) * 1000;
      const since = ms < 400 ? ms : ms - 400;
      const env = Math.min(1, since / 2, (1000 - ms) / 20) * Math.exp(-since / 1400) * 0.3;
      const v = env * (Math.sin((2 * Math.PI * 330 * i) / rate) + 0.6 * Math.sin((2 * Math.PI * 332.2 * i) / rate + 0.4));
      L[s0 + i] += gl * v;
      R[s0 + i] += gr * v;
    }
    truth.push({ id: `unison-restrike#${truth.length}`, t: t0, len: 400, pan: -0.2, f: 330, regime: 'unison-restrike', expectRestruckAt: t0 + 400, kind: 'tone' });
    truth.push({ id: `unison-restrike#${truth.length}`, t: t0 + 400, len: 600, pan: -0.2, f: 330, regime: 'unison-restrike', kind: 'tone' });
  }

  return { L, R, truth };
}
