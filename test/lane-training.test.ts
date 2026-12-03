import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { blendLaneWeights, laneCandidateWeights, selectLaneShare, summarizePairedLaneSongs } from '../scripts/bench/lib/lane-validation';

describe('lane model inner validation', () => {
  it('keeps the prior when every fitted share is worse', () => {
    const result = selectLaneShare([{ rows: 10, losses: [10, 11, 12, 13, 14] }]);
    expect(result.selectedShare).toBe(0);
    expect(result.candidates[0]).toEqual({ share: 0, nll: 1 });
  });

  it('prefers the prior on ties, including floating point round-off', () => {
    expect(selectLaneShare([{ rows: 10, losses: [10, 10, 10, 10, 10] }]).selectedShare).toBe(0);
    expect(selectLaneShare([{ rows: 10, losses: [10, 10 - 1e-13, 10, 10, 10] }]).selectedShare).toBe(0);
    expect(selectLaneShare([{ rows: 10, losses: [10, 9, 9, 9, 9] }]).selectedShare).toBe(0.25);
  });

  it('weights validation folds by transitions instead of averaging fold means', () => {
    // The small fold strongly prefers fitting, but most validation transitions do not.
    const folds = [{ rows: 1, losses: [10, 0, 0, 0, 0] }, { rows: 100, losses: [100, 120, 130, 140, 150] }];
    expect(selectLaneShare(folds).selectedShare).toBe(0);
    expect(selectLaneShare(folds).candidates[0].nll).toBeCloseTo(110 / 101);
    expect(selectLaneShare([...folds].reverse()).selectedShare).toBe(0);
  });

  it.each([NaN, Infinity, -Infinity, -1])('fails closed on an invalid candidate loss (%s)', (loss) => {
    expect(() => selectLaneShare([{ rows: 10, losses: [10, 11, loss, 13, 14] }])).toThrow(/validation loss/);
  });

  it('rejects empty or incomplete validation evidence', () => {
    expect(() => selectLaneShare([])).toThrow(/validation fold/);
    expect(() => selectLaneShare([{ rows: 0, losses: [0, 0, 0, 0, 0] }])).toThrow(/transition count/);
    expect(() => selectLaneShare([{ rows: 1, losses: [1, 2] }])).toThrow(/Missing share losses/);
  });

  it('preserves exact prior weights at share zero and rejects invalid blends', () => {
    const prior = [0.123456789, -0.987654321];
    const selected = blendLaneWeights(prior, [2, 3], 0);
    expect(selected).toEqual(prior);
    expect(selected).not.toBe(prior);
    expect(laneCandidateWeights(prior, [2, 3], 0)).toEqual(prior);
    expect(laneCandidateWeights(prior, [2, 3], 1)).toEqual([2, 3]);
    expect(laneCandidateWeights(prior, [0.123456789, -0.987654321], 0.5)).toEqual([0.1235, -0.9877]);
    expect(() => blendLaneWeights(prior, [NaN, 3], 0)).toThrow(/fitted weights/);
    expect(() => blendLaneWeights(prior, [2], 0.5)).toThrow(/prior weights/);
    expect(() => blendLaneWeights(prior, [2, 3], 1.1)).toThrow(/share/);
  });
});

describe('lane model held-out reporting', () => {
  it('reports paired song changes and reproducible mapper-cluster uncertainty', () => {
    const songs = [
      { audioHash: 'a', mapperId: 5, priorNll: 2, selectedNll: 1 },
      { audioHash: 'b', mapperId: 5, priorNll: 3, selectedNll: 2 },
      { audioHash: 'c', mapperId: 10, priorNll: 1, selectedNll: 2 },
    ];
    const result = summarizePairedLaneSongs(songs);
    expect(result.meanSongDeltaNll).toBeCloseTo(-1 / 3);
    expect(result).toMatchObject({ songs: 3, mappers: 2, improvedSongs: 2, worsenedSongs: 1, unchangedSongs: 0, bootstrapUnit: 'mapper' });
    expect(result.bootstrapCi95).toEqual([-1, 1]);
    expect(summarizePairedLaneSongs(songs)).toEqual(result);
  });

  it('does not manufacture uncertainty from several songs by a single mapper', () => {
    const result = summarizePairedLaneSongs([
      { audioHash: 'a', mapperId: 5, priorNll: 2, selectedNll: 1 },
      { audioHash: 'b', mapperId: 5, priorNll: 3, selectedNll: 2 },
    ]);
    expect(result.bootstrapCi95).toBeNull();
    expect(result.bootstrapSamples).toBe(0);
  });

  it('rejects duplicate songs and non-finite held-out evidence', () => {
    const song = { audioHash: 'same', mapperId: 5, priorNll: 2, selectedNll: 1 };
    expect(() => summarizePairedLaneSongs([song, song])).toThrow(/unique/);
    expect(() => summarizePairedLaneSongs([{ ...song, selectedNll: Infinity }])).toThrow(/finite/);
  });
});

/** Deliberately small corpus: validates selection and isolation, not musical quality. */
function chart(creatorId: number, alternating = false, gapMs = 100) {
  const hitObjects = Array.from({ length: 180 }, (_, i) => `${alternating && i % 2 ? 448 : 64},192,${i * gapMs},1,0,0:0:0:0:`).join('\n');
  return {
    beatmap_id: creatorId, creator_id: creatorId, audio_hash: `song-${creatorId}`, mode: 3, approved: 1,
    approved_date: '2020-01-01', difficultyrating: 3, rating: 9, diff_size: 4,
    content: `osu file format v14\n\n[General]\nMode:3\n\n[Difficulty]\nCircleSize:4\n\n[TimingPoints]\n0,500,4,2,0,100,1,0\n\n[HitObjects]\n${hitObjects}\n`,
  };
}

describe('lane trainer CLI regression', () => {
  it('retains an optimal prior exactly and never selects a blend using outer holdout songs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'maniamap-lane-fit-'));
    try {
      const baseline = join(directory, 'baseline.json'), corpus = join(directory, 'corpus.jsonl'), output = join(directory, 'output.json');
      const prior = [0.123456789, 0, 0, 100, 0, 0, 0, 0, 0, 0];
      writeFileSync(baseline, JSON.stringify({ 4: prior }));
      const run = (alternating: boolean) => {
        // Mapper IDs 1, 6 and 11 populate the three inner folds; mapper 5 is outer holdout.
        writeFileSync(corpus, [chart(1), chart(6), chart(11), chart(5, alternating)].map((value) => JSON.stringify(value)).join('\n'));
        const stdout = execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../scripts/bench/train-lane-model.ts', import.meta.url)), '--keys=4', `--baseline=${baseline}`, output, corpus], { encoding: 'utf8', timeout: 15000 });
        return { report: JSON.parse(stdout.trim()), weights: JSON.parse(readFileSync(output, 'utf8')) };
      };
      const first = run(false), changedHoldout = run(true);
      expect(first.weights['4']).toEqual(prior);
      expect(changedHoldout.weights).toEqual(first.weights);
      expect(first.report.selectedShare).toBe(0);
      expect(changedHoldout.report.validation).toEqual(first.report.validation);
      expect(changedHoldout.report.priorNll).toBeGreaterThan(first.report.priorNll);
      expect(first.report.perSong).toHaveLength(1);
      expect(first.report.perSong[0]).toMatchObject({ audioHash: 'song-5', mapperId: 5, rows: 179 });
      expect(first.report.pairedVsPrior.bootstrapCi95).toBeNull();
      expect(first.report.trained).toBe(first.report.priorNll);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it('distinguishes admitted held-out charts from songs and mappers with scored transitions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'maniamap-lane-population-'));
    try {
      const baseline = join(directory, 'baseline.json'), corpus = join(directory, 'corpus.jsonl'), output = join(directory, 'output.json');
      writeFileSync(baseline, JSON.stringify({ 4: [0, 0, 0, 100, 0, 0, 0, 0, 0, 0] }));
      // Mapper 10 passes the 180-note admission gate, but every 900 ms gap is ineligible.
      writeFileSync(corpus, [chart(1), chart(6), chart(11), chart(5), chart(10, false, 900)].map((value) => JSON.stringify(value)).join('\n'));
      const stdout = execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../scripts/bench/train-lane-model.ts', import.meta.url)), '--keys=4', `--baseline=${baseline}`, output, corpus], { encoding: 'utf8', timeout: 15000 });
      const report = JSON.parse(stdout.trim());
      expect(report.train).toMatchObject({ songs: 3, mappers: 3, scoredSongs: 3, scoredMappers: 3 });
      expect(report.heldOut).toEqual({ songs: 2, mappers: 2, scoredSongs: 1, scoredMappers: 1, rows: 179 });
      expect(report.perSong).toHaveLength(report.heldOut.scoredSongs);
      expect(report.perSong[0]).toMatchObject({ audioHash: 'song-5', mapperId: 5, rows: 179 });
      expect(report.pairedVsPrior).toMatchObject({ songs: report.heldOut.scoredSongs, mappers: report.heldOut.scoredMappers });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
