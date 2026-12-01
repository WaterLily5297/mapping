/** Render the listening tracks for the current Compose preview. */
import { densePreviewSections } from '../analysis/previewdensity';
import type { MusicMap, Part, PartSound, SuspectedPitchJump } from '../automap/musicmap';
import { timbreChange } from '../automap/timbre';
import type { Note } from '../core/beatmap';
import type { StrictCollision } from '../automap/strictaudio';

export function drawPreviewTimeline(
  timeline: HTMLElement, scope: { lo: number; hi: number }, notes: readonly Note[], keys: number, stars: number,
  music: MusicMap | null, fmtTime: (ms: number) => string, listen: (ms: number) => void,
  /** strict audio mode: the sounds not written because their lane was taken */
  collisions?: StrictCollision[],
) {
  const pct = (t: number) => (t - scope.lo) * 100 / (scope.hi - scope.lo);
  const density = timeline.querySelector<HTMLElement>('[data-preview-track="density"]')!;
  const pitch = timeline.querySelector<HTMLElement>('[data-preview-track="pitch"]')!;
  const timbre = timeline.querySelector<HTMLElement>('[data-preview-track="timbre"]')!;
  const clash = timeline.querySelector<HTMLElement>('[data-preview-track="collisions"]')!;
  timeline.querySelectorAll<HTMLElement>('[data-preview-row="collisions"]').forEach((x) => { x.hidden = !collisions; });
  for (const track of [density, pitch, timbre, clash]) track.replaceChildren();
  timeline.querySelector('[data-preview-start]')!.textContent = fmtTime(scope.lo);
  timeline.querySelector('[data-preview-end]')!.textContent = fmtTime(scope.hi);
  density.textContent = 'No dense sections';
  pitch.textContent = music ? 'No suspected jumps' : 'Build from instruments to check';
  timbre.textContent = music ? 'No strong shifts' : 'Build from instruments to check';
  clash.textContent = 'No collisions';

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
  for (const jump of (music?.suspectedJumps ?? []).filter((j) => j.time >= scope.lo && j.time < scope.hi).sort((a, b) => a.time - b.time)) {
    const last = groups[groups.length - 1];
    if (last && pct(jump.time) - pct(last.first.time) < 6) last.count++;
    else groups.push({ first: jump, count: 1 });
  }
  for (const { first: j, count } of groups) {
    const detail = `${j.instrument ?? 'mix'} · ${Math.abs(j.interval)} semitones ${j.interval > 0 ? 'up' : 'down'}`;
    const label = `Listen to suspected pitch jump at ${fmtTime(j.time)} · ${detail}${count > 1 ? ` · ${count - 1} nearby` : ''}`;
    marker(pitch, j.time, j.time, label, j.time - 250);
  }
  const shifts = new Map<number, { instrument: Part['instrument']; before: PartSound; after: PartSound; change: number }>();
  for (const { instrument, sounds } of music?.parts ?? []) for (let i = 1; i < sounds.length; i++) {
    const before = sounds[i - 1], after = sounds[i];
    if (after.time < scope.lo || after.time >= scope.hi || after.time - before.time > 600) continue;
    const change = timbreChange(before.timbre, after.timbre), bin = Math.floor(pct(after.time) / 8);
    if (change >= 0.075 && change > (shifts.get(bin)?.change ?? 0)) shifts.set(bin, { instrument, before, after, change });
  }
  let last = -Infinity;
  for (const { instrument, before, after } of [...shifts.values()].sort((a, b) => a.after.time - b.after.time)) {
    if (pct(after.time) - last < 6) continue;
    last = pct(after.time);
    const label = `Listen to timbre shift at ${fmtTime(after.time)} · ${instrument} · brightness ${before.timbre.centroid} → ${after.timbre.centroid} Hz · attack ${before.timbre.attackMs} → ${after.timbre.attackMs} ms`;
    marker(timbre, after.time, after.time, label, before.time);
  }
  // every collision is listed (none are merged): the sound that was not written, and what held its lane
  for (const { sound, blockedBy } of collisions ?? []) {
    const held = blockedBy.end !== undefined ? `a hold ${fmtTime(blockedBy.time)}–${fmtTime(blockedBy.end)}` : `a note at ${fmtTime(blockedBy.time)}`;
    const label = `Listen to collision at ${fmtTime(sound.time)} · lane ${sound.lane + 1} (pan ${sound.pan.toFixed(2)}) is taken by ${held} · this sound is not written`;
    marker(clash, sound.time, sound.time, label, Math.max(scope.lo, blockedBy.time - 150));
  }
  timeline.hidden = false;
}
