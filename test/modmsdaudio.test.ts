import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, type Note } from '../src/core/beatmap';
import { computeMsd, msdToRebirth, rebirthToMsd } from '../src/analysis/msd';
import { applySafeModFixes, applySurgicalModFix, auditChartMod } from '../src/analysis/modcheck';
import { analyzeAudioProfile } from '../src/automap/audiofeatures';

describe('XXY SR / MSD rating, osu! Mod Self-Check, and Multi-Directional Audio Intelligence', () => {
  it('converts XXY SR <-> MSD monotonically and computes 7-skillset MSD across 1K..18K', () => {
    let prev = 0;
    for (const sr of [1.0, 2.5, 4.0, 5.5, 7.0, 9.5]) {
      const msd = rebirthToMsd(sr);
      expect(msd).toBeGreaterThan(prev);
      expect(Math.abs(msdToRebirth(msd) - sr)).toBeLessThan(0.02);
      prev = msd;
    }

    for (const K of [1, 4, 7, 12, 18]) {
      const m = createBeatmap({ keys: K, bpm: 160, offset: 0 });
      m.notes = sortNotes(Array.from({ length: 80 }, (_, i) => makeNote(500 + i * 125, i % K)));
      const rep = computeMsd(m);
      expect(rep.keys).toBe(K);
      expect(rep.xxySr).toBeGreaterThan(0);
      expect(rep.overall).toBeGreaterThan(rep.xxySr * 3);
      expect(rep.skillsets[rep.dominant]).toBeGreaterThan(0);
    }

    // Chordjack chart should score higher chordjack relative to stream than a pure single-note stream
    const stream = createBeatmap({ keys: 4, bpm: 170, offset: 0 });
    stream.notes = sortNotes(Array.from({ length: 96 }, (_, i) => makeNote(500 + i * 90, i % 4)));
    const cj = createBeatmap({ keys: 4, bpm: 170, offset: 0 });
    const cjNotes: Note[] = [];
    for (let i = 0; i < 64; i++) {
      const t = 500 + i * 140;
      cjNotes.push(makeNote(t, 0), makeNote(t, 2), makeNote(t, 3));
    }
    cj.notes = sortNotes(cjNotes);
    const sRep = computeMsd(stream);
    const cjRep = computeMsd(cj);
    expect(cjRep.skillsets.chordjack / cjRep.overall).toBeGreaterThan(sRep.skillsets.chordjack / sRep.overall);
  });

  it('audits beat-sync & osu!mania modding issues and applies surgical single-note fixes without replacing patterns', () => {
    const sr = 22050;
    const dur = 8;
    const pcm = new Float32Array(sr * dur);
    // Clean beat kicks at 1000, 1500, 2000, 2500, 3000, 3500, 4000 ms (120 BPM); silence after 4500 ms
    for (let b = 0; b < 7; b++) {
      const start = Math.round((1.0 + b * 0.5) * sr);
      for (let i = 0; i < Math.round(0.12 * sr) && start + i < pcm.length; i++) {
        const t = i / sr;
        pcm[start + i] += Math.exp(-t * 28) * Math.sin(2 * Math.PI * 120 * t) * 0.9;
      }
    }

    const m = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    // Map beats 0..6 cleanly EXCEPT:
    // - beat 1 (1500ms) is drifted off-snap by +9 ms (1509ms)
    // - beat 2 (2000ms) is deliberately UNMAPPED (missed accent)
    // - beat 3 (2500ms) has a micro-LN (30 ms)
    // - beat 4 (3000ms) is an LN over-extending 500 ms into silence (ends at 3500ms -> actually let's extend beat 6 from 4000ms to 5200ms into silence)
    // - add a ghost note at 6000 ms in total silence
    // - add a fast single-lane jack at 3080 ms on col 0 right after 3000 ms col 0
    m.notes = sortNotes([
      makeNote(1000, 0),
      makeNote(1509, 1),
      makeNote(2500, 2, 2530),
      makeNote(3000, 0),
      makeNote(3080, 0),
      makeNote(3500, 3),
      makeNote(4000, 1, 5200),
      makeNote(6000, 2),
    ]);

    const rep = auditChartMod(m, { pcm, rate: sr });
    expect(rep.hasAudio).toBe(true);
    expect(rep.syncScore).not.toBeNull();
    expect(rep.counts['off-snap']).toBeGreaterThanOrEqual(1);
    expect(rep.counts['micro-ln']).toBeGreaterThanOrEqual(1);
    expect(rep.counts['ghost-note']).toBeGreaterThanOrEqual(1);
    expect(rep.counts['ln-overextend']).toBeGreaterThanOrEqual(1);
    expect(rep.counts['stream-jack']).toBeGreaterThanOrEqual(1);
    expect(rep.counts['missed-accent']).toBeGreaterThanOrEqual(1);

    // Verify surgical single-note fix changes ONLY the target note (ghost note at 6000 ms)
    const ghost = rep.issues.find((i) => i.kind === 'ghost-note')!;
    const afterGhost = applySurgicalModFix(m, ghost);
    expect(afterGhost.notes.length).toBe(m.notes.length - 1);
    expect(afterGhost.notes.some((n) => n.time === 6000)).toBe(false);
    // Untouched note at 1000 ms stays byte-exact
    expect(afterGhost.notes.find((n) => n.time === 1000)?.column).toBe(0);

    // Batch safe fixes raise modScore cleanly
    const batch = applySafeModFixes(m, rep.issues);
    expect(batch.applied).toBeGreaterThanOrEqual(4);
    const repAfter = auditChartMod(batch.map, { pcm, rate: sr });
    expect(repAfter.modScore).toBeGreaterThan(rep.modScore);
  });

  it('extracts 6-direction audio profile: 4-band spectrum, percussive/harmonic, stereo pan, and subdivisions', () => {
    const sr = 22050, dur = 6, N = sr * dur;

    // 1. Left-panned 90 Hz sustained bass pad vs right-panned 4000 Hz percussive clicks
    const bassL = new Float32Array(N), bassR = new Float32Array(N), bassM = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const v = Math.sin(2 * Math.PI * 90 * (i / sr)) * 0.7;
      bassL[i] = v;
      bassR[i] = v * 0.1;
      bassM[i] = 0.5 * (bassL[i] + bassR[i]);
    }
    const pBass = analyzeAudioProfile(bassM, sr, { left: bassL, right: bassR, bpm: 120, offset: 0 });
    expect(pBass.summary.bandShare.subBass).toBeGreaterThan(0.5);
    expect(pBass.summary.harmonicShare).toBeGreaterThan(pBass.summary.percussiveShare);
    expect(pBass.summary.panBias).toBeLessThan(-0.5);
    expect(pBass.hasStereo).toBe(true);

    // 2. Right-panned 4000 Hz sharp percussive clicks on 1/3 triplets at 120 BPM
    const clickL = new Float32Array(N), clickR = new Float32Array(N), clickM = new Float32Array(N);
    const step = (60 / 120) / 3; // 1/3 beat triplet
    for (let k = 0; k * step < dur - 0.1; k++) {
      const start = Math.round(k * step * sr);
      for (let i = 0; i < Math.round(0.025 * sr) && start + i < N; i++) {
        const v = Math.exp(-(i / sr) * 140) * Math.sin(2 * Math.PI * 4000 * (i / sr)) * 0.9;
        clickL[start + i] = v * 0.05;
        clickR[start + i] = v;
        clickM[start + i] = 0.5 * (clickL[start + i] + clickR[start + i]);
      }
    }
    const pClick = analyzeAudioProfile(clickM, sr, { left: clickL, right: clickR, bpm: 120, offset: 0 });
    expect(pClick.summary.bandShare.highAir).toBeGreaterThan(0.5);
    expect(pClick.summary.percussiveShare).toBeGreaterThan(pBass.summary.percussiveShare);
    expect(pClick.summary.panBias).toBeGreaterThan(0.5);
    expect(pClick.summary.subdivision.triplet).toBeGreaterThan(0.25);
    expect(pClick.sections.length).toBeGreaterThanOrEqual(1);
  });

  it('CLI batch multi-dimensional scoring exports valid CSV/JSON and stays isolated from src/vibe/*', () => {
    const root = join(__dirname, '..');
    const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const tmp = mkdtempSync(join(tmpdir(), 'batch-score-'));
    const csvPath = join(tmp, 'scores.csv');
    try {
      const out = execFileSync(
        process.execPath,
        [tsxCli, 'src/cli.ts', 'feel', 'test/fixtures/ppy-diffcalc-test.osu', '--align', '--kinematics', '--msd', '--mod', '--batch-csv', csvPath, '--json'],
        { cwd: root, encoding: 'utf8' },
      );
      const parsed = JSON.parse(out.slice(out.indexOf('[')));
      expect(parsed[0].msd.overall).toBeGreaterThan(0);
      expect(parsed[0].mod.modScore).toBeGreaterThanOrEqual(0);
      const csv = readFileSync(csvPath, 'utf8').trim().split('\n');
      expect(csv.length).toBe(2);
      expect(csv[0]).toContain('xxy_sr,msd,dominant_skillset,feel,align');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Strict Vibe v2 isolation check
    const vibeDir = join(root, 'src', 'vibe');
    for (const file of readdirSync(vibeDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(join(vibeDir, file), 'utf8');
      expect(src).not.toMatch(/modcheck|audiofeatures|msd/i);
    }
  });
});
