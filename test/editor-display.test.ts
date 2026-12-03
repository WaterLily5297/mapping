import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ZOOM_DEFAULT, ZOOM_MIN, ZOOM_MAX, ZOOM_STORAGE_KEY, ZOOM_SLIDER_STEPS, clampZoom, zoomToSlider, sliderToZoom, zoomPercent,
  snapGapPx, zoomForBeats, zoomLabel, loadZoom, saveZoom,
} from '../src/ui/zoom';
import { buildSongAnalysis, songAnalysisHtml, peakRate, tempoText, fmtClock, unionMs, type SongAnalysisInput } from '../src/ui/songanalysis';
import { measurePreview, paramRows, targetRows, shapeBars, genParamsHtml, type GenParams, type GenOutcome } from '../src/ui/genparams';
import { limits } from '../src/automap/sounddriven';
import type { AudioProfile } from '../src/automap/audiofeatures';
import type { SongCeilingProfile } from '../src/automap/songceiling';

const root = join(__dirname, '..');

describe('editor zoom', () => {
  it('defaults to wider spacing than before and clamps', () => {
    expect(ZOOM_DEFAULT).toBeGreaterThan(0.45);
    // 1/4 at 180 BPM: well over twice the tallest note (18 px)
    expect(snapGapPx(ZOOM_DEFAULT, 60000 / 180, 4)).toBeGreaterThanOrEqual(48);
    expect(clampZoom(10)).toBe(ZOOM_MAX);
    expect(clampZoom(0.001)).toBe(ZOOM_MIN);
    expect(clampZoom(NaN)).toBe(ZOOM_DEFAULT);
    expect(clampZoom(-1)).toBe(ZOOM_DEFAULT);
  });
  it('maps the slider logarithmically and round-trips', () => {
    expect(zoomToSlider(ZOOM_MIN)).toBe(0);
    expect(zoomToSlider(ZOOM_MAX)).toBe(ZOOM_SLIDER_STEPS);
    expect(sliderToZoom(0)).toBeCloseTo(ZOOM_MIN, 6);
    expect(sliderToZoom(ZOOM_SLIDER_STEPS)).toBeCloseTo(ZOOM_MAX, 6);
    for (const z of [0.1, 0.45, ZOOM_DEFAULT, 1.5]) expect(sliderToZoom(zoomToSlider(z)) / z).toBeCloseTo(1, 2);
    // equal slider steps are equal ratios
    const a = sliderToZoom(200) / sliderToZoom(100), b = sliderToZoom(800) / sliderToZoom(700);
    expect(a).toBeCloseTo(b, 6);
    expect(sliderToZoom(-50)).toBeCloseTo(ZOOM_MIN, 6);
    expect(sliderToZoom(5000)).toBeCloseTo(ZOOM_MAX, 6);
  });
  it('labels and fits beats', () => {
    expect(zoomPercent(ZOOM_DEFAULT)).toBe(100);
    expect(zoomLabel(ZOOM_DEFAULT)).toBe('100%');
    expect(zoomLabel(ZOOM_DEFAULT, { beatLength: 500, divisor: 4, visiblePx: 750 })).toBe('100% · 1/4 = 75 px · 1.3 s on screen');
    const z = zoomForBeats(600, 500, 4);
    expect(z * 500 * 4).toBeCloseTo(600, 6);
    expect(zoomForBeats(0, 500, 4)).toBe(ZOOM_DEFAULT);
    expect(zoomForBeats(600, 1, 0.0001)).toBe(ZOOM_MAX);
  });
  it('persists and survives broken storage', () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    expect(loadZoom(store)).toBe(ZOOM_DEFAULT);
    saveZoom(store, 1.2);
    expect(mem.get(ZOOM_STORAGE_KEY)).toBe('1.2');
    expect(loadZoom(store)).toBe(1.2);
    mem.set(ZOOM_STORAGE_KEY, 'garbage');
    expect(loadZoom(store)).toBe(ZOOM_DEFAULT);
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(loadZoom(broken)).toBe(ZOOM_DEFAULT);
    expect(() => saveZoom(broken, 1)).not.toThrow();
    expect(loadZoom(null)).toBe(ZOOM_DEFAULT);
  });
  it('has the toolbar controls and keeps the old ones', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    for (const id of ['zoom', 'zoom-in', 'zoom-out', 'zoom-fit', 'zoom-reset', 'zoom-v', 'wave', 'ticks', 'snapcolor', 'play']) expect(html).toContain(`id="${id}"`);
  });
});

// ------------------------------------------------------------------ song analysis

const profile = (): AudioProfile => ({
  durationMs: 60000,
  bins: 4,
  hasStereo: true,
  tracks: { subBass: [], lowMid: [], vocalMid: [], highAir: [], percussive: [], harmonic: [], pan: [], width: [], brightness: [], novelty: [], energy: [] },
  summary: {
    bandShare: { subBass: 0.3, lowMid: 0.25, vocalMid: 0.3, highAir: 0.15 },
    percussiveShare: 0.6, harmonicShare: 0.4, stereoWidth: 0.35, panBias: -0.1, brightness: 0.5, dynamicRangeDb: 12,
    subdivision: { halfBeat: 0.2, quarterBeat: 0.5, triplet: 0.1, fastBurst: 0.2, syncopation: 0.3, dominant: '1/4' },
  },
  sections: [
    { t0: 0, t1: 20000, mood: 'Calm', energy: 0.3, percussive: 0.2 },
    { t0: 20000, t1: 60000, mood: 'Climax', energy: 0.9, percussive: 0.8 },
  ],
});
const ceiling = (): SongCeilingProfile => ({
  bpm: 120, keys: 7, genre: 'Electronic / Synth', genreConfidence: 0.7, similarArchetype: 'Ranked synth', recommendedStyle: 'Streams / Chords',
  suggestedAiTags: ['tech'], avoidAiTags: ['jumpstream'], recommendedMinSr: 3.2, recommendedMaxSr: 4.4, recommendedMaxMsd: 22.5, arcSummary: 'Calm → Climax',
  sections: [
    { index: 0, t0: 0, t1: 20000, mood: 'Calm', label: 'Calm A1', clusterId: 0, occurrence: 1, relationToPrev: 'opening', energy: 0.3, percussive: 0.2, maxSr: 2.5, maxMsd: 12, maxNps: 2, maxChordSize: 2, densityScale: 0.4, escalation: 0 },
    { index: 1, t0: 20000, t1: 60000, mood: 'Climax', label: 'Chorus B1', clusterId: 1, occurrence: 1, relationToPrev: 'drop-impact', energy: 0.9, percussive: 0.8, maxSr: 4.4, maxMsd: 22.5, maxNps: 12, maxChordSize: 4, densityScale: 1, escalation: 0 },
  ],
});
const baseInput = (): SongAnalysisInput => ({
  durationMs: 60000,
  keys: 7,
  timing: [{ time: 100, beatLength: 500, meter: 4 }],
  profile: profile(),
  ceiling: ceiling(),
  structure: [{ t0: 0, t1: 20000, name: 'Intro', letter: 'A', energy: 0.3 }, { t0: 20000, t1: 60000, name: 'Chorus', letter: 'B', energy: 0.9 }],
  cues: {
    stereo: true,
    cues: [
      { t: 1000, group: 'drums', strength: 0.8, pitchHz: null, pan: 0, timbreJump: 0 },
      { t: 25000, group: 'drums', strength: 0.6, pitchHz: null, pan: -0.5, timbreJump: 0 },
      { t: 26000, group: 'vocals', strength: 0.5, pitchHz: 440, pan: 0.4, timbreJump: 0.2 },
      { t: 30000, group: 'bass', strength: 0.4, pitchHz: 80, pan: 0, timbreJump: 0 },
    ],
    breaks: [{ t0: 10000, t1: 14000 }],
  },
  onsets: [500, 600, 700, 21000, 21100, 21200, 21300],
  music: {
    guessed: true,
    parts: [{ instrument: 'drums', source: 'mix-guess', sounds: [1, 2, 3] }, { instrument: 'vocal', source: 'mix-guess', sounds: [1] }],
    // overlapping windows must not count twice
    windows: [{ t0: 0, t1: 30000, main: 'drums', active: ['drums'] }, { t0: 25000, t1: 60000, main: 'vocal', active: ['drums', 'vocal'] }, { t0: 30000, t1: 60000, main: 'vocal', active: ['drums', 'vocal'] }],
  },
  annotations: [{ source: 'vocal', t0: 20000, t1: 60000 }, { source: 'vocal', t0: 50000, t1: 60000 }],
  // 3 notes/s in the Calm section (over its 2 NPS ceiling), 1 note in the chorus
  notes: [...Array.from({ length: 60 }, (_, i) => ({ time: i * (20000 / 60) })), { time: 30000, endTime: 31000 }],
});

describe('song analysis (Analysis tab)', () => {
  it('helpers', () => {
    expect(fmtClock(83000)).toBe('1:23');
    expect(peakRate([0, 100, 200, 1500, 1600])).toEqual([3, 0]);
    expect(peakRate([])).toEqual([0, 0]);
    expect(unionMs([{ t0: 0, t1: 10 }, { t0: 5, t1: 15 }, { t0: 20, t1: 25 }])).toBe(20);
    expect(unionMs([{ t0: 0, t1: 10 }, { t0: 5, t1: 15 }], 8, 12)).toBe(4);
    expect(unionMs([])).toBe(0);
    expect(tempoText([], 1000)).toBe('no timing yet');
    expect(tempoText([{ time: 0, beatLength: 500, meter: 4 }], 60000)).toBe('120 BPM');
    expect(tempoText([{ time: 0, beatLength: 500, meter: 4 }, { time: 50000, beatLength: 400, meter: 4 }], 60000)).toBe('120–150 BPM (main 120, 2 red lines)');
  });

  it('reports every part of the analysis', () => {
    const a = buildSongAnalysis(baseInput());
    const ov = Object.fromEntries(a.overview.map((k) => [k.label, k.value]));
    expect(ov.Tempo).toBe('120 BPM');
    expect(ov.Keys).toBe('7K');
    expect(ov.Genre).toContain('Electronic / Synth');
    expect(ov['Natural difficulty']).toContain('3.20–4.40★');
    expect(ov['AI tags (avoid)']).toBe('jumpstream');
    // every summary value is a bar
    expect(a.character.map((g) => g.rows.length)).toEqual([4, 6, 5]);
    expect(a.character[2].title).toBe('Rhythm (mostly 1/4)');
    // sections come from the ceiling (all fields) and carry what happens in them
    expect(a.sections).toHaveLength(2);
    const [calm, chorus] = a.sections;
    expect(calm.label).toBe('Calm A1');
    expect(calm.ceiling?.maxNps).toBe(2);
    expect(calm.notes).toBe(60);
    expect(calm.nps).toBeCloseTo(3, 6);
    expect(calm.overCeiling).toBe(true);
    expect(chorus.overCeiling).toBe(false);
    expect(calm.onsets).toBe(3);
    expect(chorus.onsets).toBe(4);
    expect(calm.cues).toEqual({ drums: 1, bass: 0, vocals: 0, melody: 0 });
    expect(chorus.cues).toEqual({ drums: 1, bass: 1, vocals: 1, melody: 0 });
    expect(calm.breakMs).toBe(4000);
    expect(chorus.relation).toBe('drop-impact');
    expect([...chorus.parts].sort()).toEqual(['drums', 'vocals']);
    expect(calm.parts).toEqual(['drums']);
    // structure, cues, onsets, instruments, annotations
    expect(a.structure.map((s) => `${s.name} ${s.letter}`)).toEqual(['Intro A', 'Chorus B']);
    expect(a.cueGroups.find((g) => g.group === 'drums')?.count).toBe(2);
    expect(a.cueGroups.find((g) => g.group === 'vocals')?.pitched).toBe(1);
    expect(a.breaks).toEqual([{ t0: 10000, t1: 14000 }]);
    expect(a.onsets).toMatchObject({ count: 7, peakPerSec: 4, peakAt: 21000 });
    expect(a.instruments.map((p) => p.name)).toEqual(['drums', 'vocals']);
    expect(a.instruments[0].share).toBe(1);
    expect(a.instruments[1].leadMs).toBe(35000);
    expect(a.instruments[1].share).toBeLessThanOrEqual(1);
    expect(a.annotations).toEqual([{ name: 'vocals', regions: 2, totalMs: 40000, share: 40000 / 60000 }]);
    expect(a.missing).toEqual([]);
  });

  it('says what is missing and falls back to other sections', () => {
    const a = buildSongAnalysis({ ...baseInput(), ceiling: null, cues: null, onsets: null, music: null, structure: null, annotations: [] });
    expect(a.sections.map((s) => s.label)).toEqual(['Calm', 'Climax']);
    expect(a.sections[0].ceiling).toBeNull();
    expect(a.sections[0].onsets).toBeNull();
    expect(a.missing).toHaveLength(4);
    const none = buildSongAnalysis({ ...baseInput(), profile: null, ceiling: null, cues: null, onsets: null, music: null, annotations: [] });
    expect(none.sections.map((s) => s.label)).toEqual(['Intro A', 'Chorus B']);
    expect(none.character).toEqual([]);
    expect(none.missing[0]).toContain('Open the song');
  });

  it('works for 1K and 18K and renders seekable markup', () => {
    for (const keys of [1, 18]) {
      const html = songAnalysisHtml(buildSongAnalysis({ ...baseInput(), keys }));
      expect(html).toContain(`${keys}K`);
      expect(html).toContain('data-seek="10000"');
      expect(html).toContain('an-over');
      expect(html).toContain('Calm A1');
      expect(html).not.toContain('undefined');
      expect(html).not.toContain('NaN');
    }
    const evil = songAnalysisHtml(buildSongAnalysis({ ...baseInput(), annotations: [{ source: '<img>', t0: 0, t1: 1 }] }));
    expect(evil).not.toContain('<img>');
  });

  it('the Analysis tab exists and keeps the Audio intelligence ids', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    expect(html).toContain('data-tab="analysis"');
    expect(html).toContain('data-panel="analysis"');
    for (const id of ['ed-audio-intel', 'ed-audio-chips', 'ed-audio-canvas', 'ed-audio-secs', 'ed-audio-empty', 'an-run', 'an-body']) expect(html.split(`id="${id}"`).length - 1).toBe(1);
  });
});

// ------------------------------------------------------------------ generation parameters

const params = (o: Partial<GenParams> = {}): GenParams => ({
  engine: 'sound', keys: 4, scope: { lo: 0, hi: 10000 }, stars: 4, holds: 0.5, weights: { attack: 1, timbre: 1, voice: 1 },
  sensitivity: 0.5, priorityMarks: 0, voiceRegions: 0, learnedLanes: null, alignRerank: false, ...o,
});
const outcome = (notes: GenOutcome['notes'], stars = 4.05): GenOutcome => ({ name: 'as heard', stars, notes, report: { chosen: notes.length, directionKept: 3, directionSteps: 4, moved: 1, dropped: 2 } });

describe('generation parameters (Workbench)', () => {
  it('measures the preview', () => {
    const notes = [
      { time: 0, column: 0 }, { time: 1, column: 1 }, // a chord (within 2 ms)
      { time: 100, column: 0 }, { time: 250, column: 2, endTime: 600 }, { time: 400, column: 3 },
    ];
    const m = measurePreview(notes, 4, { lo: 0, hi: 1000 });
    expect(m.notes).toBe(5);
    expect(m.holds).toBe(1);
    expect(m.holdShare).toBeCloseTo(0.2, 6);
    expect(m.nps).toBeCloseTo(5, 6);
    expect(m.peakNps).toBe(5);
    expect(m.minLaneGapMs).toBe(100);
    expect(m.minRowGapMs).toBe(100);
    expect(m.maxChord).toBe(2);
    expect(m.meanChord).toBeCloseTo(5 / 4, 6);
    expect(m.laneShare).toEqual([0.4, 0.2, 0.2, 0.2]);
    expect(m.laneBalance).toBeGreaterThan(0.9);
    const empty = measurePreview([], 4, { lo: 0, hi: 1000 });
    expect(empty.minLaneGapMs).toBe(Infinity);
    expect(empty.maxChord).toBe(0);
    expect(measurePreview([{ time: 0, column: 0 }], 1, { lo: 0, hi: 1000 }).laneBalance).toBe(1);
  });

  it('lists every setting with its default and what it acts on', () => {
    const rows = paramRows(params({ stars: 5.5, weights: { attack: 1.5, timbre: 1, voice: 1 }, priorityMarks: 2, learnedLanes: true, engine: 'instruments' }));
    const by = Object.fromEntries(rows.map((r) => [r.label, r]));
    expect(by['★ target']).toMatchObject({ value: '5.50', changed: true });
    expect(by['wA attack']).toMatchObject({ value: '1.5', changed: true, def: '1.0' });
    expect(by['wT timbre'].changed).toBe(false);
    expect(by.Holds.acts).toContain('725 ms');
    expect(by['Sound Priority'].value).toBe('2 marks');
    expect(by['Ranked lanes'].value).toBe('on');
    const strict = paramRows(params({ engine: 'vibe-v2', stars: null, vibe: { holdMs: 150, centre: 'right of centre', from: 'the mix' } }));
    expect(strict.map((r) => r.label)).toEqual(['Engine', 'Scope', 'Keys', '★ target', 'Hold from', 'Even centre', 'Sounds from']);
    expect(strict.find((r) => r.label === 'Hold from')?.changed).toBe(true);
  });

  it('compares the target with the result, using the ranked limits for the key count', () => {
    for (const keys of [1, 4, 18]) {
      const p = params({ keys, stars: 4.5 });
      const notes = [{ time: 0, column: 0 }, { time: 50, column: 0 }, { time: 300, column: Math.min(1, keys - 1) }];
      const m = measurePreview(notes, keys, p.scope);
      const rows = targetRows(p, outcome(notes, 4.52), m);
      const lim = limits(4.5, keys);
      expect(rows[0]).toMatchObject({ label: '★ stars', actual: 4.52, target: 4.5 });
      expect(rows.find((r) => r.label === 'lane repeat')).toMatchObject({ actual: 50, lo: lim.jackMs });
      expect(rows.find((r) => r.label === 'largest chord')).toMatchObject({ hi: lim.maxChord });
    }
    const strictRows = targetRows(params({ engine: 'vibe-v2', stars: null }), outcome([]), measurePreview([], 4, { lo: 0, hi: 1 }));
    expect(strictRows.map((r) => r.label)).toEqual(['★ (readout)']);
  });

  it('renders the card for 1K to 18K', () => {
    const bars = shapeBars(params(), outcome([{ time: 0, column: 0 }]), measurePreview([{ time: 0, column: 0 }], 4, { lo: 0, hi: 1000 }));
    expect(bars.find((b) => b.label === 'direction kept')?.display).toBe('75%');
    expect(bars.find((b) => b.label === 'holds')?.target).toBe(0.5);
    for (const keys of [1, 7, 18]) {
      const notes = Array.from({ length: 40 }, (_, i) => ({ time: i * 120, column: i % keys }));
      const html = genParamsHtml(params({ keys }), outcome(notes));
      expect(html).toContain('Target vs result');
      expect(html).toContain('Settings used');
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
      if (keys > 1) expect(html).toContain(`lane ${keys}`);
    }
    expect(genParamsHtml(params({ weights: { attack: 2, timbre: 1, voice: 1 } }), outcome([]))).toContain('1 changed from default');
  });
});
