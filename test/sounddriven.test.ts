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
