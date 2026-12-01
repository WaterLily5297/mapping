/**
 * Standard MIDI files (format 0 and 1): the notes of each part, in milliseconds through the file's
 * own tempo map, and where each part plays. Only what the Sources panel needs: note on/off, tempo,
 * track names and programs. Format 0 (one track, many channels) is split by channel; channel 10 is
 * drums.
 */

export interface MidiNote { t0: number; t1: number; pitch: number; velocity: number }
export interface MidiPart {
  /** "Lead Vocal" (the track name), else the General MIDI family ("Bass", "Drums", ...) */
  name: string;
  track: number;
  channel: number;
  program: number;
  notes: MidiNote[];
}
export interface MidiFile { format: number; ppq: number; parts: MidiPart[]; durationMs: number }

const GM_FAMILIES = ['Piano', 'Chromatic percussion', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass', 'Reed', 'Pipe', 'Synth lead', 'Synth pad', 'Synth effects', 'Ethnic', 'Percussive', 'Sound effects'];
export const gmFamily = (program: number, channel: number) => (channel === 9 ? 'Drums' : GM_FAMILIES[Math.max(0, Math.min(15, program >> 3))]);

interface Ev { tick: number; order: number; kind: 'on' | 'off' | 'tempo' | 'name' | 'program'; ch: number; a: number; b: number; text?: string }

export function parseMidi(bytes: Uint8Array): MidiFile {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length < 14 || str(0, 4) !== 'MThd') throw new Error('not a MIDI file');
  const hdrLen = dv.getUint32(4), format = dv.getUint16(8), ntracks = dv.getUint16(10), division = dv.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported');
  const ppq = division;
  let p = 8 + hdrLen;
  const tracks: Ev[][] = [];
  for (let t = 0; t < ntracks && p + 8 <= bytes.length; t++) {
    const id = str(p, 4), len = dv.getUint32(p + 4);
    p += 8;
    const end = Math.min(bytes.length, p + len);
    if (id !== 'MTrk') { p = end; t--; continue; }
    const evs: Ev[] = [];
    let tick = 0, running = 0, order = 0;
    const vlq = () => { let v = 0; for (let i = 0; i < 4 && p < end; i++) { const c = bytes[p++]; v = (v << 7) | (c & 0x7f); if (!(c & 0x80)) break; } return v; };
    while (p < end) {
      tick += vlq();
      let status = bytes[p];
      if (status & 0x80) p++; else status = running;
      if (status === 0xff) {
        const type = bytes[p++], n = vlq();
        if (type === 0x51 && n === 3) evs.push({ tick, order: order++, kind: 'tempo', ch: 0, a: (bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2], b: 0 });
        else if (type === 0x03) evs.push({ tick, order: order++, kind: 'name', ch: -1, a: 0, b: 0, text: new TextDecoder().decode(bytes.subarray(p, p + n)).trim() });
        p += n;
        if (type === 0x2f) break;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) { p += vlq(); continue; }
      running = status;
      const kind = status & 0xf0, ch = status & 0x0f;
      const a = bytes[p++], b = kind === 0xc0 || kind === 0xd0 ? 0 : bytes[p++];
      if (kind === 0x90 && b > 0) evs.push({ tick, order: order++, kind: 'on', ch, a, b });
      else if (kind === 0x80 || (kind === 0x90 && b === 0)) evs.push({ tick, order: order++, kind: 'off', ch, a, b });
      else if (kind === 0xc0) evs.push({ tick, order: order++, kind: 'program', ch, a, b: 0 });
    }
    p = end;
    tracks.push(evs);
  }
  // the tempo map: from every track (format 1 keeps it in the first)
  const tempos = tracks.flat().filter((e) => e.kind === 'tempo').sort((x, y) => x.tick - y.tick);
  const ms = (tick: number) => {
    let t = 0, last = 0, uspq = 500000;
    for (const e of tempos) {
      if (e.tick >= tick) break;
      t += ((e.tick - last) * uspq) / ppq / 1000;
      last = e.tick; uspq = e.a;
    }
    return t + ((tick - last) * uspq) / ppq / 1000;
  };
  const parts: MidiPart[] = [];
  let durationMs = 0;
  tracks.forEach((evs, ti) => {
    const name = evs.find((e) => e.kind === 'name')?.text ?? '';
    const byCh = new Map<number, { program: number; notes: MidiNote[]; open: Map<number, { t: number; v: number }[]> }>();
    const chan = (ch: number) => { let c = byCh.get(ch); if (!c) byCh.set(ch, (c = { program: 0, notes: [], open: new Map() })); return c; };
    for (const e of [...evs].sort((x, y) => x.tick - y.tick || x.order - y.order)) {
      if (e.kind === 'program') chan(e.ch).program = e.a;
      else if (e.kind === 'on') { const c = chan(e.ch); const q = c.open.get(e.a) ?? []; q.push({ t: ms(e.tick), v: e.b }); c.open.set(e.a, q); }
      else if (e.kind === 'off') {
        const c = chan(e.ch), q = c.open.get(e.a);
        const o = q?.shift();
        if (o) { const t1 = ms(e.tick); c.notes.push({ t0: o.t, t1: Math.max(t1, o.t), pitch: e.a, velocity: o.v }); durationMs = Math.max(durationMs, t1); }
      }
    }
    const chans = [...byCh.entries()].filter(([, c]) => c.notes.length);
    for (const [ch, c] of chans) {
      c.notes.sort((x, y) => x.t0 - y.t0);
      const fam = gmFamily(c.program, ch);
      parts.push({ name: name && chans.length === 1 ? name : name ? `${name} (${fam})` : fam, track: ti, channel: ch, program: c.program, notes: c.notes });
    }
  });
  return { format, ppq, parts, durationMs };
}

/**
 * Where a part plays: its notes joined into regions wherever the silence between them is shorter than
 * `gapMs` (default 1.5 s: a rest inside a phrase does not split it). The MIDI is the mapper's own
 * transcription, so the regions are as sure as its timing: confidence 0.9, edges exact, and moved by
 * `offsetMs` when the file starts at a different point than the audio.
 */
export function midiRegions(part: MidiPart, opts: { gapMs?: number; offsetMs?: number } = {}): { t0: number; t1: number; t0Err: number; t1Err: number; confidence: number }[] {
  const gap = opts.gapMs ?? 1500, off = opts.offsetMs ?? 0;
  const out: { t0: number; t1: number }[] = [];
  for (const n of part.notes) {
    const last = out[out.length - 1];
    if (last && n.t0 - last.t1 < gap) last.t1 = Math.max(last.t1, n.t1);
    else out.push({ t0: n.t0, t1: n.t1 });
  }
  return out.map((r) => ({ t0: Math.round(r.t0 + off), t1: Math.round(r.t1 + off), t0Err: 0, t1Err: 0, confidence: 0.9 }));
}

/** note starts as an onset curve (one frame of `frameMs` per step), for lining a MIDI file up with the audio */
export function midiOnsets(file: MidiFile, frameMs: number, lengthFrames: number): Float32Array {
  const out = new Float32Array(lengthFrames);
  for (const p of file.parts) for (const n of p.notes) {
    const i = Math.round(n.t0 / frameMs);
    if (i >= 0 && i < lengthFrames) out[i] += n.velocity / 127;
  }
  return out;
}

/** a small writer for tests and fixtures: format 1, one tempo, tracks of [name, program, channel, notes in beats] */
export function writeMidi(bpm: number, tracks: { name: string; program?: number; channel?: number; notes: { beat: number; len: number; pitch: number }[] }[], ppq = 480): Uint8Array {
  const out: number[] = [];
  const u32 = (v: number) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  const vlq = (v: number, into: number[]) => { const b = [v & 0x7f]; while ((v >>= 7)) b.unshift((v & 0x7f) | 0x80); into.push(...b); };
  out.push(...[0x4d, 0x54, 0x68, 0x64]); u32(6); out.push(0, 1, 0, tracks.length + 1, (ppq >> 8) & 255, ppq & 255);
  const chunk = (data: number[]) => { out.push(...[0x4d, 0x54, 0x72, 0x6b]); u32(data.length); out.push(...data); };
  const us = Math.round(60000000 / bpm);
  chunk([0, 0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255, 0, 0xff, 0x2f, 0]);
  for (const t of tracks) {
    const ch = t.channel ?? 0, d: number[] = [];
    const name = [...new TextEncoder().encode(t.name)];
    d.push(0, 0xff, 0x03); vlq(name.length, d); d.push(...name);
    d.push(0, 0xc0 | ch, t.program ?? 0);
    const evs = t.notes.flatMap((n) => [{ tick: Math.round(n.beat * ppq), on: true, p: n.pitch }, { tick: Math.round((n.beat + n.len) * ppq), on: false, p: n.pitch }])
      .sort((a, b) => a.tick - b.tick || Number(a.on) - Number(b.on));
    let last = 0;
    for (const e of evs) { vlq(e.tick - last, d); last = e.tick; d.push((e.on ? 0x90 : 0x80) | ch, e.p, e.on ? 100 : 0); }
    d.push(0, 0xff, 0x2f, 0);
    chunk(d);
  }
  return Uint8Array.from(out);
}
