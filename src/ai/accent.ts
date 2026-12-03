/**
 * Musical accent strength over time (0..1), used when strict constraints have to thin or add
 * notes: thinning keeps the rows on the strongest sounds, filling puts new notes on them.
 * Built from the Audio Intelligence profile (coarse, always there in the Studio) and/or the
 * extracted music cues (fine, per sound). Pure; song-agnostic.
 */
import type { AudioProfile } from '../automap/audiofeatures';
import type { MusicCue } from './cues';

export type AccentFn = (t: number) => number;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** coarse accent from the profile timelines: percussive activity, novelty and energy */
export function accentFromProfile(p: Pick<AudioProfile, 'durationMs' | 'bins' | 'tracks'> | null | undefined): AccentFn | undefined {
  if (!p || !(p.durationMs > 0) || !(p.bins > 0)) return undefined;
  const { percussive, novelty, energy } = p.tracks;
  const n = p.bins;
  const v = new Array<number>(n);
  let hi = 1e-9;
  for (let i = 0; i < n; i++) {
    v[i] = 0.5 * (percussive[i] ?? 0) + 0.3 * (novelty[i] ?? 0) + 0.2 * (energy[i] ?? 0);
    if (v[i] > hi) hi = v[i];
  }
  for (let i = 0; i < n; i++) v[i] /= hi;
  return (t) => v[Math.max(0, Math.min(n - 1, Math.floor((t / p.durationMs) * n)))] ?? 0;
}

/** fine accent from the extracted sounds: the strongest sound within `windowMs` of t */
export function accentFromCues(cues: readonly Pick<MusicCue, 't' | 'strength'>[] | null | undefined, windowMs = 35): AccentFn | undefined {
  if (!cues?.length) return undefined;
  const sorted = [...cues].sort((a, b) => a.t - b.t);
  const ts = sorted.map((c) => c.t);
  return (t) => {
    let lo = 0, hi = ts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m] < t - windowMs) lo = m + 1; else hi = m; }
    let best = 0;
    for (let i = lo; i < ts.length && ts[i] <= t + windowMs; i++) {
      const w = 1 - Math.abs(ts[i] - t) / (windowMs * 2);
      best = Math.max(best, clamp01(sorted[i].strength) * w);
    }
    return best;
  };
}

/** the fine accent where there is one, the coarse one under it */
export function combineAccents(fine?: AccentFn, coarse?: AccentFn): AccentFn | undefined {
  if (!fine && !coarse) return undefined;
  if (!fine) return coarse;
  if (!coarse) return fine;
  return (t) => clamp01(0.7 * fine(t) + 0.3 * coarse(t));
}
