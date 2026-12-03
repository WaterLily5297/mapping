import { describe, expect, it } from 'vitest';
import { type Beatmap, type Note, createBeatmap, makeNote } from '../src/core/beatmap';
import { starRating } from '../src/analysis/difficulty';
import { guardedFitDifficulty, MAX_FIT_EDIT_SHARE } from '../src/ai/calibrate';
import { fitDifficulty } from '../src/tools/difficultyfit';

function stream(keys: number, count: number, gap: number): Beatmap {
  const map = createBeatmap({ keys, bpm: 120, offset: 0 });
  map.notes = Array.from({ length: count }, (_, i) => makeNote(1000 + i * gap, i % keys));
  return map;
}

const noteKey = (note: Note) => JSON.stringify([
  note.time, note.column, note.endTime, note.hitSound, note.hitSample, note.extraTypeBits,
]);

/** Count actual note additions/removals, including multiplicity and unchanged LN/sample fields. */
function noteChanges(before: Beatmap, after: Beatmap): { added: number; removed: number } {
  const remaining = new Map<string, number>();
  for (const note of before.notes) {
    const key = noteKey(note);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  let added = 0;
  for (const note of after.notes) {
    const key = noteKey(note), count = remaining.get(key) ?? 0;
    if (count) remaining.set(key, count - 1);
    else added++;
  }
  return { added, removed: [...remaining.values()].reduce((sum, count) => sum + count, 0) };
}

describe('guarded star-fit edit budget', () => {
  it('caps a large down-fit that previously removed 106 notes despite an 84-note budget', () => {
    const map = stream(4, 240, 125);
    const original = map.notes.map((note) => ({ ...note }));
    const result = guardedFitDifficulty(map, 0.2, { tolerance: 0.1 });
    const changes = noteChanges(map, result.map);
    const cap = Math.floor(map.notes.length * MAX_FIT_EDIT_SHARE);

    expect(result.removed).toBeGreaterThan(0);
    expect(changes).toEqual({ added: result.added, removed: result.removed });
    expect(result.added + result.removed).toBeLessThanOrEqual(cap);
    expect(result.stars).toBeLessThan(result.startStars);
    expect(result.stars).toBe(starRating(result.map).stars);
    expect(result.reached).toBe(false);
    expect(result.partial).toBe(true);
    expect(map.notes).toEqual(original);
  });

  it('caps a large up-fit that previously added 86 notes despite a 28-note budget', () => {
    const map = stream(7, 80, 250);
    const original = map.notes.map((note) => ({ ...note }));
    const result = guardedFitDifficulty(map, starRating(map).stars + 2, { tolerance: 0.1 });
    const changes = noteChanges(map, result.map);

    expect(result.added).toBeGreaterThan(0);
    expect(changes).toEqual({ added: result.added, removed: result.removed });
    expect(result.added + result.removed).toBeLessThanOrEqual(Math.floor(80 * MAX_FIT_EDIT_SHARE));
    expect(result.stars).toBeGreaterThan(result.startStars);
    expect(result.stars).toBe(starRating(result.map).stars);
    expect(result.reached).toBe(false);
    expect(result.partial).toBe(true);
    expect(map.notes).toEqual(original);
  });

  it.each(['up', 'down'] as const)('honours an explicit zero budget when fitting %s', (direction) => {
    const map = stream(7, 40, 250);
    const target = direction === 'up' ? starRating(map).stars + 2 : 0;
    const result = guardedFitDifficulty(map, target, { maxEditShare: 0, tolerance: 0.02 });

    expect(result.map.notes).toEqual(map.notes);
    expect(result.added + result.removed).toBe(0);
    expect(result.reached).toBe(false);
    expect(result.partial).toBe(true);
  });

  it('rounds fractional budgets down without forcing a minimum one-note edit', () => {
    const map = stream(4, 17, 125);
    const one = guardedFitDifficulty(map, 0, { maxEditShare: 0.1, tolerance: 0.02 });
    const none = guardedFitDifficulty(map, 0, { maxEditShare: 0.05, tolerance: 0.02 });

    expect(one.removed).toBe(1);
    expect(none.added + none.removed).toBe(0);
    expect(none.map.notes).toEqual(map.notes);
    expect(none.partial).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity, -0.25])('does not edit for an invalid share %s', (maxEditShare) => {
    const map = stream(7, 20, 500);
    const result = guardedFitDifficulty(map, starRating(map).stars + 2, { maxEditShare });

    expect(result.map.notes).toEqual(map.notes);
    expect(result.added + result.removed).toBe(0);
    expect(result.partial).toBe(true);
  });

  it('leaves an in-band chart untouched even when the budget is zero', () => {
    const map = stream(4, 40, 125);
    const result = guardedFitDifficulty(map, starRating(map).stars + 0.05, { tolerance: 0.2, maxEditShare: 0 });

    expect(result.map).toBe(map);
    expect(result.untouched).toBe(true);
    expect(result.reached).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.added + result.removed).toBe(0);
  });

  it('keeps the user tolerance band when the budget allows a successful fit', () => {
    const map = stream(4, 240, 125);
    const target = starRating(map).stars - 0.2;
    const result = guardedFitDifficulty(map, target, { tolerance: 0.08 });

    expect(Math.abs(result.stars - target)).toBeLessThanOrEqual(0.08);
    expect(result.aim).toBeGreaterThan(target);
    expect(result.reached).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.added + result.removed).toBeLessThanOrEqual(Math.floor(map.notes.length * MAX_FIT_EDIT_SHARE));
  });

  it('keeps a budgeted result inside the user band even if it misses the narrower internal aim', () => {
    const map = stream(4, 240, 125);
    const atBudget = fitDifficulty(map, 0, { maxEdits: 24, tolerance: 0.001 });
    const target = atBudget.stars - 0.22;
    expect(starRating(map).stars - target).toBeGreaterThan(0.25);
    const result = guardedFitDifficulty(map, target, { tolerance: 0.25, maxEditShare: 0.1 });

    expect(Math.abs(result.stars - target)).toBeLessThanOrEqual(0.25);
    expect(result.reached).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.removed).toBeLessThanOrEqual(24);
  });

  it('distinguishes unavailable clean additions from exhausting the edit budget', () => {
    const map = stream(1, 40, 125);
    const result = guardedFitDifficulty(map, starRating(map).stars + 2);

    expect(result.added + result.removed).toBe(0);
    expect(result.reached).toBe(false);
    expect(result.partial).toBe(false);
  });

  it('allows a note-count budget to tighten the proportional budget without changing existing holds', () => {
    const map = stream(7, 80, 500);
    map.notes[0].endTime = map.notes[0].time + 125;
    map.notes[0].hitSample = '1:2:3:40:custom.wav';
    const result = guardedFitDifficulty(map, starRating(map).stars + 2, { maxEdits: 3, maxEditShare: 0.5 });

    expect(result.added).toBe(3);
    expect(noteChanges(map, result.map)).toEqual({ added: 3, removed: 0 });
    expect(result.partial).toBe(true);
  });

  it.each([NaN, Infinity, -1])('does not loosen the guard for an invalid note-count budget %s', (maxEdits) => {
    const map = stream(7, 20, 500);
    const result = guardedFitDifficulty(map, starRating(map).stars + 2, { maxEdits });

    expect(result.added + result.removed).toBe(0);
    expect(result.map.notes).toEqual(map.notes);
    expect(result.partial).toBe(true);
  });
});

describe('difficulty fitter hard note-count budget', () => {
  it.each(['up', 'down'] as const)('limits the %s search itself to the rounded-down count', (direction) => {
    const map = direction === 'up' ? stream(7, 80, 250) : stream(4, 80, 125);
    const target = direction === 'up' ? starRating(map).stars + 2 : 0;
    const result = fitDifficulty(map, target, { maxEdits: 2.9, maxIter: 1, tolerance: 0.02 });

    expect(result.added + result.removed).toBe(2);
    expect(noteChanges(map, result.map)).toEqual({ added: result.added, removed: result.removed });
    expect(result.budgetLimited).toBe(true);
    expect(result.reached).toBe(false);
  });

  it.each([0, NaN, Infinity, -1])('does not edit for zero or invalid count %s', (maxEdits) => {
    const map = stream(7, 20, 500);
    const result = fitDifficulty(map, starRating(map).stars + 2, { maxEdits });

    expect(result.added + result.removed).toBe(0);
    expect(result.map.notes).toEqual(map.notes);
    expect(result.budgetLimited).toBe(true);
  });
});
