/**
 * Ambiguous pulse: is the detected tempo clearly the beat, or would half or double the BPM do as well?
 *
 * The tempo model scores every candidate tempo (tempoCandidates: the heuristic's pick and its
 * metrical relatives). The chosen tempo's score is compared with the candidates at half and double
 * it; a small gap means the audio supports both readings and the mapper should choose (ranked maps
 * often differ from the detector by exactly an octave: a convention the audio does not show).
 */
import type { Analysis } from './analysis';
import { tempoCandidates, tempoScore, estimateTempo } from './analysis';
import { TEMPO_MODEL } from './tempomodel';

export interface PulseOption { factor: 0.5 | 1 | 2; bpm: number; /** score gap to the chosen tempo (0 for it; smaller = closer) */ gap: number }
export interface PulseReading { bpm: number; options: PulseOption[]; /** another reading is nearly as likely */ ambiguous: boolean }

/** an octave alternative within this score gap is reported as ambiguous (tuned, pulse-bench.ts) */
export let AMBIGUOUS_GAP = 1.5;
export function _setAmbiguousGap(g: number) { AMBIGUOUS_GAP = g; }

/** the readings of a song's (or a section's) pulse; `bpm` defaults to the estimator's choice */
export function pulseReading(a: Analysis, bpm = estimateTempo(a).bpm): PulseReading {
  const options: PulseOption[] = [{ factor: 1, bpm, gap: 0 }];
  if (!TEMPO_MODEL) return { bpm, options, ambiguous: false };
  const { cands } = tempoCandidates(a);
  const near = (b: number) => cands.filter((c) => Math.abs(c.bpm / b - 1) < 0.02).sort((x, y) => Math.abs(x.bpm - b) - Math.abs(y.bpm - b))[0];
  const self = near(bpm);
  if (!self) return { bpm, options, ambiguous: false };
  const s0 = tempoScore(TEMPO_MODEL, self.x);
  for (const f of [0.5, 2] as const) {
    const c = near(bpm * f);
    if (c) options.push({ factor: f, bpm: Math.round(bpm * f * 100) / 100, gap: s0 - tempoScore(TEMPO_MODEL, c.x) });
  }
  return { bpm, options, ambiguous: options.some((o) => o.factor !== 1 && o.gap < AMBIGUOUS_GAP) };
}

/** a proposed line with its pulse readings (for the editor's proposal table) */
export interface LineWithPulse { time: number; beatLength: number; pulse?: PulseOption[]; ambiguous?: boolean; baseBeatLength?: number; factor?: number }
export function annotatePulse<T extends { time: number; beatLength: number }>(a: Analysis, lines: T[], slice: (a: Analysis, t0: number, t1: number) => Analysis): (T & LineWithPulse)[] {
  const ls = [...lines].sort((x, y) => x.time - y.time);
  return ls.map((l, i) => {
    const t0 = Math.max(0, l.time), t1 = Math.min(a.durationMs, ls[i + 1]?.time ?? a.durationMs);
    if (t1 - t0 < 8000) return { ...l };
    const r = pulseReading(slice(a, t0, t1), 60000 / l.beatLength);
    return r.options.length > 1 ? { ...l, pulse: r.options, ambiguous: r.ambiguous, baseBeatLength: l.beatLength, factor: 1 } : { ...l };
  });
}
