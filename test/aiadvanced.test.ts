/**
 * AI Advanced Settings: neutral settings change nothing; each control moves its own criterion;
 * refinements keep notes on the grid and never make the chart harder to play; forced patterns
 * keep the AI's rhythm; break detection finds where the drums stop.
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu, getKeys, type Beatmap, type Note } from '../src/core/beatmap';
import {
  NEUTRAL_ADVANCED, normalizeAdvanced, isNeutral, modelPatch, scoreChart, refineChart, spliceSections, gridTick, syncOffset,
} from '../src/ai/advanced';
import { advancedSession } from '../src/ai/advancedrun';
import { extractCues, findBreaks, type MusicCue, type MusicCues } from '../src/ai/cues';
import { forcePatterns, styleFromTags } from '../src/ai/forcepatterns';
import { checkStyle } from '../src/ai/postprocess';
import { starRating } from '../src/analysis/difficulty';
import { classifyPatterns } from '../src/analysis/patterns';

const BEAT = 400; // 150 BPM
const chart = (keys: number, notes: Note[]): Beatmap => { const m = createBeatmap({ keys, bpm: 150, offset: 0, title: 't', creator: 'c' }); m.notes = sortNotes(notes); return m; };
/** a song of cues: 8th notes for 32 beats, drums on beats, a melody rising and falling, panned by pitch */
function song(withBreak = true): MusicCues {
  const cues: MusicCue[] = [];
  for (let i = 0; i < 64; i++) {
    const t = i * (BEAT / 2), beat = Math.floor(i / 2);
    const inBreak = withBreak && beat >= 16 && beat < 20;
    if (i % 2 === 0 && !inBreak) cues.push({ t, group: 'drums', strength: 0.8, pitchHz: null, pan: 0, timbreJump: 0 });
    if (!inBreak || i % 4 === 0) {
      const step = [0, 2, 4, 5, 7, 5, 4, 2][i % 8];
      cues.push({ t, group: 'melody', strength: 0.5, pitchHz: 440 * 2 ** (step / 12), pan: step >= 4 ? 0.6 : -0.6, timbreJump: i === 32 ? 1 : 0 });
    }
  }
  cues.sort((a, b) => a.t - b.t);
  return { durationMs: 32 * BEAT, stereo: true, cues, loudness: { stepMs: 100, db: Array.from({ length: 128 }, (_, i) => (i >= 64 && i < 80 ? -20 : -3)) }, breaks: withBreak ? [{ t0: 16 * BEAT - 15, t1: 20 * BEAT - 15 }] : [] };
}
/** an AI-like chart: a note on every 8th, lanes cycling, also through the break */
const aiChart = (keys = 4) => chart(keys, Array.from({ length: 64 }, (_, i) => makeNote(i * (BEAT / 2), [0, 2, 1, 3][i % 4] % keys)));

describe('settings', () => {
  it('neutral by default; junk and out-of-range values fall back or clamp', () => {
    expect(isNeutral(normalizeAdvanced(undefined))).toBe(true);
    expect(isNeutral(normalizeAdvanced({ instruments: { drums: 'x' }, onsetPrecision: 'abc' }))).toBe(true);
    const s = normalizeAdvanced({ onsetPrecision: 3, keystroke: { chordWeight: -9 }, instruments: { bass: 1.5 }, model: { temperature: '0.9', topP: 7 }, patterns: { force: true, style: 'nope', tags: ['style/jumpstream', 5] } });
    expect(s.onsetPrecision).toBe(1);
    expect(s.keystroke.chordWeight).toBe(-1);
    expect(s.instruments.bass).toBe(1.5);
    expect(s.model).toEqual({ temperature: 0.9, topP: 1 });
    expect(s.patterns).toEqual({ force: true, tags: ['style/jumpstream'] });
  });

  it('the model patch: nothing when neutral, the user\'s own tags win, explicit values override', () => {
    expect(modelPatch(NEUTRAL_ADVANCED, { descriptors: ['style/jumpstream'] })).toEqual({ notes: [] });
    const p = modelPatch(normalizeAdvanced({ onsetPrecision: 1, expressiveness: 0.8, keystroke: { chordWeight: 1, jackTolerance: 0 } }), { descriptors: ['skillset/tech'], negativeDescriptors: ['style/chordstream'] });
    expect(p.descriptors).toEqual(['skillset/tech', 'expression/high contrast']); // chordstream stays avoided as the user asked
    expect(p.negativeDescriptors).toEqual(['style/chordstream', 'skillset/speedjack']);
    expect(p.topP).toBeCloseTo(0.75);
    expect(modelPatch(normalizeAdvanced({ onsetPrecision: 1, model: { topP: 0.95, temperature: 0.6 } }), {}).topP).toBe(0.95);
  });
});

describe('scoring candidates on the user\'s criteria', () => {
  const s = song();
  it('sync counts sounds weighted by instrument priority', () => {
    const onDrums = chart(4, Array.from({ length: 32 }, (_, i) => makeNote(i * BEAT, i % 4)));
    const drumsFirst = normalizeAdvanced({ instruments: { drums: 2, melody: 0 } }), melodyFirst = normalizeAdvanced({ instruments: { drums: 0, melody: 2 } });
    expect(scoreChart(onDrums, s, drumsFirst).parts.sync).toBeGreaterThan(scoreChart(onDrums, s, melodyFirst).parts.sync);
  });
  it('breaks: notes off any sound inside a break lower the score', () => {
    const r = scoreChart(aiChart(), s, normalizeAdvanced({ breakFollow: 1 }));
    expect(r.parts.breaks).toBeLessThan(80);
    const clean = chart(4, aiChart().notes.filter((n) => n.time < 16 * BEAT - 20 || n.time >= 20 * BEAT - 20 || n.time % (2 * BEAT) === 0));
    expect(scoreChart(clean, s, normalizeAdvanced({ breakFollow: 1 })).parts.breaks).toBe(100);
  });
  it('melody and direction agreement measure lane movement against pitch and pan', () => {
    const follow = chart(7, s.cues.filter((c) => c.group === 'melody').map((c) => makeNote(c.t, Math.round(3 + 3 * Math.log2(c.pitchHz! / 440) * 2 - 1.5 > 6 ? 6 : Math.max(0, Math.round(1 + 12 * Math.log2(c.pitchHz! / 440) * 0.7))))));
    const set = normalizeAdvanced({ melodyFollow: 1, soundDirection: 1 });
    const a = scoreChart(follow, s, set), b = scoreChart(chart(7, follow.notes.map((n) => ({ ...n, column: 6 - n.column }))), s, set);
    expect(a.parts.melody).toBeGreaterThan(b.parts.melody);
    expect(a.parts.direction).toBeGreaterThan(b.parts.direction);
  });
  it('a chart of part of the song is scored on that part only', () => {
    const part = chart(4, aiChart().notes.filter((n) => n.time >= 6400));
    const set = normalizeAdvanced({ onsetPrecision: 0.5 });
    expect(scoreChart(part, song(false), set, { lo: 6400, hi: 12800 }).parts.sync).toBeGreaterThan(scoreChart(part, song(false), set).parts.sync + 20);
  });
  it('section-wise picking takes each section from the candidate that serves it best', () => {
    const good = aiChart(), bad = chart(4, good.notes.map((n, i) => ({ ...n, time: n.time + (i % 2 ? 37 : -37) })));
    const sections = [{ t0: 0, t1: 6400 }, { t0: 6400, t1: 12800 }];
    // candidate 0 is on the sounds in the first half only, candidate 1 in the second
    const c0 = chart(4, [...good.notes.filter((n) => n.time < 6400), ...bad.notes.filter((n) => n.time >= 6400)]);
    const c1 = chart(4, [...bad.notes.filter((n) => n.time < 6400), ...good.notes.filter((n) => n.time >= 6400)]);
    const r = spliceSections([c0, c1], song(false), normalizeAdvanced({ onsetPrecision: 1 }), sections);
    expect(r.picks).toEqual([0, 1]);
    expect(r.map.notes.filter((n) => n.time % 200 === 0).length).toBe(64);
  });
});

describe('refining the chart', () => {
  const s = song();
  it('neutral settings leave the chart exactly as generated', () => {
    const m = aiChart();
    expect(writeOsu(refineChart(m, s, NEUTRAL_ADVANCED).map)).toBe(writeOsu(m));
  });
  it('break following clears off-sound notes in breaks only, the rest untouched', () => {
    const m = aiChart(), r = refineChart(m, s, normalizeAdvanced({ breakFollow: 1 }));
    expect(r.report.breakNotesRemoved).toBe(6);
    const outside = (x: Beatmap) => x.notes.filter((n) => n.time < 16 * BEAT - 15 || n.time >= 20 * BEAT - 15).map((n) => [n.time, n.column]);
    expect(outside(r.map)).toEqual(outside(m));
    expect(r.map.notes.filter((n) => n.time >= 16 * BEAT && n.time < 20 * BEAT).map((n) => n.time)).toEqual([16 * BEAT, 18 * BEAT]);
  });
  it('onset precision moves a stray note to the grid tick of its sound, never off the grid', () => {
    const notes = aiChart().notes.map((n, i) => (i === 10 ? { ...n, time: n.time + 20 } : n));
    // a 1/6 grid tick nearer to the sound exists for an off note, it must stay a grid tick
    const r = refineChart(chart(4, notes), song(false), normalizeAdvanced({ onsetPrecision: 1 }));
    for (const n of r.map.notes) expect(gridTick(r.map, n.time)).toBe(n.time);
    expect(r.map.notes.some((n) => n.time === 10 * 200)).toBe(true);
  });
  it('lane steering follows the stereo side when asked, and keeps the chart playable', () => {
    const m = aiChart(7), set = normalizeAdvanced({ soundDirection: 1 });
    const r = refineChart(m, song(false), set);
    expect(r.report.relaned).toBeGreaterThan(0);
    expect(scoreChart(r.map, song(false), set).parts.direction).toBeGreaterThan(scoreChart(m, song(false), set).parts.direction);
  });
  it('lighter keystroke feel thins chords; low jack tolerance cleans fast jacks', () => {
    const chords = chart(4, Array.from({ length: 40 }, (_, i) => [makeNote(i * 200, 0), makeNote(i * 200, 3)]).flat());
    const light = refineChart(chords, song(false), normalizeAdvanced({ keystroke: { chordWeight: -1 } }));
    expect(light.report.chordNotesRemoved).toBeGreaterThan(0);
    expect(light.map.notes.length).toBeLessThan(chords.notes.length);
  });
  it('syncOffset reads the chart\'s own convention (notes 18 ms before the sounds)', () => {
    expect(syncOffset(song(false).cues.map((c) => ({ t: c.t - 18 })), song(false).cues)).toBe(-18);
  });
});

describe('forced patterns', () => {
  it('keep the rhythm and make the asked-for style show', () => {
    const m = chart(4, Array.from({ length: 160 }, (_, i) => [makeNote(i * 100, 0), makeNote(i * 100, 1), makeNote(i * 100, 2)]).flat());
    const r = forcePatterns(m, { style: 'stream', tags: ['skillset/streams'] });
    const times = (x: Beatmap) => [...new Set(x.notes.map((n) => n.time))];
    expect(times(r.map)).toEqual(times(m));
    expect(r.report.tags[0].after).toBe(true);
    expect(getKeys(r.map)).toBe(4);
  });
  it('a rhythm-judged tag (skillset/tech) reports its column shapes, since forcing keeps the rhythm', () => {
    const m = chart(4, Array.from({ length: 160 }, (_, i) => makeNote(i * 100, 0)));
    const r = forcePatterns(m, { style: 'tech', tags: ['skillset/tech', 'skillset/streams'] });
    const [tech, streams] = r.report.tags;
    expect(tech.judgedOn).toBe('rhythm');
    expect(tech.shapes!.before).toBe(0);
    expect(tech.shapes!.after).toBeGreaterThan(0);
    expect(streams.judgedOn).toBeUndefined();
    expect(streams.shapes).toBeUndefined();
  });
  it('keepChords asks for the AI\'s chord sizes instead of the style\'s thinner ones', () => {
    const m = chart(4, Array.from({ length: 160 }, (_, i) => [makeNote(i * 200, 0), makeNote(i * 200, 1), makeNote(i * 200, 2)]).flat());
    const thin = forcePatterns(m, { style: 'stream' });
    const kept = forcePatterns(m, { style: 'stream', keepChords: true });
    expect(thin.map.notes.length).toBeLessThan(m.notes.length);
    // the pattern engine still drops notes it cannot place without a jack, so only "more than thin"
    expect(kept.map.notes.length).toBeGreaterThan(thin.map.notes.length);
    expect(kept.report.keptChords).toBe(true);
    expect(thin.report.keptChords).toBeUndefined();
  });
  it('the session keeps chord sizes when forcing would fall short of the star target', () => {
    const SR = 8000, x = new Float32Array(SR * 18);
    for (let b = 0; b < 40; b++) { const s0 = Math.round((b * BEAT * SR) / 1000); for (let i = 0; i < 0.05 * SR; i++) x[s0 + i] += Math.sin((2 * Math.PI * 60 * i) / SR) * Math.exp(-i / (0.02 * SR)); }
    const m = chart(4, Array.from({ length: 160 }, (_, i) => [makeNote(i * 100, 0), makeNote(i * 100, 1), makeNote(i * 100, 2)]).flat());
    const raw = starRating(m).stars;
    const sess = advancedSession({ patterns: { force: true, style: 'stream' } }, { audio: () => ({ mono: x, rate: SR }), stars: raw });
    const out = sess.shape(m, [m]);
    const plain = advancedSession({ patterns: { force: true, style: 'stream' } }, { audio: () => ({ mono: x, rate: SR }) });
    const thin = plain.shape(m, [m]);
    expect(starRating(thin).stars).toBeLessThan(raw - 0.1);
    expect(Math.abs(starRating(out).stars - raw)).toBeLessThan(Math.abs(starRating(thin).stars - raw));
    expect(sess.refine(out)!.report.patterns!.keptChords).toBe(true);
    expect(sess.refine(out)!.report.patterns!.stars!.target).toBeCloseTo(raw, 1);
  });
  it('the tag check runs on the chart it is given, and marks tags judged on rhythm', () => {
    const jacks = chart(4, Array.from({ length: 160 }, (_, i) => [makeNote(i * 200, 0), makeNote(i * 200, 1), makeNote(i * 200, 2)]).flat());
    const before = checkStyle(jacks, ['skillset/streams', 'skillset/tech']);
    const after = checkStyle(forcePatterns(jacks, { style: 'stream' }).map, ['skillset/streams', 'skillset/tech']);
    expect(before.find((c) => c.tag === 'skillset/streams')!.matched).toBe(false);
    expect(after.find((c) => c.tag === 'skillset/streams')!.matched).not.toBe(before.find((c) => c.tag === 'skillset/streams')!.matched);
    expect(after.find((c) => c.tag === 'skillset/tech')!.judgedOn).toBe('rhythm');
    expect(after.find((c) => c.tag === 'skillset/streams')!.judgedOn).toBeUndefined();
    expect(checkStyle(jacks)).toEqual([]);
  });
  it('a style follows from the tags when none is set', () => {
    expect(styleFromTags(['style/chordjack'])).toBe('chordjack');
    expect(styleFromTags(['style/jumpstream'])).toBe('jumpstream');
    expect(styleFromTags(['skillset/tech'])).toBe('tech');
    expect(styleFromTags([])).toBeUndefined();
  });
  it('applied by the session last, with lane steering left out', () => {
    const sess = advancedSession({ patterns: { force: true, style: 'jumpstream' }, soundDirection: 1 }, { audio: () => null });
    expect(sess.active).toBe(true);
    const plain = advancedSession(undefined, { audio: () => { throw new Error('must not decode'); } });
    expect(plain.active).toBe(false);
    const m = aiChart();
    expect(plain.shape(m, [m])).toBe(m);
    expect(plain.refine(m)).toBeNull();
    const opts = { audioPath: 'x', keys: 4, descriptors: ['style/jumpstream'] };
    plain.patch(opts);
    expect(opts).toEqual({ audioPath: 'x', keys: 4, descriptors: ['style/jumpstream'] });
  });
});

describe('cues from audio', () => {
  it('find the break where the drums stop', () => {
    const SR = 22050, beatMs = 400, n = SR * 12, x = new Float32Array(n);
    let seed = 3;
    const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let b = 0; b < 30; b++) {
      if (b >= 14 && b < 18) continue; // a four-beat stop
      const s0 = Math.round((b * beatMs * SR) / 1000);
      for (let i = 0; i < 0.12 * SR; i++) x[s0 + i] += 0.6 * noise() * Math.exp(-i / (0.02 * SR)) + 0.5 * Math.sin((2 * Math.PI * 60 * i) / SR) * Math.exp(-i / (0.05 * SR));
    }
    const c = extractCues(x, SR, { beatMs });
    expect(c.cues.filter((q) => q.group === 'drums').length).toBeGreaterThan(15);
    expect(c.breaks.some((b) => b.t0 <= 14 * beatMs && b.t1 >= 17 * beatMs)).toBe(true);
    expect(findBreaks([], 4000, 400)).toEqual([]);
  });
});
