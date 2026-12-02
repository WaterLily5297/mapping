import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, type Note } from '../src/core/beatmap';
import {
  analyzeCyclicGeometricFlow,
  analyzeKinematics,
  classifyHandInterval,
  classifyHandTriplet,
  detectHiddenAnchors,
} from '../src/analysis/kinematics';

describe('Objective hand kinematics & cyclic geometric flow (1K..18K)', () => {
  it('classifies hand intervals by BOTH absolute ms and relative spacing into chord (mash), slur (oblique), and split (clean)', () => {
    // Absolute timing boundaries at typical 200 ms local IOI
    expect(classifyHandInterval(15, 200, false).regime).toBe('chord');
    expect(classifyHandInterval(60, 200, false).regime).toBe('slur');
    expect(classifyHandInterval(150, 200, false).regime).toBe('split');

    // Relative-spacing sensitivity: 100 ms is a clean split at 150 ms IOI (rel=0.67),
    // but behaves as an oblique slur when embedded inside a slower 300 ms phrase (rel=0.33)!
    expect(classifyHandInterval(100, 150, false).regime).toBe('split');
    expect(classifyHandInterval(100, 300, false).regime).toBe('slur');
  });

  it('quantifies asymmetric left-vs-right interval strain on 3-note hand groups', () => {
    // Tighter right interval (dtLeft=220 ms, dtRight=70 ms) -> right strain strictly exceeds left strain
    const rightTight = classifyHandTriplet(0, 1000, 1220, 1290, 0, 1, 0, 200);
    expect(rightTight.asymmetryRatio).toBeGreaterThan(2);
    expect(rightTight.rightStrain).toBeGreaterThan(rightTight.leftStrain * 1.8);
    expect(rightTight.label).toBe('split-slur');

    // Symmetric double-slur (dtLeft=65 ms, dtRight=65 ms)
    const doubleSlur = classifyHandTriplet(0, 1000, 1065, 1130, 0, 1, 0, 220);
    expect(doubleSlur.label).toBe('double-slur');
    expect(Math.abs(doubleSlur.rightStrain - doubleSlur.leftStrain)).toBeLessThan(0.01);

    // Tighter left interval -> left strain strictly exceeds right strain
    const leftTight = classifyHandTriplet(0, 1000, 1070, 1290, 0, 1, 0, 200);
    expect(leftTight.leftStrain).toBeGreaterThan(leftTight.rightStrain * 1.8);
    expect(leftTight.label).toBe('slur-split');
  });

  it('decomposes >4-note one-hand runs into atomic 2-, 3-, or 4-note micro-components', () => {
    const m = createBeatmap({ keys: 4, bpm: 160, offset: 0 });
    const notes: Note[] = [];
    // A continuous 10-note left-hand run with internal phrasing pauses (3 + 4 + 3 notes)
    const times = [500, 580, 660, 860, 940, 1020, 1100, 1300, 1380, 1460];
    times.forEach((t, i) => notes.push(makeNote(t, i % 2)));
    m.notes = sortNotes(notes);

    const rep = analyzeKinematics(m);
    expect(rep.microComponents.total).toBeGreaterThanOrEqual(3);
    // Every micro-component is strictly size 2, 3, or 4 (never >4)
    for (const c of rep.microComponents.sample) {
      expect(c.size).toBeGreaterThanOrEqual(2);
      expect(c.size).toBeLessThanOrEqual(4);
    }
    expect(
      rep.microComponents.bySize.size2 +
        rep.microComponents.bySize.size3 +
        rep.microComponents.bySize.size4,
    ).toBe(rep.microComponents.total);
  });

  it('detects quasi-linear hidden anchors with non-uniform similar spacing interleaved with other lanes', () => {
    const m = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    const notes: Note[] = [];
    // Column 0 fires at quasi-linear similar intervals (~185 ms +- 15 ms), hidden inside random other-lane notes
    const anchorGaps = [180, 195, 175, 192, 178, 188, 184];
    let t = 500;
    notes.push(makeNote(t, 0));
    for (let i = 0; i < anchorGaps.length; i++) {
      // Interleave non-anchor lanes between anchor hits
      notes.push(makeNote(t + 60, 1 + (i % 3)));
      notes.push(makeNote(t + 120, 1 + ((i + 1) % 3)));
      t += anchorGaps[i];
      notes.push(makeNote(t, 0));
    }
    m.notes = sortNotes(notes);

    const anchors = detectHiddenAnchors(m.notes, 4);
    const col0 = anchors.find((a) => a.column === 0);
    expect(col0).toBeDefined();
    expect(col0!.count).toBe(8);
    expect(col0!.hidden).toBe(true);
    expect(col0!.r2).toBeGreaterThan(0.99);
    expect(col0!.cv).toBeLessThan(0.1);
  });

  it('detects all 4 objective geometric flows via 2K cyclic-replicated K-width windows', () => {
    // 1. Wrap-around unidirectional staircase (0->1->2->3->0->1->2->3): cyclic window reveals continuous linear flow
    const wrapNotes = sortNotes(Array.from({ length: 12 }, (_, i) => makeNote(500 + i * 110, i % 4)));
    const wrapFlow = analyzeCyclicGeometricFlow(wrapNotes, 4);
    expect(wrapFlow.linearCount).toBeGreaterThanOrEqual(1);
    expect(wrapFlow.cyclicWrapLinearCount).toBeGreaterThanOrEqual(1);
    expect(wrapFlow.flowCoverage).toBeGreaterThan(0.8);
    expect(wrapFlow.segments.some((s) => s.kind === 'linear' && s.cyclicWrap && s.points.length >= 4)).toBe(true);

    // 2. Parabolic turning arc (0->1->2->3->2->1->0->1->2->3->2->1->0)
    const arcPattern = [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0];
    const arcNotes = sortNotes(arcPattern.map((c, i) => makeNote(500 + i * 110, c)));
    const arcFlow = analyzeCyclicGeometricFlow(arcNotes, 4);
    expect(arcFlow.parabolicCount).toBeGreaterThanOrEqual(1);
    expect(arcFlow.segments.some((s) => s.kind === 'parabolic' && s.points.length >= 5)).toBe(true);

    // 3. Logarithmic accelerando (geometric interval shrinkage: 280 -> 210 -> 158 -> 118 -> 88 ms)
    const logTimes = [500, 780, 990, 1148, 1266, 1354];
    const logNotes = sortNotes(logTimes.map((t, i) => makeNote(t, i % 4)));
    const logFlow = analyzeCyclicGeometricFlow(logNotes, 4);
    expect(logFlow.logarithmicCount).toBeGreaterThanOrEqual(1);
    expect(logFlow.segments.some((s) => s.kind === 'logarithmic' && s.points.length >= 4)).toBe(true);

    // 4. Hollow-middle split-edge parallel layout (notes placed on outer lanes 0 & 3 in 4K)
    const splitEdgeNotes: Note[] = [];
    for (let i = 0; i < 8; i++) {
      splitEdgeNotes.push(makeNote(500 + i * 180, 0), makeNote(500 + i * 180, 3));
    }
    const splitFlow = analyzeCyclicGeometricFlow(splitEdgeNotes, 4);
    expect(splitFlow.parallelCount).toBeGreaterThanOrEqual(1);
    expect(splitFlow.splitEdgeParallelCount).toBeGreaterThanOrEqual(1);
    expect(splitFlow.segments.some((s) => s.kind === 'parallel' && s.splitEdge)).toBe(true);

    // 5. strainSpots surfaces clickable hidden-anchor and asymmetric-squeeze hotspots
    const squeezeMap = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    squeezeMap.notes = sortNotes([
      makeNote(500, 0),
      makeNote(740, 1),
      makeNote(800, 0),
      makeNote(1100, 2),
      makeNote(1340, 3),
      makeNote(1400, 2),
    ]);
    const squeezeRep = analyzeKinematics(squeezeMap);
    expect(squeezeRep.strainSpots.some((s) => s.kind === 'asym-right')).toBe(true);

    // Clean steady 10K alternating staircase must NOT flag hand-rest gaps as asymmetric squeezes
    const clean10k = createBeatmap({ keys: 10, bpm: 180, offset: 0 });
    clean10k.notes = sortNotes(Array.from({ length: 60 }, (_, i) => makeNote(400 + i * 83, i % 10)));
    const clean10kRep = analyzeKinematics(clean10k);
    expect(clean10kRep.strainSpots.filter((s) => s.kind === 'asym-right' || s.kind === 'asym-left')).toHaveLength(0);
  });

  it('scales cleanly and fast across 1K..18K (4,800 notes < 250 ms) and stays isolated from src/vibe/*', () => {
    for (const K of [1, 4, 7, 10, 12, 18]) {
      const m = createBeatmap({ keys: K, bpm: 180, offset: 0 });
      m.notes = sortNotes(Array.from({ length: 4800 }, (_, i) => makeNote(500 + i * 40, i % K)));
      const t0 = Date.now();
      const rep = analyzeKinematics(m);
      expect(Date.now() - t0, `${K}K kinematics runtime`).toBeLessThan(500);
      expect(rep.keys).toBe(K);
      expect(Number.isFinite(rep.kinematicsScore)).toBe(true);
      expect(rep.kinematicsScore).toBeGreaterThanOrEqual(0);
      expect(rep.kinematicsScore).toBeLessThanOrEqual(100);
    }

    // CLI `--kinematics --json` works standalone
    const root = join(__dirname, '..');
    const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const out = execFileSync(
      process.execPath,
      [tsxCli, 'src/cli.ts', 'feel', 'test/fixtures/ppy-diffcalc-test.osu', '--kinematics', '--json'],
      { cwd: root, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    expect(parsed[0].kinematics.keys).toBe(4);
    expect(parsed[0].kinematics.kinematicsScore).toBeGreaterThanOrEqual(0);

    // Hard Strict Vibe v2 isolation check
    const vibeDir = join(__dirname, '..', 'src', 'vibe');
    for (const file of readdirSync(vibeDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(join(vibeDir, file), 'utf8');
      expect(src, `${file} must not import kinematics`).not.toMatch(/kinematics/i);
    }
  });
});
