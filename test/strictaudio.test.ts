import { describe, it, expect } from 'vitest';
import { detectAttacks } from '../src/automap/attacks';
import { generateStrict, laneForPan, panFromRatio, isMono, CENTRE_PAN, type StrictSource } from '../src/automap/strictaudio';
import { writeOsu, parseOsu } from '../src/core/beatmap';

const SR = 22050;
let seed = 11;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

/** a tone at a pan position with the equal-power law; steady, with 2 ms edges */
function tone(L: Float32Array, R: Float32Array, t0: number, len: number, f: number, pan: number, amp = 0.3) {
  const th = ((pan + 1) * Math.PI) / 4, gl = Math.cos(th), gr = Math.sin(th);
  const s0 = Math.round((t0 * SR) / 1000), n = Math.round((len * SR) / 1000), edge = 0.002 * SR;
  for (let i = 0; i < n && s0 + i < L.length; i++) {
    const env = Math.min(1, i / edge, (n - i) / (10 * edge));
    const v = amp * env * (Math.sin((2 * Math.PI * f * i) / SR) + 0.3 * Math.sin((4 * Math.PI * f * i) / SR));
    L[s0 + i] += gl * v; R[s0 + i] += gr * v;
  }
}
const source = (L: Float32Array, R: Float32Array): StrictSource => {
  const mono = L.map((x, i) => (x + R[i]) / 2);
  return { name: 'mix', attacks: detectAttacks(mono, SR, { left: L, right: R, detect: 'both', timeFrom: 'band', timePoint: 'slope', requireRise: true }), pcm: mono, rate: SR, left: L, right: R };
};

describe('strict audio: stereo position to lanes', () => {
  // sounds at known times, pans and lengths, with a soft noise floor; times off any grid
  const L = new Float32Array(16 * SR), R = new Float32Array(16 * SR);
  for (let i = 0; i < L.length; i++) { L[i] = 0.002 * (rnd() * 2 - 1); R[i] = 0.002 * (rnd() * 2 - 1); }
  const truth: { t: number; len: number; pan: number }[] = [];
  let t = 300;
  const pans = [-1, -0.6, -0.2, 0.2, 0.6, 1, 0];
  for (let i = 0; t < 15000; i++) {
    const len = i % 3 === 0 ? 400 + Math.round(rnd() * 300) : 60;
    const pan = pans[i % pans.length];
    tone(L, R, t, len, 220 + Math.round(rnd() * 500), pan);
    truth.push({ t, len, pan });
    t += len + 120 + Math.round(rnd() * 137);
  }
  const src = source(L, R);
  // the sounds' span: the detector also finds a few sounds in the noise floor before and after
  const range = { lo: 250, hi: truth[truth.length - 1].t + 10 };

  it('measures each sound\'s stereo position from its own left/right energy', () => {
    const r = generateStrict([src], { keys: 7 });
    let ok = 0;
    for (const x of truth) {
      const s = r.sounds.find((y) => Math.abs(y.time - x.t) <= 5);
      expect(s, `sound at ${x.t}`).toBeDefined();
      if (Math.abs(s!.pan - x.pan) < 0.05) ok++;
    }
    expect(ok).toBe(truth.length);
  });

  it('puts each sound in the lane of its position, at its millisecond, with holds to its end', () => {
    for (const keys of [1, 2, 4, 5, 7, 10, 18]) {
      const r = generateStrict([src], { keys, holdFromMs: 100, range });
      expect(r.collisions.length).toBe(0);
      // every sound is a note; at most 3% more from the noise between them
      expect(r.map.notes.length).toBeGreaterThanOrEqual(truth.length);
      expect(r.map.notes.length).toBeLessThanOrEqual(Math.ceil(truth.length * 1.03));
      for (const x of truth) {
        const n = r.map.notes.find((y) => Math.abs(y.time - x.t) <= 3);
        expect(n, `${keys}K note at ${x.t}`).toBeDefined();
        // a position on the edge between two lanes may measure on either side of it (±0.03)
        const u = ((x.pan + 1) / 2) * keys, onEdge = x.pan !== 0 && Math.abs(u - Math.round(u)) < 0.015 * keys && Math.round(u) > 0 && Math.round(u) < keys;
        if (onEdge) expect([Math.round(u) - 1, Math.round(u)]).toContain(n!.column);
        else expect(n!.column).toBe(laneForPan(x.pan, keys));
        if (x.len >= 100) expect(Math.abs(n!.endTime! - (x.t + x.len))).toBeLessThan(15);
        else expect(n!.endTime).toBeUndefined();
      }
      // the written .osu keeps the same notes
      expect(parseOsu(writeOsu(r.map)).notes.map((n) => [n.time, n.column, n.endTime])).toEqual(r.map.notes.map((n) => [n.time, n.column, n.endTime]));
    }
  });

  it('keeps the attack time to the millisecond: no grid, no lead', () => {
    const r = generateStrict([src], { keys: 4 });
    const errs = truth.map((x) => Math.min(...r.map.notes.map((n) => Math.abs(n.time - x.t)))).sort((a, b) => a - b);
    expect(errs[errs.length >> 1]).toBeLessThanOrEqual(2);
    expect(errs[errs.length - 1]).toBeLessThanOrEqual(4);
  });

  it('centred sounds: the middle lane, or the chosen side of the centre with an even key count', () => {
    expect(laneForPan(0, 7)).toBe(3);
    expect(laneForPan(0, 4)).toBe(1);
    expect(laneForPan(0, 4, 'right')).toBe(2);
    expect(laneForPan(CENTRE_PAN * 1.5, 4)).toBe(2);
    expect(laneForPan(0, 1)).toBe(0);
    expect(laneForPan(-1, 18)).toBe(0);
    expect(laneForPan(1, 18)).toBe(17);
    expect(panFromRatio(0)).toBe(0);
    expect(panFromRatio(1)).toBe(1);
    const r = generateStrict([src], { keys: 4, centre: 'right' });
    for (const x of truth.filter((y) => y.pan === 0)) expect(r.map.notes.find((n) => Math.abs(n.time - x.t) <= 3)!.column).toBe(2);
  });
});

describe('strict audio: collisions and mono', () => {
  it('reports a sound that asks for a held lane instead of moving it or shortening the hold', () => {
    const L = new Float32Array(3 * SR), R = new Float32Array(3 * SR);
    tone(L, R, 200, 1200, 200, -1);       // a long hold, hard left
    tone(L, R, 700, 80, 3000, -1, 0.5);   // a short, higher sound in the same place while it rings
    tone(L, R, 900, 80, 2500, 1, 0.5);    // hard right: free
    const r = generateStrict([source(L, R)], { keys: 4 });
    const hold = r.map.notes.find((n) => n.column === 0)!;
    expect(Math.abs(hold.time - 200)).toBeLessThanOrEqual(3);
    expect(Math.abs(hold.endTime! - 1400)).toBeLessThan(15);
    expect(r.collisions.length).toBe(1);
    expect(Math.abs(r.collisions[0].sound.time - 700)).toBeLessThanOrEqual(3);
    expect(r.collisions[0].sound.lane).toBe(0);
    expect(r.collisions[0].blockedBy.time).toBe(hold.time);
    expect(r.map.notes.filter((n) => n.column === 3).length).toBe(1);
    expect(r.map.notes.length).toBe(2);
  });

  it('mono audio: every sound is centred, and the result says so', () => {
    const L = new Float32Array(3 * SR);
    for (const t of [200, 650, 1300, 2100]) tone(L, L, t, 60, 400, 0);
    const mono = { name: 'mix', attacks: detectAttacks(L, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope', requireRise: true }), pcm: L, rate: SR };
    expect(isMono(L, L)).toBe(true);
    const r = generateStrict([mono], { keys: 6 });
    expect(r.report.mono).toBe(true);
    expect(r.report.centred).toBe(r.report.sounds);
    expect(new Set(r.map.notes.map((n) => n.column))).toEqual(new Set([2]));
  });
});
