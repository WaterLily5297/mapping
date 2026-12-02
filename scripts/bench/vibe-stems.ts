/**
 * Multi-stem regime for Strict Vibe Mapping v2: four MONO stems, each placed at its own position
 * in a stereo mix (equal-power gains). Ground truth positions are the stems' positions in the mix;
 * the engine must recover them by measuring the stems against the mix (stems.ts), and find every
 * sound in every stem (including the same pitch at the same time in two stems).
 *
 * Fully synthetic and deterministic (seeded LCG), sample-rate invariant, no external data.
 */
import type { BenchTruth } from './vibe-suite';

export interface StemSong {
  stems: { name: string; samples: Float32Array; pan: number }[];
  mixL: Float32Array;
  mixR: Float32Array;
  truth: BenchTruth[];
}

export function synthStemsAtRate(rate: number): StemSong {
  const seconds = 12;
  const n = seconds * rate;
  let seed = 31;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const layout = [
    { name: 'bass', pan: -0.75 },
    { name: 'keys', pan: -0.2 },
    { name: 'lead', pan: 0.35 },
    { name: 'pad', pan: 0.85 },
  ];
  const stems = layout.map((s) => {
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = 0.0008 * (rnd() * 2 - 1);
    return { ...s, samples };
  });
  const truth: BenchTruth[] = [];
  const tone = (stem: number, t: number, len: number, f: number, amp = 0.3) => {
    const x = stems[stem].samples;
    const s0 = Math.round((t * rate) / 1000);
    const m = Math.round((len * rate) / 1000);
    const a = 0.002 * rate, rel = 0.02 * rate;
    for (let i = 0; i < m && s0 + i < n; i++) {
      const env = Math.min(1, i / a, (m - i) / rel);
      x[s0 + i] += amp * env * (Math.sin((2 * Math.PI * f * i) / rate) + 0.3 * Math.sin((4 * Math.PI * f * i) / rate));
    }
    truth.push({ id: `stem-${stems[stem].name}#${truth.length}`, t, len, pan: stems[stem].pan, f, regime: 'stems', kind: 'tone' });
  };
  // Each stem alone
  tone(0, 400, 300, 110);
  tone(1, 1100, 250, 440);
  tone(2, 1800, 400, 880);
  tone(3, 2600, 600, 660);
  // Simultaneous across stems (a chord spread over the mix)
  tone(0, 3700, 500, 98);
  tone(1, 3700, 500, 392);
  tone(2, 3700, 500, 587);
  tone(3, 3700, 500, 784);
  // Same pitch at the same time in two stems (doubling at two places)
  tone(1, 4900, 300, 523);
  tone(2, 4900, 300, 523);
  // Off-grid run alternating stems
  let t = 5800;
  for (const [st, f, gap] of [[2, 1175, 71], [1, 494, 63], [2, 988, 88], [3, 740, 57], [0, 147, 92], [2, 1319, 66]] as const) {
    tone(st, t, 50, f);
    t += gap;
  }
  // Holds overlapping across stems
  tone(3, 7000, 2000, 330, 0.2);
  tone(0, 7300, 900, 82);
  tone(1, 8000, 600, 349);
  tone(2, 8600, 400, 1047);
  // Re-strike inside one stem
  tone(2, 10000, 300, 698);
  tone(2, 10420, 300, 698);

  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);
  for (const s of stems) {
    const th = ((s.pan + 1) * Math.PI) / 4;
    const gl = Math.cos(th), gr = Math.sin(th);
    for (let i = 0; i < n; i++) {
      mixL[i] += gl * s.samples[i];
      mixR[i] += gr * s.samples[i];
    }
  }
  return { stems, mixL, mixR, truth };
}
