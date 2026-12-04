import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, getKeys, type Beatmap } from '../src/core/beatmap';
import { analyzeShapes, shapeMixOf, shapeMixDistance, MIX_SHAPES } from '../src/analysis/shapes';
import { rankedShapeDefault, normalizeMix, mixToAiTags } from '../src/ui/shapemix';
import { layoutsFor } from '../src/automap/generate';
import { aiBestOf } from '../src/ai/bestof';

/** a chart from rows of columns, one row per 1/4 beat at 180 BPM */
function chart(keys: number, rows: number[][], step = 1 / 4): Beatmap {
  const m = createBeatmap({ keys, bpm: 180, offset: 0 });
  const beat = 60000 / 180;
  rows.forEach((cols, i) => { for (const c of cols) m.notes.push(makeNote(Math.round(i * step * beat), c)); });
  return m;
}
const repeat = (rows: number[][], n: number) => Array.from({ length: n }, () => rows).flat();
const main = (m: Beatmap) => { const s = analyzeShapes(m).share; return Object.entries(s).sort((a, b) => b[1] - a[1])[0][0]; };

describe('shape analysis', () => {
  it('names alternating figures by their geometry, whatever their chord sizes', () => {
    expect(main(chart(7, repeat([[1], [5]], 8)))).toBe('trill');
    expect(main(chart(7, repeat([[0, 1], [4, 5]], 8)))).toBe('jumptrill');
    expect(main(chart(7, repeat([[0, 6], [1, 5]], 8)))).toBe('splittrill');
    expect(main(chart(7, repeat([[2, 4], [3, 5]], 8)))).toBe('bracket');
    // a jumptrill whose chords change size from row to row is still a jumptrill
    expect(main(chart(7, repeat([[0, 1], [4, 5, 6], [0, 1, 2], [4, 5]], 4)))).toBe('jumptrill');
  });
  it('finds rolls, chord stairs, anchors and chordjacks', () => {
    expect(main(chart(7, repeat([[0], [1], [2], [3], [4], [5], [6]], 3)))).toBe('roll');
    expect(main(chart(7, repeat([[0, 1], [2, 3], [4, 5], [2, 3]], 5)))).toBe('chordroll');
    expect(main(chart(7, repeat([[3], [0, 1], [3], [5, 6], [3], [1, 2], [3], [4, 5]], 3)))).toBe('anchor');
    expect(main(chart(7, repeat([[0, 2, 4], [0, 3, 5], [1, 3, 6], [1, 4, 6]], 4)))).toBe('chordjack');
  });
  it('marks rows with nothing within half a beat as slow', () => {
    expect(main(chart(7, repeat([[1], [4]], 6), 1))).toBe('slow');
  });
  it('measures movement, hands and symmetry', () => {
    const d = analyzeShapes(chart(7, repeat([[0, 6], [1, 5]], 8))).dims;
    expect(d.symmetricChords).toBe(1);
    expect(d.twoHands).toBe(1);
    expect(analyzeShapes(chart(7, repeat([[3], [3]], 4))).dims.jacks).toBeGreaterThan(0.9);
  });
  it('turns shapes into a mix that sums to 1', () => {
    const mix = shapeMixOf(analyzeShapes(chart(7, repeat([[0, 1], [4, 5]], 8))).share);
    expect(MIX_SHAPES.reduce((s, k) => s + mix[k], 0)).toBeCloseTo(1);
  });

  it('measures total variation and uses the explicit mix ahead of ranked in select mode', async () => {
    const map = chart(7, repeat([[1], [5]], 8));
    const got = shapeMixOf(analyzeShapes(map).share);
    expect(shapeMixDistance(map, got)).toBeCloseTo(0);
    expect(shapeMixDistance(map, normalizeMix({ chordroll: 5 }))).toBeCloseTo(1);
    expect(shapeMixDistance(chart(7, []), got)).toBeUndefined();
    const opts = {
      mode: 'select' as const, analyze: () => undefined, post: () => ({ map }),
      start: () => ({ done: Promise.resolve({ osuText: '', log: [] }) }),
    };
    const ai = { audioPath: 'unused', keys: 7 };
    const baseline = await aiBestOf(1, ai, 5.5, opts);
    const ranked = await aiBestOf(1, ai, 5.5, { ...opts, shapeDistance: true });
    const custom = await aiBestOf(1, ai, 5.5, { ...opts, shapeDistance: true, shapeMix: { chordroll: 5 } });
    const target = rankedShapeDefault(7, 5.5)!.mix;
    expect(baseline.scores[0] - ranked.scores[0]).toBeCloseTo(shapeMixDistance(map, normalizeMix(target))!);
    expect(baseline.scores[0] - custom.scores[0]).toBeCloseTo(1);
  });
});

describe('shape mix panel', () => {
  it('defaults to the ranked mix of the key count, or the nearest one with data', () => {
    const d7 = rankedShapeDefault(7, 5.5)!;
    expect(d7.fromKeys).toBe(7);
    expect(d7.transferred).toBe(false);
    const d9 = rankedShapeDefault(11, 4)!; // no ranked 11K mix: the nearest key count with data
    expect(d9.transferred).toBe(true);
    expect(MIX_SHAPES.reduce((s, k) => s + d9.mix[k], 0)).toBeCloseTo(1, 1);
  });
  it('translates a mix into the closest AI tags', () => {
    const ranked = rankedShapeDefault(7, 5.5)!.mix;
    const t = mixToAiTags({ chordjack: 50, stream: 10, jumptrill: 40 }, ranked, 7);
    expect(t.want).toContain('style/chordjack');
    expect(t.avoid).toContain('style/chordstream');
    expect(normalizeMix({ stream: 1, trill: 3 }).trill).toBeCloseTo(0.75);
  });
  it('offers the layouts each key count has', () => {
    expect(layoutsFor(4)).toEqual(['standard']);
    expect(layoutsFor(7)).toEqual(['standard', 'middle-left', 'middle-right']);
    expect(layoutsFor(8)).toEqual(['standard', 'scratch', 'coop']);
    expect(layoutsFor(12)).toEqual(['standard', 'coop']);
    expect(getKeys(chart(7, [[0]]))).toBe(7);
  });
});
