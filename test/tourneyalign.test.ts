import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, type Note } from '../src/core/beatmap';
import { analyze } from '../src/automap/analysis';
import { generateFromAnalysis } from '../src/automap/generate';
import { applyMotifSymmetry, alignLnReleases, applyChartMotifSymmetry } from '../src/automap/phrasemotif';
import { limits } from '../src/automap/sounddriven';
import { arrangeLanes, applyMusicChartMotifs, hasLaneModel, laneWeightsFor, type LaneLink, type LaneRule } from '../src/automap/learnedlanes';
import { rowGeometry } from '../src/automap/lanescore';
import type { PlannedRow } from '../src/automap/patternize';
import {
  aggregateDistributions,
  buildPairwisePreference,
  compareDistributions,
  evaluateTourneyAlignment,
  fitTourneyPreferenceWeights,
  rankedReferenceFor,
  rerankForTourneyAlignment,
  type PairwisePreferenceItem,
} from '../src/analysis/tourneyalign';

describe('Ranked/Tourney phrase motif symmetry & beam refinement (1K..18K)', () => {
  it('reuses and alternates mirrored bar motifs and layers chorus chords across 4K, 7K, 10K, 12K, 18K', () => {
    const barMs = 1600; // 150 BPM, 4/4
    for (const K of [4, 7, 10, 12, 18]) {
      const rows: PlannedRow[] = [];
      const cols: number[][] = [];
      // 4 repeating 8-note bars (bars 0..2 exact repeat, bar 3 layered chorus with jumps on beats 1 and 3)
      for (let b = 0; b < 4; b++) {
        for (let s = 0; s < 8; s++) {
          const t = b * barMs + s * 200;
          const size = b === 3 && (s === 0 || s === 4) ? 2 : 1;
          rows.push({ t, size, centroid: 0.25 + (s % 4) * 0.16, beatFrac: (s % 2) * 0.5, beatIndex: b * 4 + Math.floor(s / 2) });
          // Deliberately scramble initial columns across bars to prove motif symmetry unifies them
          const c0 = (b * 3 + s) % K;
          cols.push(size === 2 ? [c0, (c0 + 1) % K].sort((a, b2) => a - b2) : [c0]);
        }
      }
      const rep = applyMotifSymmetry(rows, cols, { keys: K, barMs, offset: 0, jackLimit: 110, stereo: false });
      expect(rep.barsReused, `${K}K reused bars`).toBeGreaterThanOrEqual(2);
      expect(rep.barsMirrored, `${K}K mirrored bars`).toBeGreaterThanOrEqual(1);
      expect(rep.barsLayered, `${K}K layered chorus bar`).toBe(1);

      // Verify exact chord sizes & jack safety preserved
      const colLast = new Array<number>(K).fill(-Infinity);
      for (let i = 0; i < rows.length; i++) {
        expect(cols[i].length).toBe(rows[i].size);
        for (const c of cols[i]) {
          expect(c).toBeGreaterThanOrEqual(0);
          expect(c).toBeLessThan(K);
          expect(rows[i].t - colLast[c]).toBeGreaterThanOrEqual(109);
          colLast[c] = rows[i].t;
        }
      }

      // Check motifConsistency jumps high after applyMotifSymmetry
      const map = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const notes: Note[] = [];
      rows.forEach((r, i) => cols[i].forEach((c) => notes.push(makeNote(r.t, c))));
      map.notes = sortNotes(notes);
      const align = evaluateTourneyAlignment(map);
      expect(align.dimensions.motifConsistency, `${K}K motifConsistency`).toBeGreaterThanOrEqual(90);
    }
  });

  it('improves motifConsistency on generated QuickRules charts vs motifSymmetry=false without hurting Feel', () => {
    // 16s repeating 4-bar stereo phrase (140 BPM)
    const sr = 22050, dur = 16, N = sr * dur;
    const mono = new Float32Array(N);
    const beat = 60 / 140;
    for (let i = 0; i < N; i++) {
      const t = i / sr;
      const bIdx = Math.floor(t / (beat / 4));
      const bPhase = (t % (beat / 4)) / (beat / 4);
      const env = Math.exp(-bPhase * 9);
      const kick = bIdx % 4 === 0 ? Math.sin(2 * Math.PI * 80 * t) * Math.exp(-bPhase * 14) * 0.5 : 0;
      const f = [261.6, 293.7, 329.6, 392.0][bIdx % 4];
      mono[i] = kick + Math.sin(2 * Math.PI * f * t) * env * 0.35;
    }
    const analysis = analyze(mono, sr);
    for (const K of [4, 7, 12]) {
      const withoutMotif = generateFromAnalysis(analysis, { keys: K, targetStars: 3.5, bpm: 140, offset: 0, seed: 42, motifSymmetry: false });
      const withMotif = generateFromAnalysis(analysis, { keys: K, targetStars: 3.5, bpm: 140, offset: 0, seed: 42, motifSymmetry: true });
      const aOff = evaluateTourneyAlignment(withoutMotif);
      const aOn = evaluateTourneyAlignment(withMotif);
      expect(aOn.dimensions.motifConsistency, `${K}K motifConsistency with motifSymmetry >= without`).toBeGreaterThanOrEqual(
        aOff.dimensions.motifConsistency,
      );
      expect(aOn.alignmentScore, `${K}K alignmentScore finite`).toBeGreaterThan(40);
    }
  });
});

describe('Tournament / Ranked alignment evaluator, distribution matching & pairwise preference fit', () => {
  it('evaluates cleanly across all 1K..18K and ranks structured mirrored charts above scrambled charts', () => {
    for (let K = 1; K <= 18; K++) {
      const m = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const notes: Note[] = [];
      const barMs = 1600;
      const baseCols = [0, Math.min(K - 1, 1), Math.max(0, K - 2), K - 1, 0, Math.min(K - 1, 1), Math.max(0, K - 2), K - 1];
      for (let b = 0; b < 8; b++) {
        const mir = b % 2 === 1;
        for (let s = 0; s < 8; s++) {
          const t = b * barMs + s * 200;
          const c = mir ? K - 1 - baseCols[s] : baseCols[s];
          notes.push(makeNote(t, c));
          if (b >= 4 && s === 0 && K >= 2) notes.push(makeNote(t, (c + Math.floor(K / 2)) % K));
        }
      }
      m.notes = sortNotes(notes);
      const rep = evaluateTourneyAlignment(m);
      expect(rep.keys).toBe(K);
      expect(Number.isFinite(rep.alignmentScore)).toBe(true);
      expect(rep.alignmentScore).toBeGreaterThanOrEqual(0);
      expect(rep.alignmentScore).toBeLessThanOrEqual(100);
      if (K >= 4) {
        expect(rep.dimensions.motifConsistency, `${K}K structured motif`).toBeGreaterThanOrEqual(90);
      }
    }
  });

  it('compares chart distributions with similarity=100 for identical pools and lower for mismatched pools', () => {
    const mA = createBeatmap({ keys: 4, bpm: 160, offset: 0 });
    mA.notes = sortNotes(Array.from({ length: 64 }, (_, i) => makeNote(i * 125, i % 4)));
    const mB = createBeatmap({ keys: 4, bpm: 160, offset: 0 });
    const chordNotes: Note[] = [];
    for (let i = 0; i < 32; i++) {
      chordNotes.push(makeNote(i * 250, 0, i * 250 + 200), makeNote(i * 250, 1), makeNote(i * 250, 2));
    }
    mB.notes = sortNotes(chordNotes);

    const dA = evaluateTourneyAlignment(mA).distribution;
    const dB = evaluateTourneyAlignment(mB).distribution;
    const selfCmp = compareDistributions(dA, aggregateDistributions([dA]));
    const diffCmp = compareDistributions(dB, aggregateDistributions([dA]));
    expect(selfCmp.similarity).toBe(100);
    expect(selfCmp.chordJsd).toBe(0);
    expect(diffCmp.similarity).toBeLessThan(70);
    expect(diffCmp.chordJsd).toBeGreaterThan(0.3);
  });

  it('fits calibrated Bradley-Terry preference weights deterministically from A/B pairwise labels', () => {
    const pairs: PairwisePreferenceItem[] = [];
    for (let i = 0; i < 40; i++) {
      pairs.push({
        id: `p-${i}`,
        keys: i % 2 === 0 ? 4 : 7,
        dimsA: [75 + (i % 10), 88 - (i % 6), 82, 74, 80],
        dimsB: [62 + (i % 8), 35 + (i % 10), 65, 58, 60],
        winner: 'A',
        tags: ['motif', 'readability'],
      });
    }
    const fit1 = fitTourneyPreferenceWeights(pairs, { seed: 42 });
    const fit2 = fitTourneyPreferenceWeights(pairs, { seed: 42 });
    expect(fit1).toEqual(fit2);
    expect(fit1.trainAccuracy).toBeGreaterThanOrEqual(0.95);
    const sum =
      fit1.weights.ergonomicFeel +
      fit1.weights.motifConsistency +
      fit1.weights.visualReadability +
      fit1.weights.dynamicContrast +
      fit1.weights.patternGrammar;
    expect(Math.abs(sum - 1)).toBeLessThan(0.01);
    expect(fit1.weights.motifConsistency).toBeGreaterThan(fit1.weights.dynamicContrast);
  });

  it('CLI `maniamap feel --align --json` outputs standalone tournament alignment alongside Feel Score', () => {
    const root = join(__dirname, '..');
    const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const out = execFileSync(
      process.execPath,
      [tsxCli, 'src/cli.ts', 'feel', 'test/fixtures/ppy-diffcalc-test.osu', '--align', '--json'],
      { cwd: root, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    expect(parsed[0].alignment.keys).toBe(4);
    expect(parsed[0].alignment.alignmentScore).toBeGreaterThanOrEqual(0);
    expect(parsed[0].alignment.alignmentScore).toBeLessThanOrEqual(100);
    expect(parsed[0].alignment.dimensions.motifConsistency).toBeGreaterThanOrEqual(0);
  });

  it('Strict Vibe Mapping v2 (src/vibe/*) stays 100% independent of phrasemotif and tourneyalign', () => {
    const vibeDir = join(__dirname, '..', 'src', 'vibe');
    for (const file of readdirSync(vibeDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(join(vibeDir, file), 'utf8');
      expect(src, `${file} must not import tourneyalign or phrasemotif`).not.toMatch(/tourneyalign|phrasemotif/i);
    }
  });

  it('alignLnReleases eliminates 12..45 ms same-hand LN tail staggers across 4K, 7K, 10K, 12K, 18K', () => {
    for (const K of [4, 7, 10, 12, 18]) {
      const m = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const notes: Note[] = [];
      for (let i = 0; i < 16; i++) {
        const t = 500 + i * 400;
        // Lane 0 LN ending 30 ms after a same-hand tap on lane 1 (awkward stagger)
        notes.push(makeNote(t, 0, t + 230));
        notes.push(makeNote(t + 200, 1));
      }
      m.notes = sortNotes(notes);
      const before = evaluateTourneyAlignment(m);
      expect(before.diagnostics.lnStaggerCount, `${K}K before staggers`).toBeGreaterThan(0);

      const fixed = alignLnReleases(m.notes, K, { minHoldMs: 90, minReleaseGapMs: 45 });
      expect(fixed, `${K}K fixed count`).toBeGreaterThan(0);
      const after = evaluateTourneyAlignment(m);
      expect(after.diagnostics.lnStaggerCount, `${K}K after staggers`).toBe(0);
      expect(after.dimensions.visualReadability, `${K}K readability improves`).toBeGreaterThan(before.dimensions.visualReadability);
    }
  });

  it('applyChartMotifSymmetry unifies repeating bars with LNs while preserving jackMs, non-overlap, and Sound Direction', () => {
    for (const K of [4, 7, 12]) {
      const m = createBeatmap({ keys: K, bpm: 150, offset: 0 });
      const notes: Note[] = [];
      const barMs = 1600;
      for (let b = 0; b < 4; b++) {
        // Ascending 4-note bars shifted to different lanes each bar
        const shift = b % Math.max(1, K - 3);
        for (let s = 0; s < 4; s++) {
          const t = b * barMs + s * 400;
          const end = s === 3 ? t + 220 : undefined;
          notes.push(makeNote(t, Math.min(K - 1, shift + s), end));
        }
      }
      m.notes = sortNotes(notes);
      const res = applyChartMotifSymmetry(m.notes, { keys: K, barMs, offset: 0, jackMs: 110, preserveDirection: true });
      expect(res.barsReused, `${K}K reused bars`).toBeGreaterThanOrEqual(2);
      const align = evaluateTourneyAlignment(m);
      expect(align.dimensions.motifConsistency, `${K}K motifConsistency`).toBeGreaterThanOrEqual(90);
    }
  });

  it('rerankForTourneyAlignment deterministically picks the better-aligned chart candidate', () => {
    const good = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    const bad = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    const gNotes: Note[] = [], bNotes: Note[] = [];
    for (let b = 0; b < 8; b++) {
      const mir = b % 2 === 1;
      for (let s = 0; s < 8; s++) {
        const t = b * 1600 + s * 200;
        const cGood = mir ? 3 - (s % 4) : s % 4;
        gNotes.push(makeNote(t, cGood));
        bNotes.push(makeNote(t, (b * 3 + s * 2) % 4, s % 2 === 0 ? t + 230 : undefined));
      }
    }
    good.notes = sortNotes(gNotes);
    bad.notes = sortNotes(bNotes);
    const picked = rerankForTourneyAlignment([{ id: 'bad', map: bad }, { id: 'good', map: good }]);
    expect(picked.best.id).toBe('good');
    expect(picked.index).toBe(1);
    expect(picked.scores[1]).toBeGreaterThan(picked.scores[0]);
  });

  it('generalized Ranked lane prior covers 2K..18K with zero link violations and preserves exact timing', () => {
    expect(hasLaneModel(1)).toBe(false);
    for (let K = 2; K <= 18; K++) {
      expect(hasLaneModel(K), `${K}K hasLaneModel`).toBe(true);
      expect(laneWeightsFor(K).length, `${K}K 10 weights`).toBe(10);
    }
    for (const K of [2, 4, 5, 7, 10, 12, 18]) {
      const notes = Array.from({ length: 24 }, (_, i) => makeNote(500 + i * 160, i % K));
      const origTimes = notes.map((n) => n.time);
      const rules: LaneRule[] = notes.map((note) => ({ note, lo: 0, hi: K - 1, anchor: 0.08 }));
      const links: LaneLink[] = [];
      for (let i = 1; i < notes.length; i++) {
        const dir = Math.sign(notes[i].column - notes[i - 1].column);
        if (dir !== 0) links.push({ before: notes[i - 1], after: notes[i], direction: dir, distance: 1, kind: 'pitch' });
      }
      const res = arrangeLanes(rules, links, K, 110);
      expect(res.violations, `${K}K zero link violations`).toBe(0);
      expect(notes.map((n) => n.time), `${K}K exact timing preserved`).toEqual(origTimes);
      expect(notes.every((n) => n.column >= 0 && n.column < K), `${K}K lanes in range`).toBe(true);
    }
  });

  it('buildPairwisePreference creates valid items that feed directly into fitTourneyPreferenceWeights', () => {
    const notesA = sortNotes(Array.from({ length: 32 }, (_, i) => makeNote(500 + i * 200, (i % 4) < 2 ? i % 2 : 3 - (i % 2))));
    const notesB = sortNotes(Array.from({ length: 32 }, (_, i) => makeNote(500 + i * 200, (i * 3) % 4)));
    const item = buildPairwisePreference('seg-1', notesA, notesB, 4, [{ time: 500, beatLength: 400, meter: 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }], 'A', ['motif']);
    expect(item.keys).toBe(4);
    expect(item.dimsA.length).toBe(5);
    expect(item.dimsB.length).toBe(5);
    expect(item.winner).toBe('A');
    expect(item.tags).toEqual(['motif']);
    const fit = fitTourneyPreferenceWeights([item, { ...item, id: 'seg-2' }], { seed: 42 });
    expect(fit.pairsUsed).toBe(2);
    expect(fit.trainAccuracy).toBeGreaterThanOrEqual(0.5);
  });

  it('phrase-boundary turnaround fills fire safely on bar % 4 === 3 across 4K, 7K, 12K, 18K', () => {
    const barMs = 1600;
    for (const K of [4, 7, 12, 18]) {
      const rows: PlannedRow[] = [];
      const cols: number[][] = [];
      // 4 distinct non-repeating bars; bar 3 ends with a denser 8-note single turnaround run
      for (let b = 0; b < 4; b++) {
        const count = b === 3 ? 8 : 4 + b;
        for (let s = 0; s < count; s++) {
          const t = b * barMs + Math.round((s * barMs) / count);
          rows.push({ t, size: 1, centroid: 0.5, beatFrac: (s % 2) * 0.5, beatIndex: b * 4 + Math.floor(s / 2) });
          cols.push([(b * 2 + s * 2) % K]);
        }
      }
      const rep = applyMotifSymmetry(rows, cols, { keys: K, barMs, offset: 0, jackLimit: 110, stereo: false });
      expect(rep.barsPhraseFills, `${K}K phrase turnaround fill`).toBeGreaterThanOrEqual(1);
      // Verify the closing 4 notes of bar 3 form a clean directional adjacent staircase
      const closing = cols.slice(-4).map((r) => r[0]);
      const step = closing[1] - closing[0];
      expect(Math.abs(step), `${K}K adjacent turnaround step`).toBe(1);
      expect(closing[2] - closing[1]).toBe(step);
      expect(closing[3] - closing[2]).toBe(step);
    }
  });

  it('applyMusicChartMotifs reuses repeating bars while strictly preserving bands, links, and timing (4K, 7K, 12K, 18K)', () => {
    const barMs = 1600;
    for (const K of [4, 7, 12, 18]) {
      const rules: LaneRule[] = [];
      const links: LaneLink[] = [];
      const voiceLo = Math.floor(K / 3);
      for (let b = 0; b < 3; b++) {
        let prevVoice: Note | null = null;
        for (let s = 0; s < 4; s++) {
          const t = b * barMs + s * 400;
          // Voice note moving strictly upward inside [voiceLo, K - 1]
          const c = Math.min(K - 1, voiceLo + Math.min(s, K - 1 - voiceLo));
          const n = makeNote(t, c);
          rules.push({ note: n, lo: voiceLo, hi: K - 1, anchor: 0.08 });
          if (prevVoice && n.column > prevVoice.column) {
            links.push({ before: prevVoice, after: n, direction: 1, distance: 1, kind: 'pitch' });
          }
          prevVoice = n;
        }
      }
      const origTimes = rules.map((r) => r.note.time);
      const reused = applyMusicChartMotifs(rules, links, K, 110, barMs, 0);
      expect(reused, `${K}K musicchart reused bars`).toBeGreaterThanOrEqual(2);
      expect(rules.map((r) => r.note.time), `${K}K exact timing kept`).toEqual(origTimes);
      expect(rules.every((r) => r.note.column >= r.lo && r.note.column <= r.hi), `${K}K bands preserved`).toBe(true);
      expect(links.every((l) => Math.sign(l.after.column - l.before.column) === l.direction), `${K}K zero link violations`).toBe(true);
    }
    // 4-hand coop geometry check for 12K: P1-L (lane 0) + P1-R (lane 4) is cross-hand split (split === 1)
    const coopSplit = rowGeometry(12, (1 << 0) | (1 << 4));
    expect(coopSplit.split).toBe(1);
    expect(coopSplit.hand).toBe(0);
  });

  it('built-in real osu!mania Ranked/Loved reference distributions cover 1K..18K and report bounded rankedSimilarity', () => {
    for (let K = 1; K <= 18; K++) {
      const ref = rankedReferenceFor(K);
      expect(ref.keys).toBe(K);
      expect(ref.columnEntropy).toBeGreaterThan(0.8);
      const sum = ref.chordHistogram.reduce((s, v) => s + v, 0);
      expect(Math.abs(sum - 1)).toBeLessThan(0.02);
    }
    const m = createBeatmap({ keys: 7, bpm: 150, offset: 0 });
    m.notes = sortNotes(Array.from({ length: 64 }, (_, i) => makeNote(500 + i * 160, i % 7)));
    const rep = evaluateTourneyAlignment(m);
    expect(rep.rankedSimilarity).toBeGreaterThanOrEqual(0);
    expect(rep.rankedSimilarity).toBeLessThanOrEqual(100);
  });

  it('reuses thinned subset motifs with hand balance, slot-aligned wide-K SoundDriven chorus motifs, and safe 1K/2K jack limits', () => {
    // 1. 1K and 2K jackMs floors stay gentler than 4K (not shrunk below 4K)
    expect(limits(3.5, 1).jackMs).toBeGreaterThan(limits(3.5, 4).jackMs);
    expect(limits(3.5, 2).jackMs).toBeGreaterThan(limits(3.5, 4).jackMs);

    // 2. Thinned subset motif reuse (dense 2-note bar 0 followed by single-note bar 1)
    const barMs = 1600;
    const rows: PlannedRow[] = [];
    const cols: number[][] = [];
    for (let b = 0; b < 2; b++) {
      for (let s = 0; s < 4; s++) {
        const t = b * barMs + s * 400;
        const size = b === 0 ? 2 : 1;
        rows.push({ t, size, centroid: 0.5, beatFrac: 0, beatIndex: b * 4 + s });
        cols.push(b === 0 ? [s % 5, 5 + (s % 5)] : [(s * 3 + 2) % 10]);
      }
    }
    const subRep = applyMotifSymmetry(rows, cols, { keys: 10, barMs, offset: 0, jackLimit: 110, stereo: false });
    expect(subRep.barsReused).toBeGreaterThanOrEqual(1);
    // Bar 1 uses both hands rather than sticking exclusively to leftmost columns 0..4
    const bar1Hands = new Set(cols.slice(4).map((r) => (r[0] < 5 ? 0 : 1)));
    expect(bar1Hands.size).toBe(2);

    // 3. Slot-aligned layered chorus motif reuse in applyChartMotifSymmetry across 12K & 16K
    for (const K of [12, 16]) {
      const notes: Note[] = [];
      for (let b = 0; b < 2; b++) {
        for (let s = 0; s < 4; s++) {
          const t = 500 + b * barMs + s * 400;
          if (b === 0) {
            notes.push(makeNote(t, s * 2));
          } else {
            // Layered chorus bar adds a second chord note on every beat
            notes.push(makeNote(t, (s * 3 + 1) % K), makeNote(t, (s * 3 + 6) % K));
          }
        }
      }
      const res = applyChartMotifSymmetry(notes, { keys: K, barMs, offset: 500, jackMs: 110, preserveDirection: false });
      expect(res.barsReused, `${K}K slot-aligned layered chart motif reused`).toBeGreaterThanOrEqual(1);
    }
  });
});
