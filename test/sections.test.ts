import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu, isLN } from '../src/core/beatmap';
import { validate } from '../src/tools/transforms';
import { toModelDescriptors } from '../src/ai/descriptors';
import { estimateSongCeiling, enforceSectionCeilings } from '../src/automap/songceiling';
import type { AudioProfile } from '../src/automap/audiofeatures';
import {
  SECTION_PATTERNS, buildPatternExample, analyzeReferenceChart, settingsFromReference,
  planSections, splitSection, mergeWithNext, updateSectionRange, addManualSection,
  parseSectionsArg, enforceSectionConstraints, stitchSections,
  type SectionSpec,
} from '../src/ai/sections';
import { postprocessAiMap } from '../src/ai/postprocess';

function makeContrastProfile(durationMs = 36000): AudioProfile {
  const bins = 180;
  const arr = (fn: (i: number) => number) => Array.from({ length: bins }, (_, i) => fn(i));
  return {
    durationMs,
    bins,
    hasStereo: true,
    tracks: {
      subBass: arr((i) => (i >= 60 && i < 120 ? 0.72 : 0.16)),
      lowMid: arr((i) => (i >= 60 && i < 120 ? 0.56 : 0.22)),
      vocalMid: arr((i) => (i >= 60 && i < 120 ? 0.62 : 0.30)),
      highAir: arr((i) => (i >= 60 && i < 120 ? 0.60 : 0.14)),
      percussive: arr((i) => (i >= 60 && i < 120 ? 0.85 : 0.15)),
      harmonic: arr((i) => (i >= 60 && i < 120 ? 0.45 : 0.62)),
      pan: arr(() => 0),
      width: arr(() => 0.3),
      brightness: arr(() => 0.45),
      novelty: arr((i) => (i === 60 || i === 120 ? 0.85 : 0.08)),
      energy: arr((i) => (i >= 60 && i < 120 ? 0.88 : 0.18)),
    },
    summary: {
      bandShare: { subBass: 0.30, lowMid: 0.24, vocalMid: 0.28, highAir: 0.18 },
      percussiveShare: 0.52,
      harmonicShare: 0.48,
      stereoWidth: 0.30,
      panBias: 0,
      brightness: 0.45,
      dynamicRangeDb: 10.5,
      subdivision: { halfBeat: 0.28, quarterBeat: 0.42, triplet: 0.10, fastBurst: 0.20, syncopation: 0.40, dominant: '1/4' },
    },
    sections: [
      { t0: 0, t1: 12000, mood: 'Calm', energy: 0.18, percussive: 0.15 },
      { t0: 12000, t1: 24000, mood: 'Climax', energy: 0.88, percussive: 0.85 },
      { t0: 24000, t1: 36000, mood: 'Calm', energy: 0.18, percussive: 0.15 },
    ],
  };
}

describe('Part-by-part generation, pattern presets, reference charts, constraints & seam stitching (1K–18K)', () => {
  it('preserves selected onsets and columns across the exact seam', () => {
    const plan = parseSectionsArg('0:00-0:02@3.5:auto,0:02-0:04@3.5:auto', 3.5, 4000);
    const base = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    const left = { ...base, notes: [makeNote(1840, 2, 2050), makeNote(1999, 0)] };
    const right = { ...base, notes: [makeNote(2004, 0)] };
    const result = stitchSections(base, new Map([[plan[0].id, left], [plan[1].id, right]]), plan, { preserveNotes: true });
    expect(result.map.notes.map((n) => [n.time, n.column])).toEqual([[1840, 2], [1999, 0], [2004, 0]]);
    expect(result.map.notes[0].endTime).toBe(1999);
    expect(result.seamFixes).toEqual({ lnsTrimmed: 1, overlapsRemoved: 0, seamJacksMoved: 0, notesSnapped: 0 });
    expect(left.notes[0].endTime).toBe(2050);
  });

  it('validates all SECTION_PATTERNS and songceiling genre tags against Mapperatorinator V32 vocabulary', () => {
    for (const p of SECTION_PATTERNS) {
      expect(() => toModelDescriptors(p.aiTags)).not.toThrow();
      expect(() => toModelDescriptors(p.avoidTags)).not.toThrow();
    }
    const prof = makeContrastProfile();
    for (const bpm of [90, 130, 145, 172, 178, 198]) {
      const sc = estimateSongCeiling(prof, bpm, 4);
      expect(() => toModelDescriptors(sc.suggestedAiTags)).not.toThrow();
      expect(() => toModelDescriptors(sc.avoidAiTags)).not.toThrow();
    }
  });

  it('builds valid live visual pattern examples across 1K–18K for all presets', () => {
    for (const K of [1, 4, 7, 10, 14, 18]) {
      for (const p of SECTION_PATTERNS) {
        const notes = buildPatternExample(p.id, K);
        if (p.id === 'break') {
          expect(notes.length).toBe(0);
        } else {
          expect(notes.length).toBeGreaterThan(4);
          expect(notes.every((n) => n.column >= 0 && n.column < K)).toBe(true);
        }
      }
      const lnFull = buildPatternExample('ln-full', K);
      expect(lnFull.some((n) => isLN(n))).toBe(true);
    }
  });

  it('analyzes a reference chart and derives scaled per-section parameters across key counts', () => {
    const refMap = createBeatmap({ keys: 4, bpm: 160, offset: 0, title: 'Ref Song', version: '4K JS', creator: 'TestMapper' });
    const notes = [];
    for (let i = 0; i < 160; i++) {
      const t = i * 94;
      notes.push(makeNote(t, i % 4));
      if (i % 4 === 0) notes.push(makeNote(t, (i + 2) % 4));
    }
    refMap.notes = sortNotes(notes);
    const ref = analyzeReferenceChart(writeOsu(refMap));
    expect(ref.keys).toBe(4);
    expect(ref.stars).toBeGreaterThan(2.0);
    expect(ref.avgNps).toBeGreaterThan(8);
    expect(ref.maxChord).toBe(2);

    const derived4k = settingsFromReference(ref, 4);
    const derived7k = settingsFromReference(ref, 7);
    const derived16k = settingsFromReference(ref, 16);
    expect(derived4k.constraints.minNps).toBeGreaterThan(0);
    expect(derived4k.constraints.maxNps).toBeGreaterThan(derived4k.constraints.minNps!);
    expect(derived7k.constraints.maxChord).toBeGreaterThanOrEqual(derived4k.constraints.maxChord!);
    expect(derived16k.constraints.maxChord).toBeLessThanOrEqual(16);
  });

  it('plans sections with detected breaks and supports split, merge, range edit, add & CLI parsing', () => {
    const prof = makeContrastProfile(36000);
    const planned = planSections({
      durationMs: 36000,
      bpm: 150,
      offset: 0,
      keys: 4,
      baseStars: 4.5,
      audioProfile: prof,
      breaks: [{ t0: 15500, t1: 19500 }],
      respectCeiling: true,
    });
    expect(planned.some((s) => s.isBreak && s.pattern === 'break')).toBe(true);

    const split = splitSection(planned, planned[0].id, 6000);
    expect(split.length).toBe(planned.length + 1);
    expect(split[0].t1).toBe(6000);
    expect(split[1].t0).toBe(6000);

    const merged = mergeWithNext(split, split[0].id);
    expect(merged.length).toBe(planned.length);

    const edited = updateSectionRange(merged, merged[0].id, 500, 11000, 36000);
    expect(edited[0].t0).toBe(500);
    expect(edited[0].t1).toBe(11000);

    const added = addManualSection(merged, 26000, 32000, { pattern: 'tech', stars: 5.0 });
    expect(added.some((s) => s.t0 === 26000 && s.t1 === 32000 && s.pattern === 'tech')).toBe(true);

    const parsed = parseSectionsArg('0:00-0:12@3.2:ln-hybrid,0:12-0:18:break,0:18-0:36@5.0:jumpstream', 4.0, 36000);
    expect(parsed.length).toBe(3);
    expect(parsed[0].pattern).toBe('ln-hybrid');
    expect(parsed[0].stars).toBe(3.2);
    expect(parsed[1].isBreak).toBe(true);
    expect(parsed[2].pattern).toBe('jumpstream');
  });

  it('enforces strict minNps, maxNps, minChord, maxChord & break constraints without touching outside notes', () => {
    const base = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    // Outside notes before 8000 and after 16000 must stay verbatim
    const outsideBefore = [makeNote(1000, 0), makeNote(2000, 3)];
    const outsideAfter = [makeNote(20000, 1), makeNote(21000, 2)];
    // Sparse inside [8000, 16000): only 4 notes in 8s (0.5 NPS)
    const sparseInside = [makeNote(8000, 0), makeNote(10000, 1), makeNote(12000, 2), makeNote(14000, 3)];
    base.notes = sortNotes([...outsideBefore, ...sparseInside, ...outsideAfter]);

    const raised = enforceSectionConstraints(base, { t0: 8000, t1: 16000, stars: 4.0 }, { minNps: 6.0, maxChord: 2 });
    const insideRaised = raised.map.notes.filter((n) => n.time >= 8000 && n.time < 16000);
    expect(insideRaised.length / 8).toBeGreaterThanOrEqual(5.5);
    expect(raised.report.notesAddedForMinNps).toBeGreaterThan(30);
    // Outside notes untouched
    expect(raised.map.notes.filter((n) => n.time < 8000)).toEqual(outsideBefore);
    expect(raised.map.notes.filter((n) => n.time >= 16000)).toEqual(outsideAfter);
    expect(validate(raised.map).filter((i) => i.severity === 'error').length).toBe(0);

    // Now enforce strict maxNps & maxChord=1 on a dense chord wall
    const dense = createBeatmap({ keys: 7, bpm: 150, offset: 0 });
    const dNotes = [];
    for (let t = 8000; t < 16000; t += 100) dNotes.push(makeNote(t, 0), makeNote(t, 2), makeNote(t, 4), makeNote(t, 6));
    dense.notes = sortNotes([...outsideBefore, ...dNotes, ...outsideAfter]);
    const capped = enforceSectionConstraints(dense, { t0: 8000, t1: 16000, stars: 3.0 }, { maxNps: 6.0, maxChord: 1 });
    const inCapped = capped.map.notes.filter((n) => n.time >= 8000 && n.time < 16000);
    expect(inCapped.length / 8).toBeLessThanOrEqual(6.5);
    const byT = new Map<number, number>();
    for (const n of inCapped) byT.set(n.time, (byT.get(n.time) ?? 0) + 1);
    expect(Math.max(0, ...byT.values())).toBe(1);
    // Hand-balanced survival (NOT all column 0!)
    expect(new Set(inCapped.map((n) => n.column)).size).toBeGreaterThan(2);

    // Break section clears inside cleanly
    const brk = enforceSectionConstraints(dense, { t0: 8000, t1: 16000, isBreak: true, pattern: 'break' }, { maxNps: 0 });
    expect(brk.map.notes.filter((n) => n.time >= 8000 && n.time < 16000).length).toBe(0);
    expect(brk.map.notes.filter((n) => n.time < 8000).length).toBe(2);
  });

  it('stitches sections cleanly (trims crossing LNs, eliminates cross-seam fast jacks, supports 1-section regen across 1K–18K)', () => {
    for (const K of [4, 7, 14]) {
      const base = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const sections: SectionSpec[] = [
        { id: 's1', name: 'Part 1', t0: 0, t1: 8000, mood: 'Groove', isBreak: false, enabled: true, stars: 4.0, pattern: 'stream' },
        { id: 's2', name: 'Part 2', t0: 8000, t1: 16000, mood: 'Climax', isBreak: false, enabled: true, stars: 5.0, pattern: 'jumpstream' },
        { id: 's3', name: 'Part 3', t0: 16000, t1: 24000, mood: 'Calm', isBreak: false, enabled: true, stars: 3.0, pattern: 'ln-hybrid' },
      ];

      // Section 1 has an LN extending past 8000 on col 1 AND a note at 7950 on col 0
      const m1 = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      m1.notes = sortNotes([makeNote(7000, 1, 8600), makeNote(7950, 0)]);

      // Section 2 starts with a note at 8000 on col 0 (50 ms fast jack across seam!) + col 1
      const m2 = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      m2.notes = sortNotes([makeNote(8000, 0), makeNote(8200, 2), makeNote(12000, 1)]);

      // Section 3 untouched notes in base
      base.notes = sortNotes([makeNote(17000, 0), makeNote(18000, K - 1)]);

      const slices = new Map([['s1', m1], ['s2', m2]]);
      const res = stitchSections(base, slices, sections);
      expect(res.seamFixes.lnsTrimmed).toBeGreaterThanOrEqual(1);
      expect(res.seamFixes.seamJacksMoved).toBeGreaterThanOrEqual(1);
      expect(validate(res.map).filter((i) => i.severity === 'error').length).toBe(0);

      // LN on col 1 was trimmed strictly before 8000
      const ln = res.map.notes.find((n) => n.time === 7000 && n.column === 1)!;
      expect(ln.endTime!).toBeLessThan(8000);

      // Note at 8000 moved off col 0 (no 50ms jack across seam) while keeping timestamp 8000
      const at8000 = res.map.notes.find((n) => n.time === 8000)!;
      expect(at8000.column).not.toBe(0);

      // Now regenerate ONLY s2 while keeping s1 and s3 verbatim
      const m2New = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      m2New.notes = sortNotes([makeNote(9000, K - 1), makeNote(10000, 0)]);
      const regen = stitchSections(res.map, new Map([['s2', m2New]]), sections);
      expect(regen.map.notes.some((n) => n.time === 7950 && n.column === 0)).toBe(true); // s1 preserved
      expect(regen.map.notes.some((n) => n.time === 17000 && n.column === 0)).toBe(true); // s3 preserved
      expect(regen.map.notes.some((n) => n.time === 9000 && n.column === K - 1)).toBe(true); // s2 updated
      expect(regen.map.notes.some((n) => n.time === 12000)).toBe(false); // old s2 replaced
    }
  });

  it('keeps chord trimming hand-balanced and preserves V32 Climax patterns in postprocessAiMap', () => {
    const prof = makeContrastProfile(36000);
    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    const notes = [];
    // Dense 3-note chords in Calm [0..12000] and Climax [12000..24000]
    for (let t = 0; t < 24000; t += 120) {
      notes.push(makeNote(t, 0), makeNote(t, 1), makeNote(t, 2));
    }
    map.notes = sortNotes(notes);

    const enforced = enforceSectionCeilings(map, prof, { bpm: 150, keys: 4, respectCeiling: true });
    const calmNotes = enforced.map.notes.filter((n) => n.time < 12000);
    // Jack-aware, hand-balanced chord trimming uses multiple columns instead of col-0 spam
    expect(new Set(calmNotes.map((n) => n.column)).size).toBeGreaterThanOrEqual(3);

    // postprocessAiMap (calmOnly) leaves Climax [12000..24000] neural notes completely intact
    const beforeClimax = map.notes.filter((n) => n.time >= 12000 && n.time < 24000).length;
    const post = postprocessAiMap(writeOsu(map), { keys: 4, stars: 5.0, audioProfile: prof, bpm: 150, respectCeiling: true });
    const afterClimax = post.map.notes.filter((n) => n.time >= 12000 && n.time < 24000).length;
    expect(afterClimax).toBe(beforeClimax);
  });
});
