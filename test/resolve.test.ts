import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, isLN, type Beatmap, type Note } from '../src/core/beatmap';
import { starRating } from '../src/analysis/difficulty';
import {
  resolveCfgScale, resolveGenerationParams, resolveSection, dedupeTags, starsAtNps, ceilingNpsFor,
  sectionInferenceWindow, keepRange, formatIssue, PARAM_STAGES,
  CFG_NEUTRAL, CFG_POSITIVE, CFG_NEGATIVE_ONLY, CFG_NEGATIVE_ONLY_MAX, CFG_MAX, CFG_TYPED_MAX,
} from '../src/ai/resolve';
import { accentFromCues, accentFromProfile, combineAccents } from '../src/ai/accent';
import { fitAim, guardedFitDifficulty, MAX_FIT_EDIT_SHARE } from '../src/ai/calibrate';
import { enforceSectionConstraints, stitchSections, snapNearGrid, measureSection, type SectionSpec } from '../src/ai/sections';
import { toModelDescriptors } from '../src/ai/descriptors';

const sec = (o: Partial<SectionSpec> = {}): SectionSpec => ({
  id: o.id ?? 's1', name: o.name ?? 'Verse', t0: 0, t1: 20000, mood: 'Groove', isBreak: false, enabled: true, stars: 4, pattern: 'auto', ...o,
});

function stream(keys: number, rows: number, step: number, t0 = 1000, chord = 1): Beatmap {
  const m = createBeatmap({ keys, bpm: 150, offset: 0 });
  const notes: Note[] = [];
  for (let i = 0; i < rows; i++) for (let j = 0; j < chord; j++) notes.push(makeNote(t0 + i * step, (i + j * 2) % keys));
  m.notes = sortNotes(notes);
  return m;
}

describe('adaptive cfg_scale', () => {
  it('leaves V32 undistorted without tags', () => {
    expect(resolveCfgScale({}).cfg).toBe(CFG_NEUTRAL);
    expect(resolveCfgScale({ positive: [], negative: [] }).cfg).toBe(1);
    // a value you typed is sent as typed, with a note
    const r = resolveCfgScale({ requested: 2.5 });
    expect(r.cfg).toBe(2.5);
    expect(r.issues.map((i) => i.code)).toEqual(['cfg-without-tags']);
  });
  it('never sends full-strength guidance with negative tags only on its own, but keeps what you typed', () => {
    expect(resolveCfgScale({ negative: ['style/chordjack'] }).cfg).toBe(CFG_NEGATIVE_ONLY);
    expect(CFG_NEGATIVE_ONLY).toBeLessThanOrEqual(CFG_NEGATIVE_ONLY_MAX);
    const asked = resolveCfgScale({ negative: ['style/chordjack'], requested: 1.5 });
    expect(asked.cfg).toBe(1.5);
    expect(asked.issues[0].code).toBe('cfg-negative-only');
    expect(asked.issues[0].severity).toBe('warn');
    expect(asked.issues[0].resolution).toContain('Kept as you set it');
    for (const req of [0, 0.5, 1, 1.2, 1.5, 3, 5]) expect(resolveCfgScale({ negative: ['a', 'b', 'c'], requested: req }).cfg).toBe(req);
  });
  it('uses the style strength with positive tags; typed values stay inside the input range only', () => {
    expect(resolveCfgScale({ positive: ['style/jumpstream'] }).cfg).toBe(CFG_POSITIVE);
    expect(resolveCfgScale({ positive: ['style/jumpstream'], requested: 2.2 }).cfg).toBe(2.2);
    expect(resolveCfgScale({ positive: ['style/jumpstream'], requested: 2.2 }).issues).toEqual([]);
    const high = resolveCfgScale({ positive: ['style/jumpstream'], requested: 4 });
    expect(high.cfg).toBe(4);
    expect(high.issues[0].code).toBe('cfg-too-high');
    expect(CFG_MAX).toBeLessThan(4);
    const out = resolveCfgScale({ positive: ['style/jumpstream'], requested: 9 });
    expect(out.cfg).toBe(CFG_TYPED_MAX);
    expect(out.issues[0].code).toBe('cfg-range');
    expect(resolveCfgScale({ positive: ['style/jumpstream'], requested: 0.4 }).cfg).toBe(0.4);
    // many more negatives than positives: warned at a lower value, still kept
    const heavy = resolveCfgScale({ positive: ['a'], negative: ['b', 'c', 'd', 'e'], requested: 3 });
    expect(heavy.cfg).toBe(3);
    expect(heavy.issues[0].code).toBe('cfg-negative-heavy');
  });
  it('counts distinct trimmed tags', () => {
    expect(resolveCfgScale({ positive: [' ', ''], negative: ['x', 'x '] }).cfg).toBe(CFG_NEGATIVE_ONLY);
  });
});

describe('tag hygiene', () => {
  it('asking wins over avoiding the same tag', () => {
    const d = dedupeTags(['style/chordjack', 'style/chordjack'], ['style/chordjack', 'style/longjack']);
    expect(d.tags).toEqual(['style/chordjack']);
    expect(d.avoid).toEqual(['style/longjack']);
    expect(d.issues).toHaveLength(1);
  });
});

describe('star bounds from the rater itself', () => {
  it('grows with NPS, and the hardest bound is above the easiest, for 1K..18K', () => {
    for (const K of [1, 2, 4, 7, 10, 14, 18]) {
      expect(starsAtNps(14, K)).toBeGreaterThan(starsAtNps(4, K));
      expect(starsAtNps(12, K, 'hardest')).toBeGreaterThanOrEqual(starsAtNps(12, K, 'easiest'));
      expect(starsAtNps(12, K, 'hardest', { jacks: true })).toBeGreaterThanOrEqual(starsAtNps(12, K, 'hardest'));
    }
    expect(starsAtNps(0, 4)).toBe(0);
  });
});

describe('resolveSection priority rules', () => {
  it('Max NPS wins over Min NPS and Max chord over Min chord', () => {
    const r = resolveSection(sec({ constraints: { minNps: 12, maxNps: 8, minChord: 3, maxChord: 2 } }), { keys: 7, defaultStars: 4 });
    expect(r.constraints!.minNps).toBe(8);
    expect(r.constraints!.minChord).toBe(2);
    expect(r.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['min-gt-max-nps', 'min-gt-max-chord']));
    expect(r.issues.every((i) => i.sectionId === 's1')).toBe(true);
  });
  it('clamps chords to the key count (1K..18K)', () => {
    for (const K of [1, 2, 4, 7, 11, 18]) {
      const r = resolveSection(sec({ constraints: { maxChord: 30, minChord: 25 } }), { keys: K, defaultStars: 3 });
      expect(r.constraints!.maxChord).toBe(K);
      expect(r.constraints!.minChord).toBeLessThanOrEqual(K);
    }
  });
  it('Chordjack with Max chord 1: the chord tags are not sent', () => {
    const r = resolveSection(sec({ pattern: 'chordjack', constraints: { maxChord: 1 } }), { keys: 4, defaultStars: 4 });
    expect(r.tags.some((t) => /chordjack/.test(t))).toBe(false);
    expect(r.issues.find((i) => i.code === 'chord-pattern-single')?.severity).toBe('warn');
  });
  it('Chordjack keeps fast jacks off when you turned them off, with a warning', () => {
    const r = resolveSection(sec({ pattern: 'chordjack', constraints: { allowJacks: false } }), { keys: 4, defaultStars: 4 });
    expect(r.constraints!.allowJacks).toBe(false);
    expect(r.pattern).toBe('chordjack');
    expect(r.issues.find((i) => i.code === 'chordjack-jacks')?.severity).toBe('warn');
  });
  it('Full LN with LN % = 0: LN % wins, the section becomes Auto without LN tags', () => {
    for (const p of ['ln-full', 'ln-inverse'] as const) {
      const r = resolveSection(sec({ pattern: p, constraints: { lnRatio: 0 } }), { keys: 7, defaultStars: 4 });
      expect(r.pattern).toBe('auto');
      expect(r.lnRatio).toBe(0);
      expect(r.tags.some((t) => /LN/.test(t))).toBe(false);
      expect(r.issues.some((i) => i.code === 'ln-pattern-low-ln')).toBe(true);
    }
  });
  it('a high LN % on a rice preset stops avoiding LN tags', () => {
    const r = resolveSection(sec({ pattern: 'chordjack', constraints: { lnRatio: 0.6 } }), { keys: 7, defaultStars: 4 });
    expect(r.avoid.some((t) => /LN/.test(t))).toBe(false);
  });
  it('Min NPS above the song ceiling is kept and reported', () => {
    const ceiling = { recommendedMaxSr: 9, sections: [{ t0: 0, t1: 20000, maxNps: 6 }] } as never;
    const r = resolveSection(sec({ constraints: { minNps: 10 } }), { keys: 4, defaultStars: 4, respectCeiling: true, ceiling });
    expect(r.constraints!.minNps).toBe(10);
    expect(r.ceilingNps).toBe(6);
    expect(r.issues.some((i) => i.code === 'min-nps-over-ceiling')).toBe(true);
    const off = resolveSection(sec({ constraints: { minNps: 10 } }), { keys: 4, defaultStars: 4, respectCeiling: false, ceiling });
    expect(off.issues.some((i) => i.code === 'min-nps-over-ceiling')).toBe(false);
  });
  it('the song ceiling never lowers your section target; it warns instead', () => {
    const ceiling = { recommendedMaxSr: 3, sections: [] } as never;
    const on = resolveSection(sec({ stars: 6 }), { keys: 4, defaultStars: 4, respectCeiling: true, ceiling });
    expect(on.stars).toBe(6);
    expect(on.issues.find((i) => i.code === 'stars-over-ceiling')?.severity).toBe('warn');
    const off = resolveSection(sec({ stars: 6 }), { keys: 4, defaultStars: 4, respectCeiling: false, ceiling });
    expect(off.stars).toBe(6);
    expect(off.issues.find((i) => i.code === 'stars-over-ceiling')).toBeUndefined();
  });
  it('asks the model for what a tight Max NPS leaves reachable', () => {
    const r = resolveSection(sec({ stars: 9, constraints: { maxNps: 3 } }), { keys: 7, defaultStars: 4 });
    // fast jacks allowed raise the bound
    expect(resolveSection(sec({ stars: 5, constraints: { maxNps: 10, allowJacks: true } }), { keys: 4, defaultStars: 4 }).issues).toEqual([]);
    expect(r.stars).toBeLessThan(9);
    expect(r.requestedStars).toBe(9);
    expect(r.issues.some((i) => i.code === 'max-nps-caps-stars')).toBe(true);
  });
  it('asks the model for the density a high Min NPS forces', () => {
    const r = resolveSection(sec({ stars: 1, constraints: { minNps: 16 } }), { keys: 4, defaultStars: 4 });
    expect(r.stars).toBeGreaterThan(1);
    expect(r.issues.some((i) => i.code === 'min-nps-forces-stars')).toBe(true);
  });
  it('breaks stay empty and ignore constraints', () => {
    const r = resolveSection(sec({ isBreak: true, pattern: 'break', constraints: { minNps: 5 } }), { keys: 4, defaultStars: 4 });
    expect(r.stars).toBe(0);
    expect(r.constraints).toEqual({ maxNps: 0, maxChord: 1 });
    expect(r.issues[0].code).toBe('break-constraints');
  });
  it('a consistent section has no issues and keeps the preset', () => {
    const r = resolveSection(sec({ pattern: 'jumpstream', stars: 2.5, constraints: { minNps: 5, maxNps: 16, maxChord: 2 } }), { keys: 4, defaultStars: 4 });
    expect(r.issues).toEqual([]);
    expect(r.pattern).toBe('jumpstream');
    expect(r.tags).toContain('style/jumpstream');
    expect(() => toModelDescriptors(r.tags)).not.toThrow();
  });
  it('does not change its input', () => {
    const s = sec({ pattern: 'ln-full', constraints: { lnRatio: 0, minNps: 9, maxNps: 3 } });
    const before = JSON.stringify(s);
    resolveSection(s, { keys: 7, defaultStars: 4 });
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('resolveGenerationParams', () => {
  it('keeps your target above the ceiling and warns while the ceiling is on', () => {
    const ceiling = { recommendedMaxSr: 4, sections: [], genre: 'Pop' } as never;
    const on = resolveGenerationParams({ engine: 'ai', keys: 7, stars: 6, respectCeiling: true, ceiling });
    expect(on.stars).toBe(6);
    expect(on.issues[0].code).toBe('stars-over-ceiling');
    expect(on.issues[0].severity).toBe('warn');
    expect(on.issues[0].resolution).toContain('kept');
    const off = resolveGenerationParams({ engine: 'ai', keys: 7, stars: 6, respectCeiling: false, ceiling });
    expect(off.stars).toBe(6);
    expect(off.issues[0].code).toBe('overmapping-on');
  });
  it('sends style/dump as asked and warns while the ceiling is on', () => {
    const r = resolveGenerationParams({ engine: 'ai', keys: 4, stars: 4, tags: ['style/dump'], respectCeiling: true });
    expect(r.tags).toEqual(['style/dump']);
    expect(r.avoid).toEqual([]);
    expect(r.cfgScale).toBe(CFG_POSITIVE);
    expect(r.issues.find((i) => i.code === 'dump-needs-overmap')?.severity).toBe('warn');
    expect(resolveGenerationParams({ engine: 'ai', keys: 4, stars: 4, tags: ['style/dump'], respectCeiling: false }).issues.find((i) => i.code === 'dump-needs-overmap')).toBeUndefined();
  });
  it('follows every typed value strictly, from 1K to 18K', () => {
    const ceiling = { recommendedMaxSr: 2, sections: [{ t0: 0, t1: 60000, maxNps: 3 }], genre: 'Ballad' } as never;
    for (const keys of [1, 4, 7, 10, 18]) {
      const r = resolveGenerationParams({
        engine: 'ai', keys, stars: 5.5, respectCeiling: true, ceiling, tags: ['style/dump'], avoid: ['style/LN'],
        advanced: { model: { cfgScale: 2.4, temperature: 1.3 } },
        sections: [{ id: 's1', name: 'Chorus', t0: 0, t1: 30000, mood: 'Climax', isBreak: false, enabled: true, stars: 6, pattern: 'chordjack', constraints: { minNps: 8, lnRatio: 0.2, allowJacks: false } } as never],
      });
      expect(r.stars).toBe(5.5);
      expect(r.tags).toContain('style/dump');
      expect(r.avoid).toContain('style/LN');
      expect(r.cfgScale).toBe(2.4);
      const s = r.sections[0];
      expect(s.requestedStars).toBe(6);
      expect(s.constraints?.minNps).toBe(8);
      expect(s.constraints?.lnRatio).toBe(0.2);
      expect(s.constraints?.allowJacks).toBe(false);
      // every departure from the ceiling is reported, none is silent
      expect(r.issues.some((i) => i.code === 'stars-over-ceiling')).toBe(true);
      expect(r.issues.some((i) => i.code === 'min-nps-over-ceiling')).toBe(true);
    }
  });
  it('neutral settings give V32 its native cfg and no issues', () => {
    const r = resolveGenerationParams({ engine: 'ai', keys: 4, stars: 3.5 });
    expect(r.cfgScale).toBe(1);
    expect(r.issues).toEqual([]);
  });
  it('clamps keys, stars and tolerance', () => {
    const r = resolveGenerationParams({ engine: 'builtin', keys: 40, stars: 99, tolerance: 7 });
    expect(r.keys).toBe(18);
    expect(r.stars).toBe(12.5);
    expect(r.tolerance).toBe(1);
    expect(r.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['keys-range', 'stars-range']));
  });
  it('resolves every section and collects their issues; CLI sections inherit song tags', () => {
    const r = resolveGenerationParams({
      engine: 'ai', keys: 7, stars: 4, tags: ['streams/speed'], sectionsInheritTags: true,
      sections: [sec({ id: 'a', constraints: { minNps: 9, maxNps: 3 } }), sec({ id: 'b', t0: 20000, t1: 30000 })],
    });
    expect(r.sections).toHaveLength(2);
    expect(r.sections[1].tags).toContain('streams/speed');
    expect(r.issues.some((i) => i.sectionId === 'a')).toBe(true);
    expect(formatIssue(r.issues[0])).toMatch(/^(warning|note): /);
  });
  it('knows where each parameter acts', () => {
    for (const k of ['Target ★', 'Min NPS', 'CFG', 'Best of', 'Force my patterns']) expect(PARAM_STAGES[k]?.length).toBeGreaterThan(0);
  });
});

describe('section inference window (pre-roll for V32 look-back)', () => {
  it('starts earlier and ends a little later, inside the song', () => {
    expect(sectionInferenceWindow(10000, 20000, 60000)).toEqual({ start: 6700, end: 21000, preroll: 3300, postroll: 1000 });
    expect(sectionInferenceWindow(1000, 20000, 20500)).toEqual({ start: 0, end: 20500, preroll: 1000, postroll: 500 });
  });
  it('keepRange drops the context notes', () => {
    const m = stream(4, 40, 250, 0);
    const k = keepRange(m, 2000, 6000);
    expect(k.notes.every((n) => n.time >= 2000 && n.time < 6000)).toBe(true);
    expect(k.notes.length).toBe(16);
  });
  it('ceilingNpsFor is time-weighted', () => {
    const c = { sections: [{ t0: 0, t1: 10000, maxNps: 4 }, { t0: 10000, t1: 20000, maxNps: 8 }] } as never;
    expect(ceilingNpsFor(c, 5000, 15000)).toBe(6);
    expect(ceilingNpsFor(null, 0, 1)).toBeUndefined();
  });
});

describe('accent curves', () => {
  it('peaks on strong sounds and is 0 away from them', () => {
    const f = accentFromCues([{ t: 1000, strength: 1 }, { t: 2000, strength: 0.4 }])!;
    expect(f(1000)).toBeCloseTo(1, 5);
    expect(f(2000)).toBeLessThan(f(1000));
    expect(f(1500)).toBe(0);
    expect(accentFromCues([])).toBeUndefined();
  });
  it('profile accent follows the percussive timeline', () => {
    const bins = 10;
    const tr = (fn: (i: number) => number) => Array.from({ length: bins }, (_, i) => fn(i));
    const f = accentFromProfile({ durationMs: 10000, bins, tracks: { percussive: tr((i) => (i === 3 ? 1 : 0.1)), novelty: tr(() => 0), energy: tr(() => 0.2) } as never })!;
    expect(f(3500)).toBe(1);
    expect(f(7500)).toBeLessThan(0.5);
    const c = combineAccents(() => 1, () => 0)!;
    expect(c(0)).toBeCloseTo(0.7);
  });
});

describe('musical strict constraints', () => {
  it('Max NPS thinning keeps the rows on accents', () => {
    const m = stream(4, 80, 125, 0); // 8 NPS over 10 s
    const accent = (t: number) => (Math.round(t / 125) % 4 === 1 ? 1 : 0); // the "and" of each beat carries the sound
    const r = enforceSectionConstraints(m, { t0: 0, t1: 10000, stars: 3 }, { maxNps: 3 }, { accent });
    expect(r.map.notes.length).toBeLessThanOrEqual(30);
    const onAccent = r.map.notes.filter((n) => accent(n.time) === 1).length;
    expect(onAccent / r.map.notes.length).toBeGreaterThan(0.6);
    // without accents the old beat-first behaviour stays
    const plain = enforceSectionConstraints(m, { t0: 0, t1: 10000, stars: 3 }, { maxNps: 3 });
    expect(plain.map.notes.length).toBeLessThanOrEqual(30);
  });
  it('Min NPS filling puts new notes on the strongest sounds', () => {
    const m = stream(4, 4, 2000, 1000);
    const strong = new Set([3200, 5600, 7200]);
    const accent = (t: number) => ([...strong].some((s) => Math.abs(s - t) < 30) ? 1 : 0);
    const r = enforceSectionConstraints(m, { t0: 0, t1: 10000, stars: 3 }, { minNps: 0.8 }, { accent });
    const added = r.map.notes.filter((n) => !m.notes.some((o) => o.time === n.time && o.column === n.column));
    expect(added.length).toBeGreaterThan(0);
    expect(added.some((n) => strong.has(n.time))).toBe(true);
  });
  it('contradicting bounds inside enforce: Max wins', () => {
    const m = stream(7, 100, 100, 0);
    const r = enforceSectionConstraints(m, { t0: 0, t1: 10000, stars: 4 }, { minNps: 12, maxNps: 4 });
    expect(r.map.notes.length).toBeLessThanOrEqual(40);
  });
  it('keeps hands balanced in 4-hand co-op (12K) when thinning chords', () => {
    const m = stream(12, 60, 200, 0, 4);
    const r = enforceSectionConstraints(m, { t0: 0, t1: 12000, stars: 5 }, { maxNps: 8 });
    const hands = [0, 0, 0, 0];
    for (const n of r.map.notes) hands[n.column < 3 ? 0 : n.column < 6 ? 1 : n.column < 9 ? 2 : 3]++;
    expect(Math.min(...hands)).toBeGreaterThan(0);
  });
});

describe('seams', () => {
  it('snapNearGrid pulls a few-ms-off note onto the grid and leaves free timing alone', () => {
    const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 }); // 500 ms beats
    expect(snapNearGrid(m, 1003)).toBe(1000);
    expect(snapNearGrid(m, 1125 + 4)).toBe(1125);
    expect(snapNearGrid(m, 1052)).toBe(1052); // 1/16 grid is 31.25 ms here: 1052 is 10.75 ms from 1062.5 and 21 ms from 1031
  });
  it('stitching snaps the edges and reports it', () => {
    const base = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    const a = createBeatmap({ keys: 4, bpm: 120, offset: 0 }); a.notes = [makeNote(9503, 0), makeNote(5000, 1)];
    const b = createBeatmap({ keys: 4, bpm: 120, offset: 0 }); b.notes = [makeNote(10004, 2), makeNote(15000, 3)];
    const st = stitchSections(base, new Map([['a', a], ['b', b]]), [sec({ id: 'a', t0: 0, t1: 10000 }), sec({ id: 'b', t0: 10000, t1: 20000 })]);
    const times = st.map.notes.map((n) => n.time);
    expect(times).toContain(9500);
    expect(times).toContain(10000);
    expect(st.seamFixes.notesSnapped).toBe(2);
  });
  it('measureSection reports what a section contains', () => {
    const m = stream(4, 40, 250, 0, 2);
    m.notes[0].endTime = m.notes[0].time + 400;
    const r = measureSection(m, 0, 10000);
    expect(r.notes).toBe(80);
    expect(r.nps).toBe(8);
    expect(r.maxChord).toBe(2);
    expect(r.lnShare).toBeCloseTo(1 / 80, 3);
    expect(r.stars).toBeGreaterThan(0);
    expect(m.notes.filter(isLN)).toHaveLength(1);
  });
});

describe('guarded star fit', () => {
  it('aims at the near edge of the tolerance band', () => {
    expect(fitAim(5, 4, 0.25)).toBeCloseTo(4 + 0.25 * 0.65, 6);
    expect(fitAim(3, 4, 0.25)).toBeCloseTo(4 - 0.25 * 0.65, 6);
    expect(fitAim(4.1, 4, 0.25)).toBe(4.1);
  });
  it('does not touch a chart inside the band', () => {
    const m = stream(4, 200, 120, 0);
    const s = starRating(m).stars;
    const r = guardedFitDifficulty(m, s + 0.05, { tolerance: 0.2 });
    expect(r.untouched).toBe(true);
    expect(r.map).toBe(m);
  });
  it('edits fewer notes than a fit to the exact target and never more than the cap', () => {
    const m = stream(4, 300, 100, 0, 2);
    const s = starRating(m).stars;
    const target = s - 1;
    const r = guardedFitDifficulty(m, target, { tolerance: 0.25, seed: 3 });
    expect(r.untouched).toBe(false);
    expect(r.stars).toBeLessThan(s);
    expect(r.removed).toBeLessThanOrEqual(Math.round(m.notes.length * MAX_FIT_EDIT_SHARE) * 2);
    expect(r.aim).toBeGreaterThan(target);
  });
});
