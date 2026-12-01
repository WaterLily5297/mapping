import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { LoopGuard, safeFoldBpm } from '../src/core/guard';
import { aiBestOf } from '../src/ai/bestof';
import { barsOf } from '../src/automap/phrases';
import { createBeatmap, makeNote, writeOsu } from '../src/core/beatmap';
import { analyze } from '../src/automap/analysis';

describe('Loop & OOM safety guards + SQL corpus parser', () => {
  it('LoopGuard enforces maxIterations and convergence cleanly', () => {
    const g = new LoopGuard({ maxIterations: 5, maxMs: 10_000 });
    let count = 0;
    while (g.step()) count++;
    expect(count).toBe(5);
    expect(g.state().stoppedBy).toBe('max-iterations');

    const gConv = new LoopGuard({ maxIterations: 50, convergenceEps: 1e-3, stagnationLimit: 2 });
    let convSteps = 0;
    while (gConv.step()) {
      convSteps++;
      if (gConv.observe(1.0)) break;
    }
    expect(convSteps).toBe(3);
    expect(gConv.state().stoppedBy).toBe('converged');
  });

  it('safeFoldBpm terminates cleanly on 0, negative, and NaN inputs', () => {
    expect(safeFoldBpm(0, 120)).toBe(0);
    expect(safeFoldBpm(-50, 120)).toBe(-50);
    expect(Number.isNaN(safeFoldBpm(NaN, 120))).toBe(true);
    expect(safeFoldBpm(120, 0)).toBe(120);
    expect(safeFoldBpm(300, 140)).toBe(150);
    expect(safeFoldBpm(70, 140)).toBe(140);
  });

  it('barsOf does not hang on zero or invalid beatLength', () => {
    expect(barsOf([{ time: 5000, beatLength: 0, meter: 4 }], 10_000)).toEqual([]);
    expect(barsOf([{ time: 5000, beatLength: NaN, meter: 4 }], 10_000)).toEqual([]);
  });

  it('aiBestOf respects maxIterations cap and returns best candidate found so far', async () => {
    const dummy = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    dummy.notes = [
      makeNote(500, 0),
      makeNote(750, 1),
      makeNote(1000, 2),
      makeNote(1250, 3),
    ];
    const osuText = writeOsu(dummy);
    const pcm = new Float32Array(22050 * 4);
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 22050);
    const an = analyze(pcm, 22050);
    let calls = 0;
    const res = await aiBestOf(
      100,
      { audio: 'x.wav', keys: 4, stars: 2 } as never,
      2,
      {
        maxIterations: 2,
        start: () => {
          calls++;
          return { done: Promise.resolve({ osuText, outDir: '', log: '' }) as never };
        },
        post: () => ({ map: dummy }),
        analyze: () => an,
      },
    );
    expect(calls).toBe(2);
    expect(res.scores.length).toBe(2);
    expect(res.best.map).toBe(dummy);
  });

  it('prepare-lane-corpus.py SQL parser handles quotes, escapes, binary columns, schema mapping, and rejects malformed rows', () => {
    const out = execFileSync('python3', ['scripts/bench/prepare-lane-corpus.py', '--self-test'], {
      cwd: `${__dirname}/..`,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    expect(parsed.self_test).toBe('ok');
    expect(parsed.rows_kept).toBe(2);
    expect(parsed.rows_rejected).toBe(3);
  });
});
