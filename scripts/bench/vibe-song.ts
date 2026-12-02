/**
 * A stereo test song with known sounds for Vibe Mapping (tests, bench and the browser test).
 * Every sound is a tone (fundamental + 0.3 second harmonic) panned with the equal-power law, with
 * a 2 ms attack and a 20 ms release, over a quiet independent noise floor in each channel.
 *
 * - left, centre and right single sounds in each frequency band;
 * - a run of short sounds off any grid, 55–95 ms apart, changing position;
 * - held sounds of 150, 300, 600 and 1,200 ms;
 * - simultaneous sounds: left and right in different bands, left and right in the same band, and
 *   left, centre and right together;
 * - a collision: a short sound on the far left while a far-left hold still sounds.
 */
export const SR = 22050;
export interface TruthSound { t: number; len: number; pan: number; f: number; what: string; overlapped?: boolean }

export function vibeTestSong(seconds = 16) {
  const L = new Float32Array(seconds * SR), R = new Float32Array(seconds * SR);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < L.length; i++) { L[i] = 0.002 * (rnd() * 2 - 1); R[i] = 0.002 * (rnd() * 2 - 1); }
  const truth: TruthSound[] = [];
  const tone = (t: number, len: number, f: number, pan: number, what: string, amp = 0.3) => {
    const th = ((pan + 1) * Math.PI) / 4, gl = Math.cos(th), gr = Math.sin(th);
    const s0 = Math.round((t * SR) / 1000), n = Math.round((len * SR) / 1000), a = 0.002 * SR, rel = 0.02 * SR;
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / a, (n - i) / rel);
      const v = amp * env * (Math.sin((2 * Math.PI * f * i) / SR) + 0.3 * Math.sin((4 * Math.PI * f * i) / SR));
      L[s0 + i] += gl * v; R[s0 + i] += gr * v;
    }
    const s = { t, len, pan, f, what };
    truth.push(s);
    return s;
  };
  // 1. left, centre, right in each band (0.4–4.6 s)
  let t = 413;
  for (const f of [300, 650, 2600, 7000]) for (const pan of [-1, 0, 1]) { tone(t, 70, f, pan, 'single'); t += 347; }
  // 2. a run of short sounds off the grid (5.0–5.7 s)
  t = 5011;
  const gaps = [61, 87, 55, 93, 72, 58, 81], pans = [-0.6, 0.4, -0.2, 0.8, -0.9, 0.1, 0.6, -0.4], fs = [450, 2600, 650, 3100, 450, 1500, 2600, 650];
  for (let i = 0; i < 8; i++) { tone(t, 45, fs[i], pans[i], 'run'); t += gaps[i] ?? 0; }
  // 3. holds of different lengths (6.2–9.9 s)
  t = 6203;
  for (const [len, pan, f] of [[150, -0.8, 450], [300, 0.2, 2600], [600, 0.8, 650], [1200, -0.3, 3100]] as const) { tone(t, len, f, pan, 'hold'); t += len + 211; }
  // 4. together (10.3–11.6 s)
  const together: [TruthSound, TruthSound][] = [];
  together.push([tone(10307, 70, 300, -1, 'together, bands'), tone(10307, 70, 2600, 1, 'together, bands')]);
  together.push([tone(10811, 200, 450, -0.7, 'together, one band'), tone(10811, 200, 650, 0.7, 'together, one band')]);
  const l = tone(11423, 70, 300, -1, 'together, three'), c = tone(11423, 70, 2600, 0, 'together, three'), r = tone(11423, 70, 7000, 1, 'together, three');
  together.push([l, c], [c, r]);
  // 5. a collision: far-left hold, and a far-left sound while it rings (12.4–13.6 s)
  const collisionHold = tone(12402, 1200, 300, -1, 'hold (collision)');
  const collision = tone(12917, 80, 3100, -1, 'blocked', 0.45);
  for (const s of truth) s.overlapped = truth.some((o) => o !== s && o.t > s.t && o.t < s.t + s.len && band(o.f) === band(s.f));
  return { L, R, truth, together, collision, collisionHold };
}

const band = (f: number) => (f < 200 ? 0 : f < 1000 ? 1 : f < 5000 ? 2 : 3);

/**
 * Overlaps: a sound still sounding when another comes in, in the same frequency band (200 Hz–1 kHz
 * or 1–5 kHz). Each case is 2.4 s apart. `a` starts first; `b` comes in while `a` sounds.
 * `maskedA`: the same pitch at the same place struck again, where `a` ends at `b`'s start.
 */
export interface OverlapCase { what: string; a: TruthSound; b: TruthSound; maskedA?: boolean }
export function overlapTestSong() {
  const cases: [string, [number, number, number, number, number], [number, number, number, number, number], boolean?][] = [
    // what, a: [delay, len, f, pan, amp], b: [delay after a, len, f, pan, amp]
    ['same place, other pitch', [0, 1500, 450, -0.5, 0.3], [400, 300, 650, -0.5, 0.3]],
    ['other place', [0, 1200, 450, 0.6, 0.3], [500, 250, 650, -0.6, 0.3]],
    ['louder later sound', [0, 1000, 2600, 0, 0.2], [300, 200, 3100, 0, 0.5]],
    ['quieter later sound', [0, 1200, 300, -1, 0.3], [600, 200, 650, -1, 0.1]],
    ['later sound outlasts', [0, 500, 450, 0.3, 0.3], [200, 900, 650, 0.3, 0.3]],
    ['same pitch, other place', [0, 1000, 650, -0.8, 0.3], [300, 300, 650, 0.8, 0.3]],
  ];
  const seconds = 2.4 * (cases.length + 1) + 1;
  const L = new Float32Array(Math.ceil(seconds * SR)), R = new Float32Array(L.length);
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < L.length; i++) { L[i] = 0.002 * (rnd() * 2 - 1); R[i] = 0.002 * (rnd() * 2 - 1); }
  const tone = (t: number, len: number, f: number, pan: number, amp: number, what: string): TruthSound => {
    const th = ((pan + 1) * Math.PI) / 4, gl = Math.cos(th), gr = Math.sin(th);
    const s0 = Math.round((t * SR) / 1000), n = Math.round((len * SR) / 1000), a = 0.002 * SR, rel = 0.02 * SR;
    for (let i = 0; i < n && s0 + i < L.length; i++) {
      const env = Math.min(1, i / a, (n - i) / rel);
      const v = amp * env * (Math.sin((2 * Math.PI * f * i) / SR) + 0.3 * Math.sin((4 * Math.PI * f * i) / SR));
      L[s0 + i] += gl * v; R[s0 + i] += gr * v;
    }
    return { t, len, pan, f, what };
  };
  const out: OverlapCase[] = cases.map(([what, a, b, maskedA], i) => {
    const t0 = 417 + i * 2400;
    return { what, a: tone(t0 + a[0], a[1], a[2], a[3], a[4], what), b: tone(t0 + a[0] + b[0], b[1], b[2], b[3], b[4], what), maskedA };
  });
  // the same pitch at the same place struck again: one vibration, its amplitude back up at 450 ms
  // (a decaying tone re-excited, as a string or a synth voice retriggered); 'a' ends where 'b' starts
  const t0 = 417 + cases.length * 2400, th = (1.2 * Math.PI) / 4, s0 = Math.round((t0 * SR) / 1000);
  for (let i = 0; i < Math.round(0.9 * SR); i++) {
    const ms = (i / SR) * 1000, since = ms < 450 ? ms : ms - 450;
    const env = Math.min(1, since / 2, (900 - ms) / 20) * Math.exp(-since / 1500) * 0.3;
    const v = env * (Math.sin((2 * Math.PI * 450 * i) / SR) + 0.3 * Math.sin((4 * Math.PI * 450 * i) / SR));
    L[s0 + i] += Math.cos(th) * v; R[s0 + i] += Math.sin(th) * v;
  }
  out.push({ what: 'same pitch struck again', a: { t: t0, len: 450, pan: 0.2, f: 450, what: 'struck' }, b: { t: t0 + 450, len: 450, pan: 0.2, f: 450, what: 'struck again' }, maskedA: true });
  return { L, R, cases: out };
}
