/** Render the two listening tracks for the current Compose preview. */
import { densePreviewSections } from '../analysis/previewdensity';
import type { SuspectedPitchJump } from '../automap/musicmap';
import type { Note } from '../core/beatmap';

export function drawPreviewTimeline(
  timeline: HTMLElement, scope: { lo: number; hi: number }, notes: readonly Note[], keys: number, stars: number,
  jumps: readonly SuspectedPitchJump[] | undefined, fmtTime: (ms: number) => string, listen: (ms: number) => void,
) {
  const pct = (t: number) => (t - scope.lo) * 100 / (scope.hi - scope.lo);
  const density = timeline.querySelector<HTMLElement>('[data-preview-track="density"]')!;
  const pitch = timeline.querySelector<HTMLElement>('[data-preview-track="pitch"]')!;
  timeline.querySelector('[data-preview-start]')!.textContent = fmtTime(scope.lo);
  timeline.querySelector('[data-preview-end]')!.textContent = fmtTime(scope.hi);
  density.textContent = 'No dense sections';
  pitch.textContent = jumps ? 'No suspected jumps' : 'Build from instruments to check';

  const marker = (track: HTMLElement, t0: number, t1: number, label: string, listenAt: number) => {
    if (!track.childElementCount) track.textContent = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.style.left = `min(${pct(t0)}%, calc(100% - 14px))`;
    button.style.width = `${pct(t1) - pct(t0)}%`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => listen(listenAt));
    track.append(button);
  };
  for (const { t0, t1, peak } of densePreviewSections(notes, scope, keys, stars)) {
    marker(density, t0, t1, `Listen to dense section at ${fmtTime(t0)} · peak ${peak} notes/s`, t0);
  }
  const groups: { first: SuspectedPitchJump; count: number }[] = [];
  for (const jump of (jumps ?? []).filter((j) => j.time >= scope.lo && j.time < scope.hi).sort((a, b) => a.time - b.time)) {
    const last = groups[groups.length - 1];
    if (last && pct(jump.time) - pct(last.first.time) < 6) last.count++;
    else groups.push({ first: jump, count: 1 });
  }
  for (const { first: j, count } of groups) {
    const detail = `${j.instrument ?? 'mix'} · ${Math.abs(j.interval)} semitones ${j.interval > 0 ? 'up' : 'down'}`;
    const label = `Listen to suspected pitch jump at ${fmtTime(j.time)} · ${detail}${count > 1 ? ` · ${count - 1} nearby` : ''}`;
    marker(pitch, j.time, j.time, label, j.time - 250);
  }
  timeline.hidden = false;
}
