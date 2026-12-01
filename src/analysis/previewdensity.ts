/** Find overlapping busy seconds in a generated preview, in acoustic time for listening. */
import { instrumentLimits } from '../automap/musicchart';
import { SYNC_LEAD_MS } from '../automap/sounddriven';
import type { Note } from '../core/beatmap';

export function densePreviewSections(notes: readonly Note[], scope: { lo: number; hi: number }, keys: number, stars: number) {
  const { peakNotes, jackMs } = instrumentLimits(stars, keys);
  const guide = Math.min(peakNotes, keys * Math.ceil(1000 / jackMs));
  const minimum = Math.max(2, Math.ceil(guide * 0.8));
  const times = notes.map((n) => n.time - SYNC_LEAD_MS).filter((time) => time >= scope.lo && time < scope.hi).sort((a, b) => a - b);
  const spans: { t0: number; t1: number; peak: number }[] = [];
  let end = 0;
  for (let i = 0; i < times.length; i++) {
    const t0 = times[i], t1 = Math.min(scope.hi, t0 + 1000);
    while (end < times.length && times[end] < t1) end++;
    const peak = end - i;
    if (peak < minimum) continue;
    const last = spans[spans.length - 1];
    if (last && t0 <= last.t1) {
      last.t1 = t1;
      last.peak = Math.max(last.peak, peak);
    } else spans.push({ t0, t1, peak });
  }
  return spans;
}
