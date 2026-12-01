import { describe, it, expect } from 'vitest';
import { detectAttacks } from '../src/automap/attacks';
import { generateVibe, laneForPan, panFromRatio, isMono, CENTRE_PAN, VIBE_ATTACKS, type VibeSource } from '../src/automap/vibemapping';
import { vibeTestSong, SR } from '../scripts/bench/vibe-song';
import { writeOsu, parseOsu } from '../src/core/beatmap';

const source = (L: Float32Array, R: Float32Array): VibeSource => {
  const mono = L.map((x, i) => (x + R[i]) / 2);
  return { name: 'mix', attacks: detectAttacks(mono, SR, { left: L, right: R, ...VIBE_ATTACKS }), pcm: mono, rate: SR, left: L, right: R };
};

describe('Vibe Mapping on a test song with known sounds', () => {
  const song = vibeTestSong();
  const src = source(song.L, song.R);
  const run = (keys: number) => generateVibe([src], { keys, holdFromMs: 100 });
  const match = (r: ReturnType<typeof run>, t: { t: number; pan: number }) =>
    r.sounds.filter((s) => Math.abs(s.detected - t.t) <= 8).sort((a, b) => Math.abs(a.pan - t.pan) - Math.abs(b.pan - t.pan))[0];

  it('finds every sound, separates simultaneous sounds by position, and adds few extra', () => {
    const r = run(7);
    for (const t of song.truth) {
      const s = match(r, t);
      expect(s, `${t.what} at ${t.t}`).toBeDefined();
      expect(Math.abs(s.pan - t.pan), `${t.what} at ${t.t}: pan ${s.pan} vs ${t.pan}`).toBeLessThan(0.06);
    }
    const extra = r.sounds.filter((s) => !song.truth.some((t) => Math.abs(s.detected - t.t) <= 8 && Math.abs(s.pan - t.pan) < 0.2));
    expect(extra.length, extra.map((s) => `${s.time}@${s.pan}`).join(' ')).toBeLessThanOrEqual(Math.ceil(song.truth.length * 0.03));
  });

  it('detection error: starts within 6 ms (median 2), sustain ends within 20 ms', () => {
    const r = run(7), errs: number[] = [];
    for (const t of song.truth) {
      const s = match(r, t);
      errs.push(Math.abs(s.detected - t.t));
      if (t.len >= 100 && !t.overlapped) expect(Math.abs(s.detected + s.sustainMs - (t.t + t.len)), `${t.what} at ${t.t} end`).toBeLessThan(20);
    }
    errs.sort((a, b) => a - b);
    expect(errs[errs.length >> 1]).toBeLessThanOrEqual(2);
    expect(errs[errs.length - 1]).toBeLessThanOrEqual(6);
  });

  it('writing error: each note is its sound to the rounded millisecond, lane from its position, hold to its end', () => {
    for (let keys = 1; keys <= 18; keys++) {
      const r = run(keys);
      const written = r.sounds.filter((s) => !s.blockedBy);
      expect(r.map.notes.length).toBe(written.length);
      for (const s of written) {
        const n = r.map.notes.find((x) => x.time === s.time && x.column === s.lane)!;
        expect(n, `${keys}K ${s.time}`).toBeDefined();
        expect(Math.abs(n.time - s.detected)).toBeLessThanOrEqual(0.5);
        expect(n.column).toBe(laneForPan(s.pan, keys));
        if (s.sustainMs >= 100) expect(Math.abs(n.endTime! - (s.detected + s.sustainMs))).toBeLessThanOrEqual(0.5);
        else expect(n.endTime).toBeUndefined();
      }
      expect(parseOsu(writeOsu(r.map)).notes.map((n) => [n.time, n.column, n.endTime])).toEqual(r.map.notes.map((n) => [n.time, n.column, n.endTime]));
    }
  });

  it('simultaneous sounds in different lanes keep their time and length', () => {
    const r = run(4);
    for (const [a, b] of song.together) {
      const sa = match(r, a), sb = match(r, b);
      expect(sa.lane).not.toBe(sb.lane);
      expect(sa.blockedBy).toBeUndefined();
      expect(sb.blockedBy).toBeUndefined();
      expect(Math.abs(sa.time - sb.time)).toBeLessThanOrEqual(6);
    }
  });

  it('a sound in a held lane is listed, not moved, and the hold keeps its length', () => {
    const r = run(4);
    const c = match(r, song.collision);
    expect(c.blockedBy, 'the blocked sound').toBeDefined();
    expect(c.lane).toBe(0);
    const hold = r.map.notes.find((n) => n.time === c.blockedBy!.time && n.column === 0)!;
    expect(Math.abs(hold.endTime! - (song.collisionHold.t + song.collisionHold.len))).toBeLessThan(20);
    expect(r.map.notes.some((n) => Math.abs(n.time - song.collision.t) <= 8)).toBe(false);
  });

  it('says how each end was found', () => {
    const r = run(7);
    for (const t of song.truth.filter((x) => x.len >= 100 && !x.overlapped)) expect(match(r, t).endBy).toBe('level');
    expect(match(r, song.collisionHold).endBy).toBe('level');
  });

  it('the same input always gives the same chart', () => {
    expect(writeOsu(run(6).map)).toBe(writeOsu(run(6).map));
  });
});

describe('Vibe Mapping rules', () => {
  it('fixed centre rule: middle lane, or the lane just left of the centre with an even key count', () => {
    expect(laneForPan(0, 7)).toBe(3);
    expect(laneForPan(0, 4)).toBe(1);
    expect(laneForPan(0, 18)).toBe(8);
    expect(laneForPan(CENTRE_PAN * 1.5, 4)).toBe(2);
    expect(laneForPan(-CENTRE_PAN * 1.5, 4)).toBe(1);
    expect(laneForPan(0, 1)).toBe(0);
    expect(laneForPan(-1, 18)).toBe(0);
    expect(laneForPan(1, 18)).toBe(17);
    expect(panFromRatio(0)).toBe(0);
    expect(panFromRatio(1)).toBe(1);
  });

  it('mono audio: every sound is centred, and the result says so', () => {
    const song = vibeTestSong();
    const mono = song.L.map((x, i) => (x + song.R[i]) / 2);
    expect(isMono(mono, mono)).toBe(true);
    const r = generateVibe([{ name: 'mix', attacks: detectAttacks(mono, SR, VIBE_ATTACKS), pcm: mono, rate: SR }], { keys: 6 });
    expect(r.report.mono).toBe(true);
    expect(r.report.centred).toBe(r.report.sounds);
    expect(new Set(r.map.notes.map((n) => n.column))).toEqual(new Set([2]));
  });
});
