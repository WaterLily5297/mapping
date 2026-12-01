import { describe, it, expect } from 'vitest';
import { buildMusicMap, type PartInput } from '../src/automap/musicmap';
import { generateFromMusic, musicEvents, bands } from '../src/automap/musicchart';
import { SYNC_LEAD_MS, LIMIT_SHARE, limits } from '../src/automap/sounddriven';
import { getKeys } from '../src/core/beatmap';

const SR = 22050, LEN = 24, BEAT = 0.5;
let seed = 31;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const hzOf = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
const buf = () => new Float32Array(LEN * SR);
function tone(out: Float32Array, t0: number, dur: number, midi: number, o: { amp?: number; attack?: number; decay?: number; harm?: number[]; vib?: number } = {}) {
  const amp = o.amp ?? 0.25, harm = o.harm ?? [1, 0.5, 0.3, 0.2], s0 = Math.round(t0 * SR), n = Math.round(dur * SR);
  let ph = 0;
  for (let i = 0; i < n && s0 + i < out.length; i++) {
    const t = i / SR;
    ph += (2 * Math.PI * hzOf(midi) * Math.pow(2, ((o.vib ?? 0) * Math.sin(2 * Math.PI * 5.5 * t)) / 1200)) / SR;
    let v = 0;
    harm.forEach((w, h) => { v += w * Math.sin((h + 1) * ph); });
    out[s0 + i] += v * amp * Math.min(1, (t * 1000) / (o.attack ?? 5)) * Math.pow(10, (-(o.decay ?? 2) * t) / 20) * Math.min(1, ((n - i) / SR) * 100);
  }
}
const kick = (o: Float32Array, t: number, a: number) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.2 * SR; i++) o[s0 + i] += a * Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 18); };
const snare = (o: Float32Array, t: number, a: number) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.15 * SR; i++) o[s0 + i] += a * (0.7 * noise() + 0.3 * Math.sin(2 * Math.PI * 190 * i / SR)) * Math.exp(-i / SR * 25); };
// a hat: noise high-passed (second difference), short
const hat = (o: Float32Array, t: number, a: number) => { const s0 = Math.round(t * SR); let p1 = 0, p2 = 0; for (let i = 0; i < 0.04 * SR; i++) { const x = noise(); o[s0 + i] += a * 0.5 * (x - 2 * p1 + p2) * Math.exp(-i / SR * 90); p2 = p1; p1 = x; } };

const drums = buf(), bass = buf(), vocal = buf(), synth = buf(), piano = buf();
const truthHits: { t: number; kind: string }[] = [];
for (let b = 0; b < LEN / BEAT; b++) {
  const t = b * BEAT, loud = t >= 16 ? 1.3 : 1;
  if (b % 2 === 0) { kick(drums, t, 0.6 * loud); truthHits.push({ t, kind: 'kick' }); } else { snare(drums, t, 0.4 * loud); truthHits.push({ t, kind: 'snare' }); }
  hat(drums, t + BEAT / 2, 0.25 * loud); truthHits.push({ t: t + BEAT / 2, kind: 'hat' });
  tone(bass, t, BEAT * 0.9, [36, 36, 43, 41][Math.floor(b / 4) % 4], { amp: 0.3, harm: [1, 0.4, 0.1], decay: 3 });
}
// the voice: a phrase with steps, a leap (+7) and a sustained, vibrato note
const vocalNotes: [number, number, number][] = [];
const sing = (t: number, d: number, m: number) => { tone(vocal, t, d, m, { amp: 0.22, attack: 15, vib: 30, harm: [1, 0.6, 0.4, 0.25, 0.15] }); vocalNotes.push([t, d, m]); };
for (const base of [0.25, 4.25]) { sing(base, 0.45, 64); sing(base + 0.5, 0.45, 65); sing(base + 1, 0.45, 67); sing(base + 1.5, 0.9, 74); sing(base + 2.5, 1.2, 72); }
// call and response: voice 8-10 and 12-14, the synth answers 10-12 and 14-16
for (const base of [8, 12]) { sing(base, 0.45, 69); sing(base + 0.5, 0.45, 71); sing(base + 1, 0.8, 72); }
for (const base of [10, 14]) for (const [k, m] of [[0, 76], [0.5, 74], [1, 72]] as const) tone(synth, base + k, 0.45, m, { amp: 0.2, attack: 8, harm: [1, 0.7, 0.5, 0.4, 0.3, 0.2], decay: 1 });
// chorus: the voice rises while the synth falls (a counter-melody); piano chords every two beats
const up = [64, 65, 67, 69, 71, 72, 74, 76], down = [79, 77, 76, 74, 72, 71, 69, 67];
for (let k = 0; k < 16; k++) { sing(16 + k * 0.5, 0.45, up[k % 8]); tone(synth, 16 + k * 0.5 + 0.02, 0.45, down[k % 8], { amp: 0.16, attack: 8, harm: [1, 0.7, 0.5, 0.4, 0.3, 0.2], decay: 1 }); }
for (let k = 0; k < 8; k++) for (const m of [48, 52, 55]) tone(piano, 16 + k, 0.9, m + (k % 2 ? 5 : 0), { amp: 0.15, attack: 2, decay: 18, harm: [1, 0.5, 0.3, 0.2, 0.1] });

const parts: PartInput[] = [
  { instrument: 'drums', pcm: drums, rate: SR, source: 'separated' },
  { instrument: 'bass', pcm: bass, rate: SR, source: 'separated' },
  { instrument: 'vocal', pcm: vocal, rate: SR, source: 'separated' },
  { instrument: 'synth', pcm: synth, rate: SR, source: 'separated' },
  { instrument: 'piano', pcm: piano, rate: SR, source: 'separated' },
];
const m = buildMusicMap(parts);
const part = (i: string) => m.parts.find((p) => p.instrument === i)!;

describe('instruments, timbre and melody from separated parts', () => {
  it('drum hits: kick, snare and hats told apart', () => {
    const d = part('drums').sounds;
    let right = 0;
    for (const h of truthHits) { const s = d.find((x) => Math.abs(x.time - h.t * 1000) <= 20); if (s?.drum === h.kind) right++; }
    // the classifier was fitted on real kits (MDB Drums; checked on held-out real tracks in
    // drum-bench): these rendered test drums are only a sanity check
    expect(right / truthHits.length).toBeGreaterThan(0.7);
  });
  it('the voice\'s notes: at their start (20 ms), with their pitch, leaps and sustained notes', () => {
    const notes = part('vocal').notes;
    let hit = 0;
    for (const [t, , mm] of vocalNotes) if (notes.some((n) => Math.abs(n.t0 - t * 1000) <= 20 && Math.round(n.midi) === mm)) hit++;
    expect(hit / vocalNotes.length).toBeGreaterThan(0.9);
    const leap = notes.find((n) => Math.abs(n.t0 - 1750) <= 20);
    expect(leap?.kind).toBe('leap');
    expect(notes.find((n) => Math.abs(n.t0 - 2750) <= 20)?.sustained).toBe(true);
  });
  it('timbre: the piano hard and fading, the voice with vibrato; the piano\'s chords counted', () => {
    const pn = part('piano').sounds.filter((s) => s.time >= 16000);
    expect(pn.length).toBeGreaterThan(5);
    expect(pn.every((s) => s.timbre.hardness > 0.5)).toBe(true);
    expect(pn.filter((s) => s.polyphony >= 3).length / pn.length).toBeGreaterThan(0.6);
    const vs = part('vocal').notes.filter((n) => n.sustained);
    expect(vs.every((n) => n.vibratoCents > 10)).toBe(true);
  });
  it('filters separated bleed during a loud part and retains a quiet exposed note', () => {
    const lead = new Float32Array(3 * SR), quiet = new Float32Array(3 * SR);
    tone(lead, 0.25, 1.8, 64);
    tone(quiet, 0.5, 0.5, 71, { amp: 0.001 });
    tone(quiet, 2.4, 0.4, 69, { amp: 0.001 });
    const result = buildMusicMap([
      { instrument: 'guitar', pcm: lead, rate: SR, source: 'separated' },
      { instrument: 'piano', pcm: quiet, rate: SR, source: 'separated' },
    ]);
    const tracked = result.parts.find((p) => p.instrument === 'piano')!;
    expect(tracked.sounds.every((s) => s.time > 2000)).toBe(true);
    expect(tracked.notes).toHaveLength(1);
    expect(Math.round(tracked.notes[0].midi)).toBe(69);
  });
  it('roles: the voice leads, the synth answers (8-16 s), then plays a counter-melody (16-24 s); tension rises in the chorus', () => {
    const at = (t: number) => m.windows.find((w) => w.t0 === t)!;
    expect(at(2000).main).toBe('vocal');
    expect(at(10000).relation).toBe('call-response');
    expect(at(18000).main).toBe('vocal');
    expect(at(18000).second).toBe('synth');
    expect(at(18000).relation).toBe('counter');
    const mean = (a: number, b: number) => { const v = m.tension.values.slice(a / 500, b / 500); return v.reduce((s, x) => s + x, 0) / v.length; };
    expect(mean(17000, 23000)).toBeGreaterThan(mean(1000, 7000) + 0.15);
  });
});

describe('the chart from the music', () => {
  it('bands: low register left, the main line widest', () => {
    const b = bands(['main', 'bass', 'drums'], 7);
    expect(b.get('bass')!.lo).toBe(0);
    expect(b.get('main')!.hi).toBe(6);
    expect(b.get('main')!.hi - b.get('main')!.lo).toBeGreaterThanOrEqual(3);
    expect(bands(['main', 'bass'], 3).get('main')).toEqual({ lo: 0, hi: 2 });
  });
  const r = generateFromMusic(m, { keys: 7, stars: 3.5 });
  const ns = r.map.notes;
  const at = (ms: number) => ns.filter((n) => Math.abs(n.time - (ms + SYNC_LEAD_MS)) <= 3);
  it('timing: every note on a sound or note start of a part, to the millisecond', () => {
    const starts = m.parts.flatMap((p) => [...p.sounds.map((s) => s.time), ...p.notes.map((n) => n.t0)]);
    expect(ns.every((n) => starts.some((t) => Math.abs(t + SYNC_LEAD_MS - n.time) <= 2))).toBe(true);
  });
  it('leaves weak pitch-only fragments out of the chart and keeps the acoustic timing', () => {
    const vocal = part('vocal'), onset = vocal.notes.find((n) => n.articulated)!;
    const ghost = { ...onset, t0: 1137, t1: 1197, midi: 48, interval: -12, kind: 'leap' as const, clarity: 0.79, articulated: false };
    const noisy = { ...m, parts: m.parts.map((p) => p === vocal ? { ...p, notes: [...p.notes, ghost] } : p) };
    expect(musicEvents(noisy).some((event) => event.t === ghost.t0)).toBe(false);
    expect(generateFromMusic(noisy, { keys: 7, stars: 3.5 }).map.notes).toEqual(ns);
    expect(ns.some((note) => note.time === onset.t0 + SYNC_LEAD_MS)).toBe(true);
  });
  it('the melody\'s contour: direction kept, leaps jump, sustained notes are holds that end with the note', () => {
    expect(r.report.melodyDirectionKept / r.report.melodySteps).toBeGreaterThan(0.85);
    expect(r.report.leaps).toBeGreaterThan(0);
    expect(r.report.leapsJumped / r.report.leaps).toBeGreaterThan(0.7);
    const sus = at(2750).find((n) => n.endTime !== undefined);
    expect(sus).toBeDefined();
    expect(Math.abs(sus!.endTime! - (2750 + 1200 + SYNC_LEAD_MS))).toBeLessThan(80);
  });
  it('learned lanes preserve the fixed timing, hold releases and contour at 4K and 7K', () => {
    const timing = (chart: ReturnType<typeof generateFromMusic>) => chart.map.notes.map((n) => [n.time, n.endTime ?? -1])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const keys of [4, 7]) {
      const plain = generateFromMusic(m, { keys, stars: 3.5, learnedLanes: false });
      const trained = generateFromMusic(m, { keys, stars: 3.5, learnedLanes: true });
      expect(timing(trained)).toEqual(timing(plain));
      expect(trained.report.laneArrangement?.pitchLinks).toBeGreaterThan(0);
      expect(trained.report.laneArrangement?.violations).toBe(0);
    }
  });
  it('lanes by role: the bass left, the voice right of it; chords where parts play together', () => {
    const bassNotes = ns.filter((n) => m.parts.find((p) => p.instrument === 'bass')!.notes.some((x) => Math.abs(x.t0 + SYNC_LEAD_MS - n.time) <= 2) && !part('vocal').notes.some((x) => Math.abs(x.t0 + SYNC_LEAD_MS - n.time) <= 2) && !part('drums').sounds.some((x) => Math.abs(x.time + SYNC_LEAD_MS - n.time) <= 2));
    if (bassNotes.length) expect(bassNotes.every((n) => n.column <= 2)).toBe(true);
    expect(r.report.chords).toBeGreaterThan(5);
    expect(r.report.byRole.main).toBeGreaterThan(r.report.byRole.accompaniment ?? 0);
  });
  for (let keys = 1; keys <= 18; keys++) {
    it(`${keys}K: valid, within the measured limits`, () => {
      const rr = generateFromMusic(m, { keys, stars: 3 });
      const lim = limits(3, keys);
      expect(getKeys(rr.map)).toBe(keys);
      expect(rr.map.notes.length).toBeGreaterThan(20);
      expect(rr.map.notes.every((n) => n.column >= 0 && n.column < keys)).toBe(true);
      for (let c = 0; c < keys; c++) { const l = rr.map.notes.filter((n) => n.column === c).sort((a, b) => a.time - b.time); for (let i = 1; i < l.length; i++) expect(l[i].time - l[i - 1].time).toBeGreaterThanOrEqual(lim.jackMs - 1); }
      const rows = new Map<number, number>();
      for (const n of rr.map.notes) rows.set(n.time, (rows.get(n.time) ?? 0) + 1);
      expect(Math.max(...rows.values())).toBeLessThanOrEqual(lim.maxChord);
      const rowGap = Math.round(lim.rowMs / LIMIT_SHARE), maxNotes = Math.ceil(1000 / rowGap) + lim.maxChord - 1;
      const times = [...rows.keys()];
      for (const t of times) {
        expect(times.every((next) => next <= t + 8 || next >= t + rowGap)).toBe(true);
        expect(rr.map.notes.filter((n) => n.time >= t && n.time < t + 1000).length).toBeLessThanOrEqual(maxNotes);
      }
    });
  }
});

describe('the mix alone', () => {
  const mix = buf();
  for (const p of parts) for (let i = 0; i < mix.length; i++) mix[i] += p.pcm[i];
  const mm = buildMusicMap([{ instrument: 'other', pcm: mix, rate: SR, source: 'mix-guess' }]);
  it('sorts its sounds into likely instruments (a guess) and still makes a chart', () => {
    expect(mm.guessed).toBe(true);
    const kinds = mm.parts.map((p) => p.instrument);
    expect(kinds).toContain('drums');
    expect(mm.parts.some((p) => p.notes.length > 10)).toBe(true);
    const r = generateFromMusic(mm, { keys: 4, stars: 3 });
    expect(r.map.notes.length).toBeGreaterThan(20);
  });
});
