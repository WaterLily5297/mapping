/**
 * One AI run with Advanced Settings (advanced.ts), shared by the editor server and the CLI:
 * patch the model request, score candidates on the user's criteria, pick per section, refine, and
 * report what each step did. With neutral settings nothing changes and nothing is computed.
 */
import type { Beatmap } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import type { AiOptions } from './mapperatorinator';
import { extractCues, type MusicCues, CUE_GROUPS } from './cues';
import { forcePatterns, type PatternForceReport } from './forcepatterns';
import {
  isNeutral, modelPatch, normalizeAdvanced, refineChart, scoreChart, sectionsFor, spliceSections,
  type AiAdvancedSettings, type ChartScore, type RefineReport,
} from './advanced';

export interface AdvancedReport {
  settings: AiAdvancedSettings;
  /** what the settings changed in the model request */
  model: string[];
  cues: { count: number; groups: Record<string, number>; stereo: boolean; breaks: { t0: number; t1: number }[] };
  /** each candidate's score on the user's criteria */
  candidates: ChartScore[];
  /** section-wise picking: which candidate each section came from */
  sections?: { t0: number; t1: number; candidate: number }[];
  before: ChartScore;
  after: ChartScore;
  refine: RefineReport;
  /** forced patterns: style, chord changes, and each requested tag before and after */
  patterns?: PatternForceReport;
}

export interface AdvancedSession {
  settings: AiAdvancedSettings;
  active: boolean;
  /** apply the model patch to the request (before generation) */
  patch(opts: AiOptions): void;
  /** the extra best-of-N score of a candidate (0 … 1) */
  extraScore(map: Beatmap): number;
  /** the chart's shape: section-wise pick (when asked, several candidates) and forced patterns; run before the star fit */
  shape(best: Beatmap, all: readonly Beatmap[]): Beatmap;
  /** the careful edits and the report; run after the star fit, so it does not undo them */
  refine(map: Beatmap): { map: Beatmap; report: AdvancedReport } | null;
}

export interface AdvancedAudio { mono: Float32Array; left?: Float32Array; right?: Float32Array; rate: number }

export function advancedSession(raw: unknown, o: {
  audio: () => AdvancedAudio | null; sections?: readonly { t0: number; t1: number }[]; stars?: number; log?: (s: string) => void;
  /** the part of the song that was generated (start / end); scores look at that part only */
  range?: { lo: number; hi: number };
}): AdvancedSession {
  const settings = normalizeAdvanced(raw);
  const active = raw !== undefined && raw !== null && !isNeutral(settings);
  const notes: string[] = [];
  let cues: MusicCues | null | undefined;
  const cuesFor = (map: Beatmap): MusicCues | null => {
    if (cues !== undefined) return cues;
    const a = o.audio();
    if (!a) { o.log?.('advanced settings: the song could not be read, so nothing is scored or refined'); return (cues = null); }
    // breaks follow the chart's own beat (its first red line)
    const red = map.timingPoints.find((t) => t.uninherited && t.beatLength > 0);
    cues = extractCues(a.mono, a.rate, { left: a.left, right: a.right, beatMs: red?.beatLength, beatOffsetMs: red?.time });
    o.log?.(`advanced settings: ${cues.cues.length} sounds, ${cues.breaks.length} breaks${cues.stereo ? '' : ' (mono: no stereo direction)'}`);
    return cues;
  };
  const candidates: ChartScore[] = [];
  let requested: string[] = [];
  let sections: AdvancedReport['sections'];
  let patterns: PatternForceReport | undefined;
  return {
    settings, active,
    patch(opts) {
      requested = [...(opts.descriptors ?? [])];
      if (!active) return;
      const p = modelPatch(settings, opts);
      if (p.temperature !== undefined) opts.temperature = p.temperature;
      if (p.topP !== undefined) opts.topP = p.topP;
      if (p.cfgScale !== undefined) opts.cfgScale = p.cfgScale;
      if (p.timeshiftBias !== undefined) opts.timeshiftBias = p.timeshiftBias;
      if (p.descriptors) opts.descriptors = p.descriptors;
      if (p.negativeDescriptors) opts.negativeDescriptors = p.negativeDescriptors;
      notes.push(...p.notes);
      for (const n of p.notes) o.log?.(`advanced settings: ${n}`);
    },
    extraScore(map) {
      if (!active) return 0;
      const c = cuesFor(map);
      if (!c) return 0;
      const s = scoreChart(map, c, settings, o.range);
      candidates.push(s);
      return s.total / 100;
    },
    shape(best, all) {
      if (!active) return best;
      const c = cuesFor(best);
      if (!c) return best;
      let map = best;
      if (settings.model.sectionWise && all.length > 1) {
        const secs = sectionsFor(c.durationMs, o.sections).filter((x) => !o.range || (x.t1 > o.range.lo && x.t0 < o.range.hi));
        const r = spliceSections(all, c, settings, secs);
        map = r.map;
        sections = secs.map((x, i) => ({ ...x, candidate: r.picks[i] }));
        o.log?.(`advanced settings: section-wise picking from ${all.length} candidates: ${r.picks.map((p) => p + 1).join(' ')}`);
      }
      if (!candidates.length) for (const m of all) candidates.push(scoreChart(m, c, settings, o.range));
      if (settings.patterns.force) {
        const force = { style: settings.patterns.style, mix: settings.patterns.mix, tags: settings.patterns.tags ?? requested, seed: 7 };
        let f = forcePatterns(map, force);
        if (o.stars !== undefined) {
          // a style's thinner chords (stream, tech) can take the chart under the star target, and
          // the star fit adds notes only where they stay clean; then keep the AI's chord sizes
          const target = o.stars, before = starRating(map).stars;
          let after = starRating(f.map).stars;
          if (after < target - 0.1 && after < before - 0.05) {
            const k = forcePatterns(map, { ...force, keepChords: true });
            const ks = starRating(k.map).stars;
            if (Math.abs(ks - target) < Math.abs(after - target)) { f = k; after = ks; }
          }
          f.report.stars = { before: +before.toFixed(2), after: +after.toFixed(2), target: +target.toFixed(2) };
        }
        map = f.map;
        patterns = f.report;
        o.log?.(`advanced settings: forced ${f.report.style} patterns on ${f.report.rows} rows (${f.report.tags.map((t) => `${t.tag} ${t.before ? 'yes' : 'no'}→${t.after ? 'yes' : 'no'}${t.shapes ? ` (judged on rhythm, which forcing keeps; its shapes ${Math.round(t.shapes.before * 100)}%→${Math.round(t.shapes.after * 100)}% of rows)` : ''}`).join(', ') || 'no tags requested'})${f.report.stars ? `; ${f.report.stars.before}★ → ${f.report.stars.after}★ (target ${f.report.stars.target}★${f.report.keptChords ? ', chord sizes kept to stay near it' : ''})` : ''}`);
      }
      return map;
    },
    refine(map) {
      if (!active) return null;
      const c = cuesFor(map);
      if (!c) return null;
      // forced patterns stay: no lane steering or hand balancing on top of them
      const refineWith = settings.patterns.force ? { ...settings, melodyFollow: 0, soundDirection: 0, keystroke: { ...settings.keystroke, handBalance: 0 } } : settings;
      const before = scoreChart(map, c, settings, o.range);
      const r = refineChart(map, c, refineWith, { stars: o.stars });
      const after = scoreChart(r.map, c, settings, o.range);
      return {
        map: r.map,
        report: {
          settings, model: notes, candidates, sections, before, after, refine: r.report, patterns,
          cues: { count: c.cues.length, groups: Object.fromEntries(CUE_GROUPS.map((g) => [g, c.cues.filter((x) => x.group === g).length])), stereo: c.stereo, breaks: c.breaks },
        },
      };
    },
  };
}
