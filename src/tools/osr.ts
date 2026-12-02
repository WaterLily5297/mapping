/**
 * osu! replay files (.osr), for comparing how a chart was played in Design & Replay. Only what the
 * mania heatmap needs: the header (mode, player, beatmap hash, judgement counts, mods) and the key
 * presses. The replay data is LZMA-compressed; LZMA-JS (MIT) decodes it.
 *
 * Mania frames are "w|x|y|z": w ms since the previous frame, x the pressed lanes as bits.
 */
import type { KeyEvent } from './judge';
import lzmaSource from 'lzma/src/lzma-d-min.js?raw';

export interface Replay {
  mode: number;
  version: number;
  beatmapHash: string;
  player: string;
  counts: { c300: number; c100: number; c50: number; geki: number; katu: number; miss: number };
  score: number;
  mods: number;
  /** key presses and releases (ms on the song's clock) */
  events: KeyEvent[];
}

let lzma: { decompress(data: Uint8Array | number[]): string | Uint8Array | number[] } | null = null;
/** the decoder runs as a classic script; give it an object to attach to */
export function lzmaDecoder() {
  if (!lzma) {
    // Vite gives the file's text; Node runners (tsx, the esbuild CLI bundle) load the same import as a
    // CommonJS module whose exports already hold the decoder
    const src = lzmaSource as unknown;
    if (typeof src === 'string') {
      const holder: Record<string, unknown> = {};
      new Function(src).call(holder);
      lzma = holder.LZMA as typeof lzma;
    } else if (src && typeof (src as { LZMA?: unknown }).LZMA === 'object') {
      lzma = (src as { LZMA: typeof lzma }).LZMA;
    }
    if (!lzma) throw new Error('LZMA decoder is not available in this runtime');
  }
  return lzma!;
}

export function parseOsr(bytes: Uint8Array, keys: number): Replay {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  const u8 = () => bytes[p++];
  const i16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const i32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const i64 = () => { p += 8; };
  const str = () => {
    const flag = u8();
    if (flag === 0) return '';
    if (flag !== 0x0b) throw new Error('not an osu! replay (bad string)');
    let len = 0, shift = 0, b;
    do { b = u8(); len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    const s = new TextDecoder().decode(bytes.subarray(p, p + len));
    p += len;
    return s;
  };
  if (bytes.length < 40) throw new Error('not an osu! replay');
  const mode = u8(), version = i32(), beatmapHash = str(), player = str();
  str(); // replay hash
  const c300 = i16(), c100 = i16(), c50 = i16(), geki = i16(), katu = i16(), miss = i16();
  const score = i32();
  i16(); u8();
  const mods = i32();
  str(); // life bar
  i64();
  const len = i32();
  const data = bytes.subarray(p, p + len);
  if (mode !== 3) throw new Error(`this replay is not osu!mania (mode ${mode})`);
  const raw = lzmaDecoder().decompress(data);
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(Uint8Array.from(raw as ArrayLike<number>));
  const events: KeyEvent[] = [];
  let t = 0, prev = 0;
  for (const frame of text.split(',')) {
    const [w, x] = frame.split('|');
    const dt = Number(w), bits = Math.round(Number(x));
    if (!Number.isFinite(dt) || dt === -12345) continue;
    t += dt;
    for (let lane = 0; lane < keys; lane++) {
      const now = (bits >> lane) & 1, was = (prev >> lane) & 1;
      if (now !== was) events.push({ time: t, lane, down: now === 1 });
    }
    prev = bits;
  }
  return { mode, version, beatmapHash, player, counts: { c300, c100, c50, geki, katu, miss }, score, mods, events };
}
