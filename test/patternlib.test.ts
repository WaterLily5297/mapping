/**
 * Tests for the Pattern Reference Library & Arrangement Engine (1K–18K), interactive reference SVG,
 * section SV dynamics templates, postprocess step trace, and Studio section reference linking.
 */
import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu } from '../src/core/beatmap';
import { validate } from '../src/tools/transforms';
import { applySectionSvTemplate, svPoints } from '../src/tools/sv';
import { MANIA_DESCRIPTORS } from '../src/ai/descriptors';
import { SECTION_PATTERNS, applyReferencePatternToSection, applySectionReferenceFlow, harmonizeRecurringSections, type SectionSpec } from '../src/ai/sections';
import { postprocessAiMap } from '../src/ai/postprocess';
import { alignLnTailsToHarmonicDecay } from '../src/automap/longnotes';
import type { AudioProfile } from '../src/automap/audiofeatures';
import {
  BUILTIN_PATTERN_LIBRARY,
  adaptPatternToKeys,
  applyArrangementToSelection,
  evaluatePatternMetrics,
  extractReferenceFromNotes,
  filterReferences,
  findSimilarReferences,
  insertReferenceAtCursor,
  materializePattern,
} from '../src/analysis/patternlib';
import { referencePatternSvg } from '../src/ui/svgviz';

describe('Pattern Reference Library (1K–18K)', () => {
  it('validates every built-in reference against V32 descriptors and section presets', () => {
    const validPresetIds = new Set(SECTION_PATTERNS.map((p) => p.id));
    const validTags = new Set(MANIA_DESCRIPTORS.map((d) => d.tag.trim()));
    expect(BUILTIN_PATTERN_LIBRARY.length).toBeGreaterThanOrEqual(20);
    const ids = new Set<string>();
    for (const ref of BUILTIN_PATTERN_LIBRARY) {
      expect(ids.has(ref.id)).toBe(false);
      ids.add(ref.id);
      expect(ref.notes.length).toBeGreaterThan(0);
      expect(ref.nativeKeys).toBeGreaterThanOrEqual(1);
      expect(ref.nativeKeys).toBeLessThanOrEqual(18);
      expect(validPresetIds.has(ref.sectionPreset as never)).toBe(true);
      for (const tag of ref.v32Tags) {
        expect(validTags.has(tag.trim())).toBe(true);
      }
      if (ref.antiPattern) {
        expect(ref.antiPattern.notes.length).toBeGreaterThan(0);
        expect(ref.antiPattern.flaw.length).toBeGreaterThan(10);
      }
    }
    // Includes Good vs Bad modding contrasts
    expect(BUILTIN_PATTERN_LIBRARY.filter((r) => r.antiPattern).length).toBeGreaterThanOrEqual(4);
  });

  it('adapts every built-in pattern cleanly across all key counts 1K–18K with mirror & shift', () => {
    const sampleRefs = [
      BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'staircase-asc-desc')!,
      BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'handstream-pulse')!,
      BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'split-hand-chords')!,
      BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'ln-inverse-gap')!,
    ];
    for (const ref of sampleRefs) {
      for (let K = 1; K <= 18; K++) {
        const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, K, { mirror: K % 2 === 0, shift: K % 3 });
        expect(adapted.length).toBeGreaterThan(0);
        const byBeat = new Map<number, Set<number>>();
        for (const rn of adapted) {
          expect(rn.col).toBeGreaterThanOrEqual(0);
          expect(rn.col).toBeLessThan(K);
          const q = Math.round(rn.beat * 48);
          const cols = byBeat.get(q) ?? new Set<number>();
          expect(cols.has(rn.col)).toBe(false);
          cols.add(rn.col);
          byBeat.set(q, cols);
        }
        const mat = materializePattern(adapted, 170, 0, K);
        expect(mat.length).toBeGreaterThan(0);
      }
    }
  });

  it('computes live objective metrics (NPS, chord, LN, hand balance, kinematics) for 1K, 4K, 7K, 14K', () => {
    const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'jumpstream-half')!;
    for (const K of [1, 4, 7, 14]) {
      const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, K);
      const m = evaluatePatternMetrics(adapted, K, 180, ref.beats);
      expect(m.noteCount).toBeGreaterThan(0);
      expect(m.nps).toBeGreaterThan(0);
      expect(m.leftShare + m.rightShare).toBeCloseTo(1, 3);
      expect(m.kinematics.kinematicsScore).toBeGreaterThanOrEqual(0);
    }
  });

  it('extracts personal references from selections and matches similar references accurately', () => {
    const map = createBeatmap({ keys: 4, bpm: 180, offset: 0, title: 'Test' });
    const beatMs = 60000 / 180;
    // Build a 4-beat LN hybrid selection
    map.notes = sortNotes([
      makeNote(0, 0, Math.round(beatMs)),
      makeNote(Math.round(beatMs * 0.5), 2),
      makeNote(Math.round(beatMs * 1), 3, Math.round(beatMs * 2)),
      makeNote(Math.round(beatMs * 1.5), 1),
      makeNote(Math.round(beatMs * 2), 0, Math.round(beatMs * 3)),
      makeNote(Math.round(beatMs * 2), 2, Math.round(beatMs * 3)),
      makeNote(Math.round(beatMs * 3), 1, Math.round(beatMs * 3.75)),
    ]);

    const extracted = extractReferenceFromNotes(map.notes, map, { name: 'My LN Phrase' });
    expect(extracted.source).toBe('user');
    expect(extracted.category).toBe('ln');
    expect(extracted.nativeKeys).toBe(4);
    expect(extracted.notes.length).toBe(map.notes.length);

    const matches = findSimilarReferences(map.notes, map, BUILTIN_PATTERN_LIBRARY, 4, 4);
    expect(matches.length).toBe(4);
    expect(matches[0].ref.category).toBe('ln');
    expect(matches[0].score).toBeGreaterThan(0.6);

    // Filter search works across aliases & categories
    expect(filterReferences(BUILTIN_PATTERN_LIBRARY, { category: 'contrast' }).length).toBeGreaterThanOrEqual(3);
    expect(filterReferences(BUILTIN_PATTERN_LIBRARY, { text: '階段' }).some((r) => r.id === 'staircase-asc-desc')).toBe(true);
  });

  it('rearranges Editor selection columns while preserving exact original timestamps and LN durations', () => {
    for (const K of [4, 7, 14]) {
      const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'staircase-asc-desc')!;
      const sel = sortNotes(
        Array.from({ length: 16 }, (_, i) => makeNote(1000 + i * 100, 0, i % 4 === 0 ? 1000 + i * 100 + 180 : undefined)),
      );
      const arranged = applyArrangementToSelection(sel, ref, K);
      expect(arranged.length).toBe(sel.length);
      // Exact timestamps and LN durations unchanged
      expect(arranged.map((n) => n.time)).toEqual(sel.map((n) => n.time));
      expect(arranged.map((n) => (n.endTime !== undefined ? n.endTime - n.time : 0))).toEqual(
        sel.map((n) => (n.endTime !== undefined ? n.endTime - n.time : 0)),
      );
      // Eliminated the column-0 spam by distributing across multiple lanes
      expect(new Set(arranged.map((n) => n.column)).size).toBeGreaterThanOrEqual(Math.min(K, 4));
    }
  });

  it('inserts a reference cleanly at Editor cursor without validation errors', () => {
    const map = createBeatmap({ keys: 7, bpm: 160, offset: 0 });
    // Pre-existing LN crossing into the insertion boundary (t=2000)
    map.notes = [makeNote(1000, 0, 2400), makeNote(5000, 3)];
    const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'jumpstream-half')!;
    const { next, inserted } = insertReferenceAtCursor(map, ref, 2000, { divisor: 4 });
    expect(inserted.length).toBeGreaterThan(0);
    expect(validate(next).filter((i) => i.severity === 'error')).toEqual([]);
    // Outside note at 5000 preserved
    expect(next.notes.some((n) => n.time === 5000 && n.column === 3)).toBe(true);
  });

  it('renders crisp interactive reference SVG across 1K–18K including co-op, flow arrows, flaws & playhead', () => {
    const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'contrast-chord-hand-overload')!;
    for (const K of [1, 4, 7, 14, 18]) {
      const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, K);
      const svg = referencePatternSvg(adapted, K, {
        beats: ref.beats,
        showFlow: true,
        showBeatLabels: true,
        playheadBeat: 1.5,
      });
      expect(svg).toContain('<svg ');
      expect(svg).toContain('rv-playhead');
      if (K > 10) expect(svg).toContain('pv-coop');
    }
    const badSvg = referencePatternSvg(ref.antiPattern!.notes, 7, { badTone: true, showFlow: true });
    expect(badSvg).toContain('viz-ref-bad');
    expect(badSvg).toContain('rv-flaw');
  });

  it('links PatternReference cleanly into Studio SectionSpec and preserves timestamps on flow apply', () => {
    const sec: SectionSpec = {
      id: 'sec-1',
      name: 'Chorus',
      t0: 1000,
      t1: 5000,
      mood: 'Climax',
      isBreak: false,
      enabled: true,
      stars: 4.5,
      pattern: 'auto',
    };
    const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === 'jumpstream-half')!;
    const linked = applyReferencePatternToSection(sec, ref);
    expect(linked.pattern).toBe('jumpstream');
    expect(linked.referencePatternId).toBe('jumpstream-half');
    expect(linked.tags).toEqual(ref.v32Tags);

    const map = createBeatmap({ keys: 4, bpm: 160, offset: 0 });
    map.notes = sortNotes([
      makeNote(200, 0),
      ...Array.from({ length: 12 }, (_, i) => makeNote(1200 + i * 150, 0)),
      makeNote(6000, 3),
    ]);
    const flowed = applySectionReferenceFlow(map, linked);
    expect(flowed.notes.map((n) => n.time)).toEqual(map.notes.map((n) => n.time));
    expect(flowed.notes.find((n) => n.time === 200)?.column).toBe(0);
    expect(flowed.notes.find((n) => n.time === 6000)?.column).toBe(3);
  });

  it('applies Ranked-safe dynamic SV section templates without touching red lines or notes', () => {
    const map = createBeatmap({ keys: 4, bpm: 160, offset: 0 });
    map.notes = [makeNote(500, 0), makeNote(4000, 2), makeNote(9000, 3)];
    const { map: next, added } = applySectionSvTemplate(
      map,
      [
        { startMs: 0, endMs: 3000, mood: 'Calm' },
        { startMs: 3000, endMs: 6000, mood: 'Build' },
        { startMs: 6000, endMs: 10000, mood: 'Climax' },
      ],
      'subtle-dynamics',
    );
    expect(added).toBeGreaterThanOrEqual(4);
    expect(svPoints(next).length).toBeGreaterThanOrEqual(4);
    expect(next.notes).toEqual(map.notes);
    expect(next.timingPoints.filter((tp) => tp.uninherited).length).toBe(1);
  });

  it('records step-by-step trace inside postprocessAiMap', () => {
    const map = createBeatmap({ keys: 4, bpm: 170, offset: 0 });
    map.notes = sortNotes(Array.from({ length: 40 }, (_, i) => makeNote(500 + i * 100, i % 4)));
    const res = postprocessAiMap(writeOsu(map), { keys: 4, stars: 4 });
    expect(Array.isArray(res.trace)).toBe(true);
    expect(res.trace!.map((t) => t.step)).toEqual([
      'fixOverlaps',
      'breakFastJacks',
      'calmCeilingTrim',
      'sameAudioCounts',
      'harmonicLnTails',
      'alignLnReleases',
      'motifSymmetry',
      'varyRepetition',
    ]);
  });

  it('trims LNs stretching into harmonic silence while preserving active sustained LNs', () => {
    const map = createBeatmap({ keys: 4, bpm: 120, offset: 0 }); // beat = 500ms
    // LN 1: starts at 0ms (harmonic active), ends at 2000ms, harmonic drops at 800ms -> should trim
    // LN 2: starts at 3000ms, ends at 4500ms, harmonic stays strong -> should NOT trim
    map.notes = [makeNote(0, 0, 2000), makeNote(3000, 2, 4500)];
    const bins = 50; // 100ms per bin over 5000ms
    const harmonic = Array.from({ length: bins }, (_, i) => (i < 8 ? 0.8 : i < 25 ? 0.03 : 0.75));
    const energy = Array.from({ length: bins }, (_, i) => (i < 8 ? 0.85 : i < 25 ? 0.05 : 0.8));
    const zeros = new Array<number>(bins).fill(0);
    const profile: AudioProfile = {
      durationMs: 5000,
      bins,
      hasStereo: false,
      tracks: {
        subBass: zeros, lowMid: zeros, vocalMid: harmonic, highAir: zeros,
        percussive: zeros, harmonic, pan: zeros, width: zeros, brightness: zeros, novelty: zeros, energy,
      },
      summary: {
        bandShare: { subBass: 0.2, lowMid: 0.2, vocalMid: 0.4, highAir: 0.2 },
        percussiveShare: 0.3, harmonicShare: 0.7, stereoWidth: 0, panBias: 0, brightness: 0.5, dynamicRangeDb: 12,
        subdivision: { halfBeat: 0.5, quarterBeat: 0.3, triplet: 0.1, fastBurst: 0.1, syncopation: 0.2, dominant: '1/2' },
      },
      sections: [],
    };
    const trimmed = alignLnTailsToHarmonicDecay(map, profile);
    expect(trimmed).toBe(1);
    expect(map.notes[0].time).toBe(0);
    expect(map.notes[0].endTime!).toBeLessThan(1500);
    expect(map.notes[0].endTime!).toBeGreaterThanOrEqual(500);
    expect(map.notes[1].endTime).toBe(4500);
  });

  it('harmonizes recurring cluster sections (B1 -> B2) with mirrored continuity and intact timestamps', () => {
    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0 }); // beat = 400ms
    const secA: SectionSpec = {
      id: 's1', name: 'Chorus B1', t0: 0, t1: 4000, mood: 'Climax', isBreak: false, enabled: true,
      stars: 4, pattern: 'stream', clusterId: 2, occurrence: 1,
    };
    const secB: SectionSpec = {
      id: 's2', name: 'Chorus B2', t0: 8000, t1: 12000, mood: 'Climax', isBreak: false, enabled: true,
      stars: 4, pattern: 'stream', clusterId: 2, occurrence: 2,
    };
    const colsA = [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1];
    const colsB = [0, 2, 1, 3, 0, 2, 1, 3, 0, 2, 1, 3];
    map.notes = sortNotes([
      ...colsA.map((c, i) => makeNote(i * 200, c)),
      ...colsB.map((c, i) => makeNote(8000 + i * 200, c)),
    ]);
    const beforeTimes = map.notes.map((n) => n.time);
    const { map: next, report } = harmonizeRecurringSections(map, [secA, secB]);
    expect(next.notes.map((n) => n.time)).toEqual(beforeTimes);
    expect(report.sectionsLinked).toBe(1);
    expect(report.notesRehomed).toBeGreaterThan(0);
    // First note of B2 should now mirror B1's first column (0 -> 3)
    expect(next.notes.find((n) => n.time === 8000)?.column).toBe(3);
  });
});
