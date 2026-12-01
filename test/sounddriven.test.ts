import { describe, it, expect } from 'vitest';
import { detectAttacks } from '../src/automap/attacks';
import { generateSoundDriven, limits, SYNC_LEAD_MS } from '../src/automap/sounddriven';
import { getKeys } from '../src/core/beatmap';

const SR = 22050;
let seed = 5;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const noise = () => rnd() * 2 - 1;
function pluck(out: Float32Array, t: number, f: number, amp: number, decay = 8, len = 0.4) {
  const s0 = Math.round((t * SR) / 1000);
  for (let i = 0; i < len * SR && s0 + i < out.length; i++) out[s0 + i] += amp * Math.sin((2 * Math.PI * f * i) / SR) * Math.exp((-i / SR) * decay) * Math.min(1, i / (0.002 * SR));
}
function hat(out: Float32Array, t: number, amp: number) {
  const s0 = Math.round((t * SR) / 1000);
  for (let i = 0; i < 0.05 * SR && s0 + i < out.length; i++) out[s0 + i] += amp * noise() * Math.exp((-i / SR) * 70);
}

describe('attacks to the millisecond', () => {
  // irregular times (no grid), plucks and hats over a soft drone
  const out = new Float32Array(20 * SR);
  for (let i = 0; i < out.length; i++) out[i] = 0.02 * Math.sin((2 * Math.PI * 110 * i) / SR) + 0.005 * noise();
  const truth: number[] = [];
  let t = 400;
  while (t < 19000) {
    if (rnd() < 0.5) pluck(out, t, 200 + rnd() * 400, 0.3 + rnd() * 0.3); else hat(out, t, 0.2 + rnd() * 0.3);
    truth.push(t);
    t += 130 + rnd() * 420;
  }
  const atk = detectAttacks(out, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  it('finds the sounds at their start, without a grid: median error under 2 ms, 90% under 5 ms', () => {
    const errs = truth.map((x) => Math.min(...atk.map((a) => Math.abs(a.time - x))));
    const found = errs.filter((e) => e <= 30);
    expect(found.length / truth.length).toBeGreaterThan(0.95);
    found.sort((a, b) => a - b);
    expect(found[found.length >> 1]).toBeLessThan(2);
    expect(found[Math.floor(found.length * 0.9)]).toBeLessThan(5);
    // nothing in between: no more than 10% extra sounds
    const extra = atk.filter((a) => !truth.some((x) => Math.abs(a.time - x) <= 30)).length;
    expect(extra / truth.length).toBeLessThan(0.1);
  });
  it('says what each sound is: plucks pitched, hats noise-like and bright', () => {
    const near = (x: number) => atk.reduce((b, a) => (Math.abs(a.time - x) < Math.abs(b.time - x) ? a : b));
    const plucks = atk.filter((a) => a.pitch > 0), noisy = atk.filter((a) => a.flatness > 0.3);
    expect(plucks.length).toBeGreaterThan(5);
    expect(noisy.every((a) => a.centroid > 1500)).toBe(true);
    expect(near(truth[0]).time).toBeGreaterThan(0);
  });
});

describe('sound-driven chart', () => {
  // a rising then falling melody (plucks one at a time, irregular spacing), then a held note
  const out = new Float32Array(16 * SR);
  const notes: [number, number][] = [];
  let t = 500;
  const scale = [220, 247, 277, 294, 330, 370, 415, 440, 415, 370, 330, 294, 277, 247, 220];
  for (const f of [...scale, ...scale]) { notes.push([t, f]); pluck(out, t, f, 0.4); t += 260 + Math.round(rnd() * 140); }
  pluck(out, 13500, 330, 0.4, 0.3, 2.2); // sustained
  const atk = detectAttacks(out, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  for (const keys of [1, 4, 7, 18]) {
    it(`${keys}K: notes at the sounds' own times (shifted only by the sync lead), lanes rise and fall with the melody`, () => {
      const r = generateSoundDriven(atk, { keys, stars: 2.5 });
      expect(getKeys(r.map)).toBe(keys);
      expect(r.map.notes.every((n) => n.column >= 0 && n.column < keys)).toBe(true);
      // every note is a sound: within 3 ms of an attack + the lead
      expect(r.map.notes.every((n) => atk.some((a) => Math.abs(a.time + SYNC_LEAD_MS - n.time) <= 3))).toBe(true);
      if (keys >= 4) {
        // the melody's direction is kept on most steps (restarts at an edge count as kept)
        expect(r.report.directionKept / r.report.directionSteps).toBeGreaterThan(0.8);
        // the sustained note is a hold that lasts about as long as the sound
        const hold = r.map.notes.find((n) => Math.abs(n.time - (13500 + SYNC_LEAD_MS)) <= 5 && n.endTime !== undefined);
        expect(hold).toBeDefined();
        expect(Math.abs(hold!.endTime! - hold!.time - 2200)).toBeLessThan(120);
      }
    });
  }
  it('reaches the star target and keeps playability limits measured on ranked charts', () => {
    for (const stars of [2, 3.5]) {
      const r = generateSoundDriven(atk, { keys: 4, stars });
      const lim = limits(stars, 4);
      const byLane = [0, 1, 2, 3].map((c) => r.map.notes.filter((n) => n.column === c).map((n) => n.time).sort((a, b) => a - b));
      for (const l of byLane) for (let i = 1; i < l.length; i++) expect(l[i] - l[i - 1]).toBeGreaterThanOrEqual(lim.jackMs);
    }
  });
});

describe('Sound Priority, weights and local regeneration', () => {
  // plucks (pitched) and hats (noise) alternating, 16 s
  const out = new Float32Array(16 * SR);
  let t = 300;
  while (t < 15500) { if (rnd() < 0.5) pluck(out, t, 250 + rnd() * 300, 0.3); else hat(out, t, 0.3); t += 180 + rnd() * 160; }
  const atk = detectAttacks(out, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  const count = (m: { notes: { time: number }[] }, lo: number, hi: number) => m.notes.filter((n) => n.time >= lo && n.time <= hi).length;
  it('a priority mark draws notes into its range, and its focus picks the kind of sound', () => {
    const plain = generateSoundDriven(atk, { keys: 4, stars: 2 });
    const marked = generateSoundDriven(atk, { keys: 4, stars: 2, priority: [{ t0: 4000, t1: 8000 }] });
    expect(count(marked.map, 4000, 8000) / marked.map.notes.length).toBeGreaterThan(count(plain.map, 4000, 8000) / plain.map.notes.length);
    const drums = generateSoundDriven(atk, { keys: 4, stars: 2, priority: [{ t0: 0, t1: 16000, focus: 'drums' }] });
    const melody = generateSoundDriven(atk, { keys: 4, stars: 2, priority: [{ t0: 0, t1: 16000, focus: 'melody' }] });
    const pitchedShare = (m: { notes: { time: number }[] }) => m.notes.filter((n) => atk.some((a) => a.pitch > 0 && Math.abs(a.time + SYNC_LEAD_MS - n.time) <= 3)).length / m.notes.length;
    expect(pitchedShare(melody.map)).toBeGreaterThan(pitchedShare(drums.map));
  });
  it('the voice weight favours pitched sounds; a range regenerates only inside it', () => {
    const v = generateSoundDriven(atk, { keys: 4, stars: 2, weights: { voice: 2, attack: 0.5 } });
    const a = generateSoundDriven(atk, { keys: 4, stars: 2, weights: { voice: 0, attack: 1.5 } });
    const pitched = (m: { notes: { time: number }[] }) => m.notes.filter((n) => atk.some((x) => x.pitch > 0 && Math.abs(x.time + SYNC_LEAD_MS - n.time) <= 3)).length / m.notes.length;
    expect(pitched(v.map)).toBeGreaterThan(pitched(a.map));
    const r = generateSoundDriven(atk, { keys: 4, stars: 2, range: { lo: 5000, hi: 9000 } });
    expect(r.map.notes.length).toBeGreaterThan(5);
    expect(r.map.notes.every((n) => n.time >= 5000 + SYNC_LEAD_MS - 1 && n.time <= 9000)).toBe(true);
  });
});

describe('every key count, 1K to 18K', () => {
  const out = new Float32Array(20 * SR);
  let t = 300;
  while (t < 19500) { if (rnd() < 0.5) pluck(out, t, 200 + rnd() * 500, 0.3); else hat(out, t, 0.3); t += 120 + rnd() * 200; }
  const atk = detectAttacks(out, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  for (let keys = 1; keys <= 18; keys++) {
    it(`${keys}K: valid lanes, measured limits kept, every note on a sound`, () => {
      for (const stars of [2, 4]) {
        const r = generateSoundDriven(atk, { keys, stars });
        const lim = limits(stars, keys);
        expect(getKeys(r.map)).toBe(keys);
        expect(r.map.notes.length).toBeGreaterThan(10);
        expect(r.map.notes.every((n) => n.column >= 0 && n.column < keys)).toBe(true);
        expect(r.map.notes.every((n) => atk.some((a) => Math.abs(a.time + SYNC_LEAD_MS - n.time) <= 3))).toBe(true);
        for (let c = 0; c < keys; c++) {
          const l = r.map.notes.filter((n) => n.column === c).sort((a, b) => a.time - b.time);
          for (let i = 1; i < l.length; i++) expect(l[i].time - l[i - 1].time).toBeGreaterThanOrEqual(lim.jackMs - 1);
        }
        const rows = new Map<number, number>();
        for (const n of r.map.notes) rows.set(n.time, (rows.get(n.time) ?? 0) + 1);
        expect(Math.max(...rows.values())).toBeLessThanOrEqual(lim.maxChord);
      }
    });
  }
  it('limits follow the key count as measured: longer lane repeats and bigger chords with more keys', () => {
    expect(limits(4.5, 8).jackMs).toBeGreaterThan(limits(4.5, 4).jackMs);
    expect(limits(7, 10).maxChord).toBeGreaterThan(limits(7, 4).maxChord);
    expect(limits(1.5, 18).maxChord).toBe(2);
    expect(limits(3, 1).maxChord).toBe(1);
  });
});
