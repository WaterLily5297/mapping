/// <reference lib="webworker" />
/**
 * Background worker for the Generate screen: audio analysis, tempo, generation and chart
 * reports run here so the page stays smooth.
 */
import { analyze, analyzeStereo, estimateTempo, stereoWidth, type Analysis } from '../automap/analysis';
import { analyzeAudioProfile, type AudioProfile } from '../automap/audiofeatures';
import { extractCues } from '../ai/cues';
import { resolveGenerationParams, type ParamIssue } from '../ai/resolve';
import { accentFromProfile } from '../ai/accent';
import { estimateSongCeiling } from '../automap/songceiling';
import {
  enforceSectionConstraints, applySectionReferenceFlow, stitchSections, harmonizeRecurringSections, getSectionPattern, measureSection,
  type SectionSpec, type SeamFixReport, type SectionActuals,
} from '../ai/sections';
import { starRating } from '../analysis/difficulty';
import type { ShapeMix } from '../analysis/shapes';
import type { KeyLayout } from '../automap/generate';
import { generateBestOf } from '../automap/target';
import { detectTiming, toTimingPoints, TEMPO_CHANGES } from '../automap/tempomap';
import { type StyleChoice, loudnessForMap } from '../automap/generate';
import { cloneBeatmap, createBeatmap, parseOsu, type Beatmap, type TimingPoint } from '../core/beatmap';
import { fitDifficulty } from '../tools/difficultyfit';
import { report } from './report';
import { detectAttacks, type Attack } from '../automap/attacks';
import { generateSoundDriven } from '../automap/sounddriven';
import { buildMusicMap, type MusicMap, type PartInput } from '../automap/musicmap';
import { generateFromMusic } from '../automap/musicchart';
export type { Report } from './report';

export interface GenRequest {
  keys: number;
  stars: number;
  /** target difficulty tolerance in XXY SR (default 0.10) */
  tolerance?: number;
  /** enforce natural song & per-section ceilings to avoid over-stuffing quiet parts */
  respectCeiling?: boolean;
  style: StyleChoice;
  bpm: number;
  offset: number;
  lnRatio?: number;
  seed: number;
  pitchFollow?: number;
  /** chords follow the music's energy (AutoMapOptions.energyChords) */
  energyChords?: boolean;
  /** shape mix target (AutoMapOptions.shapeMix) */
  shapeMix?: Partial<ShapeMix>;
  /** shapes section by section (AutoMapOptions.autoShapes) */
  autoShapes?: boolean;
  /** key layout (AutoMapOptions.layout) */
  layout?: KeyLayout;
  /** sound direction: lanes follow the stereo position or the pitch (auto: stereo for panned mixes) */
  direction?: 'auto' | 'stereo' | 'pitch';
  /** red lines from a dropped .osz (songs with tempo changes) */
  timing?: TimingPoint[];
  metadata: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
}

export type WorkerIn =
  | { id: number; type: 'analyze'; samples: Float32Array; rate: number; left?: Float32Array; right?: Float32Array }
  | { id: number; type: 'generate'; req: GenRequest }
  | { id: number; type: 'report'; osu: string }
  | { id: number; type: 'sound-parts'; parts: PartInput[] }
  | { id: number; type: 'fit'; osu: string; stars: number }
  /** sound-driven generation (sounddriven.ts): notes at the song's own attack times, lanes from the sound */
  | { id: number; type: 'sound'; keys: number; stars: number; holds?: number; sensitivity?: number; respectCeiling?: boolean; timing?: TimingPoint[]; metadata: GenRequest['metadata'] }
  /** part-by-part generation (Quick rules or Sound-driven) with clean seam stitching */
  | { id: number; type: 'generate-sections'; engine: 'builtin' | 'sound'; req: GenRequest; sections: SectionSpec[]; onlySectionId?: string; baseOsu?: string };

let analysis: Analysis | null = null;
let lastAudioProfile: AudioProfile | null = null;
/** the song's samples, kept for the sound-driven engine, and its attacks once found (per sensitivity) */
let song: { mono: Float32Array; rate: number; left?: Float32Array; right?: Float32Array } | null = null;
let music: MusicMap | null = null;
let attackCache: { sensitivity: number; attacks: Attack[] } | null = null;

const post = (msg: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  try {
    if (m.type === 'analyze') {
      analysis = m.left && m.right ? analyzeStereo(m.left, m.right, m.rate) : analyze(m.samples, m.rate);
      song = { mono: m.samples, rate: m.rate, left: m.left, right: m.right };
      attackCache = null;
      music = null;
      const t = estimateTempo(analysis);
      const beat = 60000 / t.bpm;
      const offset = ((t.offset % beat) + beat) % beat;
      const lines = TEMPO_CHANGES ? detectTiming(analysis) : [];
      const audioProfile = analyzeAudioProfile(m.samples, m.rate, { left: m.left, right: m.right, bpm: t.bpm, offset });
      lastAudioProfile = audioProfile;
      const cues = extractCues(m.samples, m.rate, { left: m.left, right: m.right, beatMs: beat, beatOffsetMs: offset, maxCues: 3000 });
      post({ id: m.id, ok: true, bpm: t.bpm, offset, confidence: t.confidence, stereoWidth: stereoWidth(analysis),
        timing: lines.length > 1 ? toTimingPoints(lines) : null, audioProfile, breaks: cues.breaks });
    } else if (m.type === 'generate') {
      if (!analysis) throw new Error('load a song first');
      const r = m.req;
      // best of several seeds by the quality score (cleaner, closer to the star target)
      const res = generateBestOf(analysis, {
        keys: r.keys, targetStars: r.stars, tolerance: r.tolerance, style: r.style, bpm: r.bpm, offset: r.offset, seed: r.seed,
        lnRatio: r.lnRatio, pitchFollow: r.pitchFollow, energyChords: r.energyChords, shapeMix: r.shapeMix, autoShapes: r.autoShapes, layout: r.layout, direction: r.direction, metadata: r.metadata, timingPoints: r.timing,
        audioProfile: lastAudioProfile ?? undefined, respectCeiling: r.respectCeiling,
      });
      if (r.metadata.version) res.map.metadata.set('Version', r.metadata.version);
      post({ id: m.id, ok: true, reached: res.reached, ceilingTrimmed: res.ceilingTrimmed, report: report(res.map, { layout: r.layout }) });
    } else if (m.type === 'sound-parts') {
      music = buildMusicMap(m.parts);
      post({ id: m.id, ok: true });
    } else if (m.type === 'sound') {
      if (!song || !analysis) throw new Error('load a song first');
      const opts = { keys: m.keys, stars: m.stars, holds: m.holds, timing: m.timing?.filter((t) => t.uninherited) ?? detectTiming(analysis), metadata: m.metadata };
      if (music) {
        const r = generateFromMusic(music, opts);
        const { events: attacks, chosen, melodyDirectionKept: directionKept, melodySteps: directionSteps } = r.report;
        post({ id: m.id, ok: true, reached: Math.abs(r.stars - m.stars) <= 0.15, report: report(r.map), sound: { attacks, chosen, directionKept, directionSteps, instruments: true } });
        return;
      }
      const sens = m.sensitivity ?? 0.5;
      if (!attackCache || attackCache.sensitivity !== sens) {
        attackCache = { sensitivity: sens, attacks: detectAttacks(song.mono, song.rate, { left: song.left, right: song.right, sensitivity: sens, detect: 'both', timeFrom: 'band', timePoint: 'slope' }) };
      }
      const r = generateSoundDriven(attackCache.attacks, { ...opts, durationMs: analysis.durationMs, audioProfile: lastAudioProfile ?? undefined, respectCeiling: m.respectCeiling });
      if (m.metadata.version) r.map.metadata.set('Version', m.metadata.version);
      post({ id: m.id, ok: true, reached: Math.abs(r.stars - m.stars) <= 0.15, report: report(r.map), sound: { ...r.report, attacks: attackCache.attacks.length } });
    } else if (m.type === 'generate-sections') {
      if (!analysis) throw new Error('load a song first');
      const r = m.req;
      const baseMap = m.baseOsu?.trim()
        ? parseOsu(m.baseOsu)
        : createBeatmap({ keys: r.keys, bpm: r.bpm, offset: r.offset, ...r.metadata });
      if (r.timing?.length && !m.baseOsu?.trim()) baseMap.timingPoints = r.timing.map((p) => ({ ...p }));
      const toRun = m.sections.filter((s) => s.enabled !== false && (!m.onlySectionId || s.id === m.onlySectionId));
      const slices = new Map<string, Beatmap>();
      const sectionSummary: ({ id: string; name: string; t0: number; t1: number; notes: number; stars: number; target?: number; requested?: number } & Partial<SectionActuals>)[] = [];
      const resolved = resolveGenerationParams({
        engine: m.engine === 'sound' ? 'sound' : 'builtin', keys: r.keys, stars: r.stars, tolerance: r.tolerance, respectCeiling: r.respectCeiling,
        ceiling: lastAudioProfile ? estimateSongCeiling(lastAudioProfile, r.bpm, r.keys) : null, style: r.style, lnRatio: r.lnRatio,
        shapeMix: r.shapeMix as Record<string, number> | undefined, sections: toRun,
      });
      const issues: ParamIssue[] = resolved.issues;
      const accent = accentFromProfile(lastAudioProfile);
      for (let i = 0; i < toRun.length; i++) {
        const sec = toRun[i];
        const rs = resolved.sections[i];
        if (sec.isBreak || sec.pattern === 'break') {
          const empty = cloneBeatmap(baseMap); empty.notes = [];
          slices.set(sec.id, empty);
          sectionSummary.push({ id: sec.id, name: sec.name, t0: sec.t0, t1: sec.t1, notes: 0, stars: 0 });
          continue;
        }
        const preset = getSectionPattern(rs.pattern);
        const secStars = rs.stars;
        const secLn = rs.lnRatio;
        let secMap: Beatmap;
        if (m.engine === 'sound' && song) {
          const sens = 0.5;
          if (!attackCache || attackCache.sensitivity !== sens) {
            attackCache = { sensitivity: sens, attacks: detectAttacks(song.mono, song.rate, { left: song.left, right: song.right, sensitivity: sens, detect: 'both', timeFrom: 'band', timePoint: 'slope' }) };
          }
          const srRes = generateSoundDriven(attackCache.attacks, {
            keys: r.keys, stars: secStars, holds: Math.min(1, secLn * 2),
            timing: r.timing?.filter((t) => t.uninherited) ?? detectTiming(analysis),
            metadata: r.metadata, durationMs: analysis.durationMs, audioProfile: lastAudioProfile ?? undefined, range: { lo: sec.t0, hi: sec.t1 },
          });
          secMap = srRes.map;
        } else {
          const res = generateBestOf(analysis, {
            keys: r.keys, targetStars: secStars, tolerance: r.tolerance,
            style: preset.quickStyle,
            shapeMix: sec.reference?.shapeMix ?? preset.shapeMix ?? r.shapeMix,
            bpm: r.bpm, offset: r.offset, seed: sec.seed ?? (r.seed + i * 97),
            lnRatio: secLn, pitchFollow: r.pitchFollow, energyChords: r.energyChords,
            layout: r.layout, direction: r.direction, metadata: r.metadata, timingPoints: r.timing,
            audioProfile: lastAudioProfile ?? undefined, respectCeiling: r.respectCeiling && sec.pattern !== 'chordjack',
          }, 1);
          secMap = res.map;
        }
        const constrained = enforceSectionConstraints(secMap, { ...sec, pattern: rs.pattern, stars: secStars }, rs.constraints, { accent });
        secMap = sec.applyReferenceFlow === true ? applySectionReferenceFlow(constrained.map, sec) : constrained.map;
        slices.set(sec.id, secMap);
        sectionSummary.push({ id: sec.id, name: sec.name, t0: sec.t0, t1: sec.t1, target: rs.stars, requested: rs.requestedStars, ...measureSection(secMap, sec.t0, sec.t1) });
      }
      const stitched = stitchSections(baseMap, slices, m.sections, { keepBaseOutsideSections: !!m.onlySectionId });
      if (!m.onlySectionId) stitched.map = harmonizeRecurringSections(stitched.map, m.sections).map;
      if (r.metadata.version) stitched.map.metadata.set('Version', r.metadata.version);
      post({ id: m.id, ok: true, reached: true, seamFixes: stitched.seamFixes as SeamFixReport, sectionSummary, issues, report: report(stitched.map, { layout: r.layout }) });
    } else if (m.type === 'report') {
      post({ id: m.id, ok: true, report: report(parseOsu(m.osu)) });
    } else if (m.type === 'fit') {
      const src = parseOsu(m.osu);
      // contrast-aware when the song is loaded: thin quiet parts first, add in loud parts
      const f = fitDifficulty(src, m.stars, analysis ? { loudness: loudnessForMap(analysis, src) } : {});
      post({ id: m.id, ok: true, reached: f.reached, report: report(f.map) });
    }
  } catch (err) {
    post({ id: m.id, ok: false, error: (err as Error).message });
  }
};
