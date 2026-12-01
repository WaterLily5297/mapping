import { describe, it, expect } from 'vitest';
import { stemRegions, analyzeStem, stemName, mixEstimate, activityRegions, MID_NAME } from '../src/automap/sources';

const SR = 22050;
let seed = 11;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

/** a pitched part with harmonics between t0 and t1 (s); vibrato in cents makes it voice-like */
function tone(out: Float32Array, t0: number, t1: number, f0: number, amp: number, vibrato = 0, glideEvery = 0) {
  let ph = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(out.length, t1 * SR); i++) {
    const t = i / SR;
    const step = glideEvery ? Math.floor((t - t0) / glideEvery) % 3 : 0;
    const f = f0 * 2 ** ((vibrato * Math.sin(2 * Math.PI * 5.5 * t) + step * 200) / 1200);
    ph += (2 * Math.PI * f) / SR;
    const env = Math.min(1, (t - t0) / 0.05, (t1 - t) / 0.05);
    out[i] += amp * env * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.3 * Math.sin(3 * ph));
  }
}
function drums(out: Float32Array, t0: number, t1: number, bpm = 128) {
  const beat = 60 / bpm;
  for (let t = t0; t < t1; t += beat) {
    const s0 = Math.floor(t * SR);
    for (let i = 0; i < 0.15 * SR && s0 + i < out.length; i++) out[s0 + i] += Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 25) * 0.6;
    const h = Math.floor((t + beat / 2) * SR);
    for (let i = 0; i < 0.06 * SR && h + i < out.length; i++) out[h + i] += noise() * 0.35 * Math.exp(-i / SR * 50);
  }
}

describe('stems', () => {
  it('finds where a stem plays, bridging a breath, with tight edges and high confidence', () => {
    const v = new Float32Array(15 * SR);
    tone(v, 2, 6, 220, 0.3, 30);
    tone(v, 9, 10.5, 260, 0.3, 30);
    tone(v, 10.8, 12, 260, 0.3, 30); // 0.3 s breath: one sung line
    const r = stemRegions(v, SR);
    expect(r).toHaveLength(2);
    expect(Math.abs(r[0].t0 - 2000)).toBeLessThan(60);
    expect(Math.abs(r[0].t1 - 6000)).toBeLessThan(60);
    expect(Math.abs(r[1].t0 - 9000)).toBeLessThan(60);
    expect(Math.abs(r[1].t1 - 12000)).toBeLessThan(60);
    expect(r.every((x) => x.confidence > 0.8 && x.t0Err <= 40 && x.t1Err <= 40)).toBe(true);
  });
  it('lines a late stem up with the mix, and leaves it alone when a steady beat makes the offset unclear', () => {
    // a played part: hits at uneven times (a fill, rests), the stem's file 300 ms late
    const hits = [1, 1.4, 1.65, 2.5, 3.1, 3.2, 4.4, 5, 5.9, 6.2, 7.7, 8.1, 8.3, 9.6, 10.2, 11.5, 12, 12.9];
    const mix = new Float32Array(16 * SR), stem = new Float32Array(16 * SR);
    for (const h of hits) { drums(mix, h, h + 0.1); drums(stem, h + 0.3, h + 0.4); }
    tone(mix, 0, 16, 55, 0.2);
    const a = analyzeStem(mix, stem, SR);
    expect(a.offsetMs).toBe(-300);
    expect(a.ambiguous).toBe(false);
    expect(Math.abs(a.regions[0].t0 - 1000)).toBeLessThan(60);
    // a steady beat: one beat early fits as well, so the stem is taken as it is
    const m2 = new Float32Array(20 * SR), s2 = new Float32Array(20 * SR);
    drums(m2, 1, 19); drums(s2, 1.3, 19);
    expect(analyzeStem(m2, s2, SR).offsetMs).toBe(0);
  });
  it('names stems from their files', () => {
    expect(stemName('Song - Vocals.wav')).toBe('vocals');
    expect(stemName('03_DRUMS.flac')).toBe('drums');
    expect(stemName('bass.ogg')).toBe('bass');
    expect(stemName('Song (Pad).wav')).toBe('pad');
  });
});

describe('levels to regions', () => {
  it('hysteresis, short gaps bridged, short blips dropped', () => {
    const lv = new Float32Array(500).fill(-80);
    lv.fill(-10, 100, 200); lv.fill(-80, 200, 210); lv.fill(-10, 210, 300); lv.fill(-10, 400, 405);
    const r = activityRegions(lv, 10, { on: -30, off: -36, minMs: 200, gapMs: 200, smoothMs: 0, cap: 0.9 });
    expect(r.map((x) => [x.t0, x.t1])).toEqual([[995, 3000]]);
  });
});

describe('mix estimate', () => {
  // 32 s: drums 0–20, bass 6–26, a sung line (vibrato) 10–18, a steady synth 22–30 (a gap between them)
  const mix = new Float32Array(32 * SR);
  drums(mix, 0, 20);
  tone(mix, 6, 26, 55, 0.35);
  tone(mix, 10, 18, 330, 0.25, 40);
  tone(mix, 22, 30, 440, 0.25, 0, 1);
  const est = mixEstimate(mix, SR);
  const of = (s: string) => est.find((x) => x.source === s)?.regions ?? [];
  const near = (rs: { t0: number; t1: number }[], t0: number, t1: number, tol = 1200) => rs.some((r) => Math.abs(r.t0 - t0) < tol && Math.abs(r.t1 - t1) < tol);
  it('finds drums and bass at the scale of sections; a synth\'s note changes are not drums', () => {
    expect(near(of('drums'), 0, 20000)).toBe(true);
    expect(of('drums')).toHaveLength(1);
    expect(near(of('bass'), 6000, 26000)).toBe(true);
    expect(of('bass')).toHaveLength(1);
  });
  it('finds the mid-range parts without claiming which is a voice, with low confidence', () => {
    expect(near(of(MID_NAME), 10000, 18000)).toBe(true);
    expect(near(of(MID_NAME), 22000, 30000)).toBe(true);
    expect(est.map((s) => s.source).sort()).toEqual(['bass', 'drums', 'melody or vocals']);
    expect(est.every((s) => s.regions.every((r) => r.confidence <= 0.6))).toBe(true);
  });
});

describe('MIDI parts', async () => {
  const { parseMidi, writeMidi, midiRegions, gmFamily } = await import('../src/core/midi');
  const bytes = writeMidi(120, [
    { name: 'Lead Vocal', program: 52, notes: [{ beat: 8, len: 1, pitch: 64 }, { beat: 9.5, len: 2, pitch: 67 }, { beat: 24, len: 4, pitch: 65 }] },
    { name: '', program: 33, notes: [{ beat: 0, len: 0.5, pitch: 40 }, { beat: 1, len: 0.5, pitch: 40 }] },
    { name: 'Kit', channel: 9, notes: [{ beat: 4, len: 0.25, pitch: 36 }] },
  ]);
  const f = parseMidi(bytes);
  it('reads parts, names and note times through the tempo', () => {
    expect(f.parts.map((p) => p.name)).toEqual(['Lead Vocal', 'Bass', 'Kit']);
    expect(f.parts[0].notes.map((n) => [n.t0, n.t1])).toEqual([[4000, 4500], [4750, 5750], [12000, 14000]]);
    expect(gmFamily(0, 9)).toBe('Drums');
    expect(f.durationMs).toBe(14000);
  });
  it('joins notes into regions across short rests, moved by an offset', () => {
    expect(midiRegions(f.parts[0]).map((r) => [r.t0, r.t1])).toEqual([[4000, 5750], [12000, 14000]]);
    expect(midiRegions(f.parts[0], { offsetMs: 250, gapMs: 100 }).map((r) => [r.t0, r.t1])).toEqual([[4250, 4750], [5000, 6000], [12250, 14250]]);
  });
  it('refuses what is not MIDI', () => {
    expect(() => parseMidi(new Uint8Array([1, 2, 3]))).toThrow(/not a MIDI file/);
  });
});

describe('annotations: findings, the mapper\'s annotations and chart notes stay apart', async () => {
  const A = await import('../src/tools/annotations');
  const stem = { kind: 'stem', file: 'vocals.wav', offsetMs: 0 } as const;
  const reg = (t0: number, t1: number) => ({ t0, t1, t0Err: 20, t1Err: 20, confidence: 0.9 });
  let set = A.replaceEvents(A.emptySet(), 'stem:vocals.wav', [{ origin: stem, sources: [{ source: 'vocals', regions: [reg(2000, 6000), reg(9000, 12000)] }] }]);
  set = A.replaceEvents(set, 'mix-estimate', [{ origin: { kind: 'mix-estimate' }, sources: [{ source: 'drums', regions: [{ ...reg(0, 20000), confidence: 0.5 }] }] }]);
  const [v1, v2] = set.events.filter((e) => e.source === 'vocals');
  it('accepting copies a finding into an annotation; correcting it leaves the finding alone', () => {
    let s = A.adopt(set, v1.id);
    s = A.adopt(s, v1.id); // twice: still one
    expect(s.annotations).toHaveLength(1);
    const a = s.annotations[0];
    expect(a).toMatchObject({ source: 'vocals', t0: 2000, t1: 6000, from: v1.id, approved: true, edited: false, origin: stem });
    s = A.updateAnnotation(s, a.id, { t0: 2100, source: 'lead vocal' });
    expect(s.annotations[0]).toMatchObject({ t0: 2100, t1: 6000, source: 'lead vocal', edited: true });
    expect(s.events.find((e) => e.id === v1.id)).toEqual(v1);
    // putting it back as found clears "edited"; an end before the start swaps them
    s = A.updateAnnotation(s, a.id, { t0: 2000, source: 'vocals' });
    expect(s.annotations[0].edited).toBe(false);
    expect(A.updateAnnotation(s, a.id, { t1: 1000 }).annotations[0]).toMatchObject({ t0: 1000, t1: 2000 });
    expect(A.eventStatus(s, v1)).toBe('accepted');
    expect(A.eventStatus(s, v2)).toBe('open');
  });
  it('finding again replaces only that origin\'s findings, and keeps rejections and links that still match', () => {
    let s = A.rejectEvent(A.adopt(set, v1.id), v2.id);
    s = A.replaceEvents(s, 'stem:vocals.wav', [{ origin: stem, sources: [{ source: 'vocals', regions: [reg(2000, 6000), reg(9000, 12000), reg(14000, 15000)] }] }]);
    expect(s.events.filter((e) => e.source === 'drums')).toHaveLength(1);
    expect(s.events.filter((e) => e.source === 'vocals')).toHaveLength(3);
    expect(A.eventStatus(s, v1)).toBe('accepted');
    expect(A.eventStatus(s, v2)).toBe('rejected');
    // a finding that is gone drops its rejection; the annotation made from it stays (the mapper's record)
    const gone = A.replaceEvents(s, 'stem:vocals.wav', []);
    expect(gone.rejected).toEqual([]);
    expect(gone.annotations).toHaveLength(1);
  });
  it('hand-added regions, and a saved set read back (malformed entries left out)', () => {
    let s = A.addManual(set, ' guitar ', 30000, 25000);
    expect(s.annotations[0]).toMatchObject({ source: 'guitar', t0: 25000, t1: 30000, origin: { kind: 'manual' }, approved: true });
    s = A.rejectEvent(A.adopt(s, v1.id), v2.id);
    const back = A.parseAnnotations(JSON.parse(JSON.stringify({ ...s, annotations: [...s.annotations, { id: 'x', source: 'bad', t0: 5, t1: 1, origin: { kind: 'manual' } }] })));
    expect(back).toEqual(s);
    expect(A.parseAnnotations(null)).toEqual(A.emptySet());
  });
  it('keeps nothing about lanes: the same records serve 1K and 18K charts', () => {
    expect(JSON.stringify(set)).not.toMatch(/column|keys|lane/i);
  });
});

describe('voice and background separated from the mix', async () => {
  const { separatedRegions } = await import('../src/automap/sources');
  const { parseSeparationLine } = await import('../src/ai/separation');
  // a separated voice: sung 4–9 s and 13–19 s, with a faint leakage of the band (−40 dB) everywhere else
  const voice = new Float32Array(24 * SR), band = new Float32Array(24 * SR);
  tone(voice, 4, 9, 300, 0.3, 40);
  tone(voice, 13, 19, 280, 0.3, 40);
  tone(band, 0, 24, 110, 0.4);
  drums(band, 0, 24);
  const leak = 10 ** (-40 / 20);
  for (let i = 0; i < voice.length; i++) voice[i] += band[i] * leak;
  const mix = voice.map((v, i) => v + band[i]);
  it('finds the sung parts and not the leakage; a stronger leak is held back by the optional gate against the mix', () => {
    const r = separatedRegions(voice, mix, SR);
    expect(r.map((x) => [Math.round(x.t0 / 100) / 10, Math.round(x.t1 / 100) / 10])).toEqual([[4, 9], [13, 19]]);
    expect(r.every((x) => x.confidence <= 0.9 && x.confidence > 0.6)).toBe(true);
    // a leak of −25 dB: the threshold alone (no gate) takes it for singing; a gate of −20 dB against the mix does not
    const loud = voice.map((v, i) => v + band[i] * (10 ** (-25 / 20) - leak));
    const mix2 = loud.map((v, i) => v + band[i]);
    expect(separatedRegions(loud, mix2, SR, { share: -99 }).some((x) => x.t1 - x.t0 > 20000)).toBe(true);
    expect(separatedRegions(loud, mix2, SR, { share: -20 }).map((x) => [Math.round(x.t0 / 100) / 10, Math.round(x.t1 / 100) / 10])).toEqual([[4, 9], [13, 19]]);
  });
  it('reads what separate.py prints', () => {
    expect(parseSeparationLine('SEP-PROGRESS 0.375')).toEqual({ progress: 0.375 });
    expect(parseSeparationLine('SEP-OUTPUT /tmp/x y/out/vocals.flac')).toEqual({ output: { part: 'vocals', path: '/tmp/x y/out/vocals.flac' } });
    expect(parseSeparationLine('SEP-OUTPUT C:\\Temp\\out\\background.flac')).toEqual({ output: { part: 'background', path: 'C:\\Temp\\out\\background.flac' } });
    expect(parseSeparationLine('SEP-INFO {"device": "cpu", "seconds": 12.5}')).toEqual({ info: { device: 'cpu', seconds: 12.5 } });
    expect(parseSeparationLine('Warning: something')).toEqual({});
  });
  it('separated regions are their own origin: separating again replaces them only', async () => {
    const A = await import('../src/tools/annotations');
    const origin = { kind: 'separated', model: 'Demucs htdemucs_ft', part: 'vocals' } as const;
    let s = A.replaceEvents(A.emptySet(), 'separated', [{ origin, sources: [{ source: 'vocals', regions: [{ t0: 4000, t1: 9000, t0Err: 20, t1Err: 20, confidence: 0.8 }] }] }]);
    s = A.replaceEvents(s, 'mix-estimate', [{ origin: { kind: 'mix-estimate' }, sources: [{ source: 'drums', regions: [{ t0: 0, t1: 24000, t0Err: 20, t1Err: 20, confidence: 0.5 }] }] }]);
    expect(A.originText(origin)).toBe('separated from the mix (Demucs htdemucs_ft)');
    expect(A.parseAnnotations(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(A.replaceEvents(s, 'separated', []).events.map((e) => e.source)).toEqual(['drums']);
  });
});
