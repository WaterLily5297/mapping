import { describe, it, expect } from 'vitest';
import { timbreAt, guessInstrument } from '../src/automap/timbre';
import { pitchTrack, melodyNotes, polyphonyAt, type PitchJump } from '../src/automap/melody';

const SR = 22050;
let seed = 21;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const hzOf = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
/** a tone: harmonics with weights, attack (ms), decay (dB/s), vibrato (cents), clipping drive */
function tone(out: Float32Array, t0: number, dur: number, midi: number, o: { amp?: number; attack?: number; decay?: number; harm?: number[]; vib?: number; drive?: number; glideTo?: number } = {}) {
  const amp = o.amp ?? 0.3, harm = o.harm ?? [1, 0.5, 0.3, 0.2], s0 = Math.round((t0 / 1000) * SR), n = Math.round((dur / 1000) * SR);
  let ph = 0;
  for (let i = 0; i < n && s0 + i < out.length; i++) {
    const t = i / SR;
    const m = o.glideTo !== undefined && t * 1000 > dur / 2 ? o.glideTo : midi;
    ph += (2 * Math.PI * hzOf(m) * Math.pow(2, ((o.vib ?? 0) * Math.sin(2 * Math.PI * 5.5 * t)) / 1200)) / SR;
    let v = 0;
    harm.forEach((w, h) => { v += w * Math.sin((h + 1) * ph); });
    const env = Math.min(1, (t * 1000) / (o.attack ?? 2)) * Math.pow(10, (-(o.decay ?? 0) * t) / 20) * Math.min(1, ((n - i) / SR) * 200);
    v *= amp * env;
    if (o.drive) v = Math.tanh(v * o.drive) / Math.tanh(o.drive * amp);
    out[s0 + i] += v;
  }
}

describe('timbre', () => {
  const sound = (fill: (o: Float32Array) => void) => { const o = new Float32Array(SR); fill(o); return o; };
  const piano = timbreAt(sound((o) => tone(o, 100, 800, 64, { attack: 2, decay: 25, harm: [1, 0.6, 0.35, 0.25, 0.15, 0.1] })), SR, 100);
  const pad = timbreAt(sound((o) => tone(o, 100, 800, 64, { attack: 120, decay: 0, harm: [1, 0.3, 0.1] })), SR, 100);
  const dist = timbreAt(sound((o) => tone(o, 100, 800, 52, { attack: 3, decay: 12, drive: 25 })), SR, 100);
  const hit = timbreAt(sound((o) => { const s0 = Math.round(0.1 * SR); for (let i = 0; i < 0.1 * SR; i++) o[s0 + i] += 0.5 * noise() * Math.exp(-i / SR * 40); }), SR, 100);
  const bass = timbreAt(sound((o) => tone(o, 100, 800, 36, { attack: 5, decay: 4, harm: [1, 0.4, 0.1] })), SR, 100);
  it('hard against soft, fading against holding', () => {
    expect(piano.hardness).toBeGreaterThan(pad.hardness + 0.3);
    expect(piano.decayDbPerS).toBeGreaterThan(15);
    expect(pad.decayDbPerS).toBeLessThan(6);
    expect(pad.attackMs).toBeGreaterThan(40);
  });
  it('distortion, harmonicity and pitch', () => {
    expect(dist.distortion).toBeGreaterThan(piano.distortion + 0.15);
    expect(piano.harmonicity).toBeGreaterThan(0.8);
    expect(hit.harmonicity).toBeLessThan(0.6);
    expect(Math.abs(69 + 12 * Math.log2(piano.f0 / 440) - 64)).toBeLessThan(0.3);
  });
  it('a guess at the kind of sound from its timbre', () => {
    expect(guessInstrument(piano, 0.05)).toBe('piano');
    expect(guessInstrument(pad, 0.05)).toBe('pad');
    expect(guessInstrument(hit, 0.6)).toBe('drums');
    expect(guessInstrument(bass, 0.05)).toBe('bass');
    expect(['guitar', 'synth']).toContain(guessInstrument(dist, 0.05));
  });
});

describe('melody', () => {
  // a line: steps up, a leap, a grace note, a legato change (no new attack), a long vibrato note, a repeated note
  const out = new Float32Array(8 * SR);
  const plan: [number, number, number, object?][] = [
    [300, 250, 60], [580, 250, 62], [860, 250, 64], [1140, 400, 71], // steps then a leap of 7
    [1600, 60, 69], [1660, 400, 67], // grace note a step above, then the main note
    [2200, 600, 64, { glideTo: 65 }], // legato: the pitch moves at 2500 without an attack
    [3000, 900, 69, { vib: 40 }], // sustained with vibrato
    [4100, 200, 72], [4350, 200, 72], // the same note twice
  ];
  for (const [t, d, m, o] of plan) tone(out, t, d, m, { attack: 4, decay: 3, ...(o ?? {}) });
  const attacks = plan.map(([t]) => t);
  const notes = melodyNotes(pitchTrack(out, SR), attacks);
  const at = (t: number) => notes.find((n) => Math.abs(n.t0 - t) <= 30);
  it('finds the notes at their attacks, with their pitch', () => {
    for (const [t, , m] of plan) { const n = at(t); expect(n, `note at ${t}`).toBeDefined(); expect(Math.round(n!.midi)).toBe(m); }
    expect(at(300)!.t0).toBe(300);
  });
  it('steps, leaps, repeats, ornaments, sustained notes, legato changes', () => {
    expect(at(580)!.kind).toBe('step');
    expect(at(1140)!.kind).toBe('leap');
    expect(at(1140)!.interval).toBe(7);
    expect(at(1600)!.ornament).toBe(true);
    expect(at(4350)!.kind).toBe('repeat');
    expect(at(3000)!.sustained).toBe(true);
    expect(at(3000)!.vibratoCents).toBeGreaterThan(15);
    const legato = notes.find((n) => Math.abs(n.t0 - 2500) <= 40 && Math.round(n.midi) === 65);
    expect(legato).toBeDefined();
    expect(legato!.articulated).toBe(false);
  });
  it('keeps a sustained octave change at its start and ignores a brief register flip', () => {
    const midi = new Float32Array(120).fill(60);
    midi.fill(48, 35, 42);
    midi.fill(72, 70);
    const track = { hopMs: 10, midi, clarity: new Float32Array(120).fill(0.95), levelDb: new Float32Array(120).fill(-20) };
    const expected = [[23, 60], [718, 72]];
    const jumps: PitchJump[] = [];
    expect(melodyNotes(track, [23], jumps).map((n) => [n.t0, n.midi])).toEqual(expected);
    expect(jumps).toEqual([{ time: 368, interval: -12 }]);
    expect(melodyNotes(track, [23, 723]).map((n) => [n.t0, n.midi])).toEqual([[23, 60], [723, 72]]);
  });
  it('counts the notes of a chord', () => {
    const c = new Float32Array(SR);
    for (const m of [60, 64, 67]) tone(c, 100, 800, m, { attack: 3, decay: 6, harm: [1, 0.5, 0.3, 0.2] });
    const p = polyphonyAt(c, SR, 100).sort((a, b) => a - b);
    expect(p.length).toBeGreaterThanOrEqual(3);
    for (const m of [60, 64, 67]) expect(p).toContain(m);
  });
});
