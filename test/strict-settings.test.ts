import { describe, it, expect } from 'vitest';
import { detectAttacks } from '../src/automap/attacks';
import { analyzeAudioProfile } from '../src/automap/audiofeatures';
import { estimateSongCeiling } from '../src/automap/songceiling';
import { generateSoundDriven } from '../src/automap/sounddriven';

// a calm song (soft plucks) whose natural ceiling is low, so a high target goes above it
const SR = 22050;
let seed = 11;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const out = new Float32Array(30 * SR);
for (let t = 300; t < 29500; t += 110 + rnd() * 60) {
  const s0 = Math.round((t * SR) / 1000), f = 220 + rnd() * 500, a = 0.15 + rnd() * 0.25;
  for (let i = 0; i < 0.3 * SR && s0 + i < out.length; i++) out[s0 + i] += a * Math.sin((2 * Math.PI * f * i) / SR) * Math.exp((-i / SR) * 9) * Math.min(1, i / (0.002 * SR));
}
const atk = detectAttacks(out, SR, { detect: 'both', timeFrom: 'band', timePoint: 'slope', sensitivity: 0.7 });
const profile = analyzeAudioProfile(out, SR, { bpm: 120, offset: 0 });

describe('your Target ★ is followed even above the song ceiling (sound-driven)', () => {
  it('does not lower the target to the ceiling while the ceiling is on', () => {
    const keys = 4;
    const ceiling = estimateSongCeiling(profile, 120, keys).recommendedMaxSr;
    const target = Math.min(9, +(ceiling + 1.5).toFixed(2));
    const base = { keys, stars: target, timing: [{ time: 0, beatLength: 500, meter: 4 }], audioProfile: profile };
    const on = generateSoundDriven(atk, { ...base, respectCeiling: true });
    const off = generateSoundDriven(atk, { ...base, respectCeiling: false });
    // with the ceiling on, the chart lands as close to your target as with it off (not at the ceiling)
    expect(Math.abs(on.stars - target)).toBeLessThanOrEqual(Math.max(0.1, Math.abs(off.stars - target)) + 1e-9);
    if (off.stars > ceiling + 0.3) expect(on.stars).toBeGreaterThan(ceiling + 0.3);
  });
});
