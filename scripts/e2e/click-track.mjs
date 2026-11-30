/**
 * A test song: kick on every beat, hats between; BPM_A until CHANGE seconds, then BPM_B from the
 * next beat. Used by the browser tests and the Windows CI smoke test.
 *   node scripts/e2e/click-track.mjs out.wav [seconds]
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SR = 22050, BPM_A = 140, BPM_B = 175, CHANGE = 45, FIRST = 0.3;

/** the WAV bytes and the time of the first beat at the second tempo (ms) */
export function clickTrack(seconds = 90) {
  const n = seconds * SR, pcm = new Float32Array(n);
  let t = FIRST, seed = 7, boundary = 0;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  while (t < seconds - 0.3) {
    if (t >= CHANGE && !boundary) boundary = t;
    const beat = 60 / (t < CHANGE ? BPM_A : BPM_B), s0 = Math.floor(t * SR);
    for (let i = 0; i < 0.25 * SR && s0 + i < n; i++) pcm[s0 + i] += Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 25) * 0.8;
    const h = Math.floor((t + beat / 2) * SR);
    for (let i = 0; i < 0.04 * SR && h + i < n; i++) pcm[h + i] += noise() * 0.25 * Math.exp(-i / SR * 80);
    t += beat;
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(pcm[i] * 20000))), 44 + i * 2);
  return { wav: buf, boundaryMs: Math.round(boundary * 1000) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [out, secs] = process.argv.slice(2);
  if (!out) { console.error('usage: click-track.mjs out.wav [seconds]'); process.exit(1); }
  const { wav, boundaryMs } = clickTrack(Number(secs) || 90);
  writeFileSync(out, wav);
  console.log(`${out}: ${BPM_A} BPM, ${BPM_B} BPM from ${boundaryMs} ms`);
}
