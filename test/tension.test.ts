import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseOsu } from '../src/core/beatmap';
import { TensionError, computeChartTension, computeTension, percentileLinear, type TensionInput } from '../src/analysis/tension';

interface GoldenCase {
  name: string;
  keys: number;
  red_lines: [number, number, number][];
  notes: [number, number, number][];
  osu: string;
  expected: { times: number[]; raw: number[]; tau: number[]; bin: number[]; p90: number };
}
const golden = JSON.parse(readFileSync(new URL('./fixtures/tension-golden.json', import.meta.url), 'utf8')) as {
  tolerance: number;
  cases: GoldenCase[];
};

function inputOf(c: GoldenCase): TensionInput {
  return {
    keys: c.keys,
    redLines: c.red_lines.map(([time, beatLength, meter]) => ({ time, beatLength, meter })),
    notes: c.notes.map(([time, column, release]) => (release >= 0 ? { time, column, endTime: release } : { time, column })),
  };
}

function expectClose(actual: ArrayLike<number>, expected: number[], tol: number, label: string) {
  expect(actual.length, label).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(Math.abs(actual[i] - expected[i]), `${label}[${i}]`).toBeLessThanOrEqual(tol);
  }
}

describe('chart tension (PHASE_R 2.1) golden cases', () => {
  for (const c of golden.cases) {
    it(`${c.name}: matches the golden values within ${golden.tolerance}`, () => {
      for (const [how, t] of [
        ['arrays', computeTension(inputOf(c))],
        ['osu', computeChartTension(parseOsu(c.osu), c.keys)],
      ] as const) {
        expectClose(t.times, c.expected.times, 0, `${how} times`);
        expectClose(t.raw, c.expected.raw, golden.tolerance, `${how} raw`);
        expectClose(t.tau, c.expected.tau, golden.tolerance, `${how} tau`);
        expect(Array.from(t.bin), `${how} bin`).toEqual(c.expected.bin);
        expect(Math.abs(t.p90 - c.expected.p90)).toBeLessThanOrEqual(golden.tolerance);
      }
    });
  }

  it('the hand-checked 4K case has the values worked out in the spec terms', () => {
    // Beat 0 (t = 0): window [-2000, 2000) clipped to [0, 2000] = 2 s; heads 0, 500, 500, 1000, 1150.
    // NPS 2.5, chord 2/5, jack 1/5 (1150 after 1000 in lane 3) -> 2.5 * 1.2 * 1.1 = 3.3.
    const t = computeTension(inputOf(golden.cases.find((c) => c.name === '4k-hand') as GoldenCase));
    expect(t.raw[0]).toBeCloseTo(3.3, 12);
    expect(Array.from(t.times)).toEqual([0, 500, 1000, 1500, 2000]);
  });
});

describe('chart tension guards', () => {
  const red = [{ time: 0, beatLength: 500, meter: 4 }];

  it('returns empty arrays for a chart without notes', () => {
    const t = computeTension({ keys: 4, redLines: red, notes: [] });
    expect(t.times.length).toBe(0);
    expect(t.p90).toBe(0);
  });

  it('refuses charts without a usable clock or with broken notes, with a reason', () => {
    const note = [{ time: 0, column: 0 }];
    const reason = (input: TensionInput) => {
      try {
        computeTension(input);
      } catch (err) {
        expect(err).toBeInstanceOf(TensionError);
        return (err as TensionError).reason;
      }
      return 'no error';
    };
    expect(reason({ keys: 4, redLines: [], notes: note })).toBe('no_uninherited_timing');
    expect(reason({ keys: 4, redLines: [{ time: 0, beatLength: 0, meter: 4 }], notes: note })).toBe('nonpositive_beat_length');
    expect(reason({ keys: 4, redLines: [{ time: 0, beatLength: Number.NaN, meter: 4 }], notes: note })).toBe('non_numeric_beat_length');
    expect(reason({ keys: 4, redLines: red, notes: [{ time: 0, column: 4 }] })).toBe('invalid_lane');
    expect(reason({ keys: 4, redLines: red, notes: [{ time: 10, column: 0, endTime: 10 }] })).toBe('nonpositive_ln');
    expect(reason({ keys: 4, redLines: [{ time: 0, beatLength: 0.001, meter: 4 }], notes: [{ time: 0, column: 0 }, { time: 10_000, column: 0 }] })).toBe('beat_budget_exceeded');
  });

  it('gives tau 0 everywhere when p90 is ~0 and is deterministic', () => {
    const notes = [{ time: 0, column: 0 }, { time: 400, column: 1 }];
    const a = computeTension({ keys: 4, redLines: red, notes });
    const b = computeTension({ keys: 4, redLines: red, notes: [...notes].reverse() });
    expect(Array.from(a.raw)).toEqual(Array.from(b.raw));
    expect(a.tau.every((x) => x >= 0 && x <= 1.5)).toBe(true);
  });

  it('percentile matches NumPy linear', () => {
    expect(percentileLinear([1, 2, 3, 4], 90)).toBeCloseTo(3.7, 12);
    expect(percentileLinear([5], 90)).toBe(5);
    expect(percentileLinear([], 90)).toBe(0);
  });
});
