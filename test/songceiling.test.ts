import { describe, it, expect } from 'vitest';
import { createBeatmap, makeNote, sortNotes, writeOsu } from '../src/core/beatmap';
import { analyzeAudioProfile, type AudioProfile } from '../src/automap/audiofeatures';
import { estimateSongCeiling, enforceSectionCeilings, auditSectionContrast, keyCapacityFactor } from '../src/automap/songceiling';
import { analyze } from '../src/automap/analysis';
import { generateFromAnalysis } from '../src/automap/generate';
import { auditChartMod } from '../src/analysis/modcheck';
import { postprocessAiMap } from '../src/ai/postprocess';

function synthBallad(rate = 22050, sec = 16): Float32Array {
  const n = rate * sec;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    // Soft sustained vocal/piano chord pad at 96 BPM with gentle swells
    const swell = 0.25 + 0.12 * Math.sin(2 * Math.PI * 0.2 * t);
    out[i] = swell * (0.55 * Math.sin(2 * Math.PI * 330 * t) + 0.35 * Math.sin(2 * Math.PI * 495 * t) + 0.15 * Math.sin(2 * Math.PI * 660 * t));
  }
  return out;
}

function synthHardcore(rate = 22050, sec = 16): Float32Array {
  const n = rate * sec;
  const out = new Float32Array(n);
  const beatHz = 195 / 60;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const b = (t * beatHz) % 1;
    const sub = (t * beatHz * 4) % 1;
    const kick = Math.exp(-b * 28) * Math.sin(2 * Math.PI * (65 + 140 * Math.exp(-b * 35)) * t);
    const burst = Math.exp(-sub * 36) * Math.sin(2 * Math.PI * 3400 * t) * 0.45;
    out[i] = Math.max(-1, Math.min(1, kick * 0.85 + burst));
  }
  return out;
}

function makeDynamicContrastProfile(): AudioProfile {
  // 4 distinct 8-second sections: Calm -> Climax 1 -> Calm 2 -> Climax 2
  const bins = 160;
  const subBass = new Array<number>(bins).fill(0);
  const lowMid = new Array<number>(bins).fill(0);
  const vocalMid = new Array<number>(bins).fill(0);
  const highAir = new Array<number>(bins).fill(0);
  const percussive = new Array<number>(bins).fill(0);
  const harmonic = new Array<number>(bins).fill(0);
  const pan = new Array<number>(bins).fill(0);
  const width = new Array<number>(bins).fill(0.35);
  const brightness = new Array<number>(bins).fill(0.42);
  const novelty = new Array<number>(bins).fill(0.1);
  const energy = new Array<number>(bins).fill(0);

  for (let i = 0; i < bins; i++) {
    const sec = Math.floor(i / 40); // 0=Calm, 1=Climax1, 2=Calm2, 3=Climax2
    const loud = sec === 1 || sec === 3;
    subBass[i] = loud ? 0.72 : 0.14;
    lowMid[i] = loud ? 0.55 : 0.20;
    vocalMid[i] = loud ? 0.60 : 0.32;
    highAir[i] = loud ? 0.62 : 0.12;
    percussive[i] = loud ? 0.84 : 0.14;
    harmonic[i] = loud ? 0.48 : 0.62;
    energy[i] = loud ? 0.88 : 0.18;
    if (i === 40 || i === 80 || i === 120) novelty[i] = 0.85;
  }

  return {
    durationMs: 32000,
    bins,
    hasStereo: true,
    tracks: { subBass, lowMid, vocalMid, highAir, percussive, harmonic, pan, width, brightness, novelty, energy },
    summary: {
      bandShare: { subBass: 0.33, lowMid: 0.24, vocalMid: 0.25, highAir: 0.18 },
      percussiveShare: 0.54,
      harmonicShare: 0.46,
      stereoWidth: 0.35,
      panBias: 0,
      brightness: 0.44,
      dynamicRangeDb: 11.2,
      subdivision: { halfBeat: 0.25, quarterBeat: 0.42, triplet: 0.10, fastBurst: 0.23, syncopation: 0.45, dominant: '1/4' },
    },
    sections: [
      { t0: 0, t1: 8000, mood: 'Calm', energy: 0.18, percussive: 0.14 },
      { t0: 8000, t1: 16000, mood: 'Climax', energy: 0.88, percussive: 0.84 },
      { t0: 16000, t1: 24000, mood: 'Calm', energy: 0.18, percussive: 0.14 },
      { t0: 24000, t1: 32000, mood: 'Climax', energy: 0.88, percussive: 0.84 },
    ],
  };
}

describe('Song genre ceiling, per-section relationships & anti-overstuffing (1K–18K)', () => {
  it('distinguishes calm ballads from high-BPM hardcore and scales ceilings monotonically across 1K–18K', () => {
    const balladProf = analyzeAudioProfile(synthBallad(), 22050, { bpm: 96, offset: 0 });
    const hcProf = analyzeAudioProfile(synthHardcore(), 22050, { bpm: 195, offset: 0 });

    const balladCeil = estimateSongCeiling(balladProf, 96, 4);
    const hcCeil = estimateSongCeiling(hcProf, 195, 4);

    expect(balladCeil.genre).toBe('Ambient / Ballad');
    expect(balladCeil.recommendedMaxSr).toBeLessThan(3.8);
    expect(hcCeil.recommendedMaxSr).toBeGreaterThan(balladCeil.recommendedMaxSr + 1.8);
    expect(hcCeil.recommendedMaxMsd).toBeGreaterThan(balladCeil.recommendedMaxMsd + 8);

    // Key capacity and natural ceiling scale monotonically across 1K..18K
    const keySet = [1, 2, 4, 7, 10, 14, 18];
    const caps = keySet.map((k) => keyCapacityFactor(k));
    const srs = keySet.map((k) => estimateSongCeiling(hcProf, 195, k).recommendedMaxSr);
    for (let i = 1; i < keySet.length; i++) {
      expect(caps[i]).toBeGreaterThan(caps[i - 1]);
      expect(srs[i]).toBeGreaterThanOrEqual(srs[i - 1]);
    }
  });

  it('models per-section ceilings and recurring-section escalation cleanly', () => {
    const profile = makeDynamicContrastProfile();
    const ceiling = estimateSongCeiling(profile, 142, 4);

    expect(ceiling.sections.length).toBe(4);
    const [calm1, climax1, calm2, climax2] = ceiling.sections;
    expect(calm1.mood).toBe('Calm');
    expect(climax1.mood).toBe('Climax');
    expect(calm1.maxSr).toBeLessThan(climax1.maxSr * 0.72);
    expect(calm1.maxChordSize).toBe(1);
    expect(climax1.maxChordSize).toBeGreaterThanOrEqual(2);

    // Recurring sections share structural cluster IDs; 2nd Climax gets controlled positive escalation
    expect(calm2.clusterId).toBe(calm1.clusterId);
    expect(calm2.occurrence).toBe(2);
    expect(climax2.clusterId).toBe(climax1.clusterId);
    expect(climax2.occurrence).toBe(2);
    expect(climax2.escalation).toBeGreaterThan(0);
    expect(climax2.densityScale).toBeGreaterThan(climax1.densityScale);
    expect(climax1.relationToPrev).toBe('drop-impact');
    expect(calm2.relationToPrev).toBe('release-drop');
  });

  it('trims over-stuffed ("Tera-style") quiet sections and bloated chords via enforceSectionCeilings and postprocessAiMap', () => {
    const profile = makeDynamicContrastProfile();
    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0, title: 'Overstuffed Test' });
    const notes = [];
    // Stuff dense 3-4 note chords every 100ms across ALL 32 seconds (even through silent Calm sections!)
    for (let t = 0; t < 31800; t += 100) {
      notes.push(makeNote(t, 0), makeNote(t, 1), makeNote(t, 2));
      if (t % 200 === 0) notes.push(makeNote(t, 3));
    }
    map.notes = sortNotes(notes);

    const res = enforceSectionCeilings(map, profile, { bpm: 150, keys: 4, targetStars: 7.0, respectCeiling: true });
    expect(res.trimmedNotes).toBeGreaterThan(200);
    expect(res.trimmedChords).toBeGreaterThan(100);

    // Calm sections must now be substantially sparser than Climax sections (real musical contrast!)
    const calmStats = res.sectionStats[0];
    const climaxStats = res.sectionStats[1];
    expect(calmStats.afterNps).toBeLessThan(calmStats.beforeNps * 0.35);
    expect(climaxStats.afterNps).toBeGreaterThan(calmStats.afterNps * 1.8);

    // No bloated chords left in Calm sections on 4K
    const calmNotes = res.map.notes.filter((n) => n.time >= 0 && n.time < 8000);
    const byTime = new Map<number, number>();
    for (const n of calmNotes) byTime.set(n.time, (byTime.get(n.time) ?? 0) + 1);
    expect(Math.max(0, ...byTime.values())).toBeLessThanOrEqual(1);

    // Mapperatorinator postprocessAiMap integrates anti-overstuffing cleanly without importing feelmodel
    const aiPost = postprocessAiMap(writeOsu(map), {
      keys: 4,
      stars: 4.8,
      audioProfile: profile,
      bpm: 150,
      respectCeiling: true,
    });
    expect(aiPost.trimmedOvermapNotes).toBeGreaterThan(150);
    expect(aiPost.errors).toBe(0);

    // Explicitly allowing overmapping (`respectCeiling: false`) leaves notes completely untrimmed
    const aiAllowOver = postprocessAiMap(writeOsu(map), {
      keys: 4,
      stars: 7.2,
      audioProfile: profile,
      bpm: 150,
      respectCeiling: false,
    });
    expect(aiAllowOver.trimmedOvermapNotes).toBe(0);
    expect(aiAllowOver.map.notes.length).toBe(map.notes.length);
  });

  it('works cleanly across multi-K and 4-hand coop key counts (1K, 7K, 10K, 18K)', () => {
    const profile = makeDynamicContrastProfile();
    for (const K of [1, 7, 10, 18]) {
      const m = createBeatmap({ keys: K, bpm: 145, offset: 0, title: `Test ${K}K` });
      const notes = [];
      for (let t = 0; t < 31000; t += 150) {
        const chord = Math.min(K, K >= 10 ? 5 : K >= 7 ? 4 : K);
        for (let c = 0; c < chord; c++) notes.push(makeNote(t, (c * 2) % K));
      }
      m.notes = sortNotes(notes);
      const res = enforceSectionCeilings(m, profile, { bpm: 145, keys: K, respectCeiling: true });
      expect(Number.isFinite(res.ceiling.recommendedMaxSr)).toBe(true);
      expect(res.map.notes.length).toBeGreaterThan(0);
      expect(res.map.notes.every((n) => n.column >= 0 && n.column < K)).toBe(true);
    }
  });

  it('audits section contrast & flat overmapping, and flips clean after anti-overmap trim', () => {
    const profile = makeDynamicContrastProfile();
    const map = createBeatmap({ keys: 4, bpm: 150, offset: 0, title: 'Flat Tera Map' });
    const notes = [];
    for (let t = 0; t < 31800; t += 100) {
      notes.push(makeNote(t, 0), makeNote(t, 1), makeNote(t, 2));
    }
    map.notes = sortNotes(notes);

    const before = auditSectionContrast(map, profile, { bpm: 150, keys: 4 });
    expect(before.contrastOk).toBe(false);
    expect(before.flatContrast).toBe(true);
    expect(before.overmappedCount).toBeGreaterThan(0);

    const trimmed = enforceSectionCeilings(map, profile, { bpm: 150, keys: 4, respectCeiling: true });
    const after = auditSectionContrast(trimmed.map, profile, { bpm: 150, keys: 4 });
    expect(after.flatContrast).toBe(false);
    expect(after.overmappedCount).toBeLessThan(before.overmappedCount);

    // Also verify auditChartMod detects section-overmap when real contrasting audio is provided
    const rate = 22050;
    const pcm = new Float32Array(rate * 16);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / rate;
      const loud = t >= 8;
      const b = (t * 2.5) % 1;
      pcm[i] = (loud ? 0.85 : 0.08) * Math.exp(-b * 24) * Math.sin(2 * Math.PI * (loud ? 180 : 330) * t);
    }
    const shortMap = createBeatmap({ keys: 4, bpm: 150, offset: 0 });
    const sNotes = [];
    for (let t = 200; t < 15600; t += 80) sNotes.push(makeNote(t, 0), makeNote(t, 1), makeNote(t, 2));
    shortMap.notes = sortNotes(sNotes);
    const modRep = auditChartMod(shortMap, { pcm, rate });
    expect(modRep.counts['section-overmap']).toBeGreaterThan(0);
  });

  it('natively shapes QuickRules rhythm & chord ceilings by section role when audioProfile is provided', () => {
    const rate = 22050;
    const pcm = new Float32Array(rate * 24);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / rate;
      const loud = t >= 8 && t < 16;
      const b = (t * 2.5) % 1;
      pcm[i] = (loud ? 0.9 : 0.12) * Math.exp(-b * 22) * Math.sin(2 * Math.PI * 160 * t);
    }
    const an = analyze(pcm, rate);
    const prof = makeDynamicContrastProfile();
    const map = generateFromAnalysis(an, {
      keys: 4,
      bpm: 150,
      offset: 0,
      difficulty: 'expert',
      audioProfile: prof,
      respectCeiling: true,
      seed: 7,
    });
    // Calm section [0..8000] must never contain 3+ note chords
    const calmByTime = new Map<number, number>();
    for (const n of map.notes) {
      if (n.time >= 0 && n.time < 7800) calmByTime.set(n.time, (calmByTime.get(n.time) ?? 0) + 1);
    }
    expect(Math.max(0, ...calmByTime.values())).toBeLessThanOrEqual(1);
  });
});
