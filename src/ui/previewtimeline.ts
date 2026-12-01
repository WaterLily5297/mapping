/** Render the listening tracks for the current Compose preview. */
import { densePreviewSections } from '../analysis/previewdensity';
import type { MusicMap, Part, PartSound, SuspectedPitchJump } from '../automap/musicmap';
import { timbreChange } from '../automap/timbre';
import type { Note } from '../core/beatmap';
import type { VibeSound } from '../automap/vibemapping';

const END_HOW: Record<VibeSound['endBy'], string> = {
  level: 'its band fell 10 dB under its peak',
  'own-bins': 'followed on its own frequencies and channels until they fell 10 dB',
  masked: 'a later sound at nearly the same place took over its frequencies: struck again, or not separable in the mix',
  'audio-end': 'the audio ended',
};

export function drawPreviewTimeline(
  timeline: HTMLElement, scope: { lo: number; hi: number }, notes: readonly Note[], keys: number, stars: number,
  music: MusicMap | null, fmtTime: (ms: number) => string, listen: (ms: number) => void,
  /** Vibe Mapping: every sound, written or blocked */
  sounds?: VibeSound[],
) {
  const pct = (t: number) => (t - scope.lo) * 100 / (scope.hi - scope.lo);
  const density = timeline.querySelector<HTMLElement>('[data-preview-track="density"]')!;
  const pitch = timeline.querySelector<HTMLElement>('[data-preview-track="pitch"]')!;
  const timbre = timeline.querySelector<HTMLElement>('[data-preview-track="timbre"]')!;
  const clash = timeline.querySelector<HTMLElement>('[data-preview-track="collisions"]')!;
  timeline.querySelectorAll<HTMLElement>('[data-preview-row="collisions"]').forEach((x) => { x.hidden = !sounds; });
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
  const held = (b: NonNullable<VibeSound['blockedBy']>) => b.end !== undefined ? `a hold ${fmtTime(b.time)}–${fmtTime(b.end)}` : `a note at ${fmtTime(b.time)}`;
  for (const s of sounds ?? []) {
    if (!s.blockedBy) continue;
    const label = `Listen to collision at ${fmtTime(s.time)} · lane ${s.lane + 1} (position ${s.pan.toFixed(2)}) is taken by ${held(s.blockedBy)} · this sound is not written`;
    marker(clash, s.time, s.time, label, Math.max(scope.lo, s.blockedBy.time - 150));
  }
  // the sound table: start, end and how it was found, left/right energy, lane, written or not
  const table = timeline.querySelector<HTMLElement>('.sound-table');
  if (table && sounds) {
    const row = (cells: string[], cls = '') => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; for (const c of cells) { const span = document.createElement('span'); span.textContent = c; b.append(span); } return b; };
    const head = row(['start', 'end (found by)', 'lane', 'L / R', 'x', 'written'], 'head');
    head.disabled = true;
    const shown = sounds.slice(0, 2000);
    table.replaceChildren(head, ...shown.map((s) => {
      const end = s.end !== undefined ? `${s.end} (${s.endBy})` : `tap ${Math.round(s.sustainMs)} ms`;
      const b = row([String(s.time), end, String(s.lane + 1), `${Math.round(s.left * 100)} / ${Math.round(s.right * 100)}`, s.pan.toFixed(2), s.blockedBy ? `no: ${held(s.blockedBy)}` : 'yes'], s.blockedBy ? 'blocked' : '');
      b.title = `${s.source}: detected at ${s.detected} ms, sustain ${s.sustainMs} ms (${END_HOW[s.endBy]}${s.through ? `, through ${s.through} later sound${s.through === 1 ? '' : 's'}` : ''}${s.maskedBy !== undefined ? `, taken over at ${s.maskedBy} ms` : ''}), bands ${s.bands.join(', ')}${s.centred ? ', centred' : ''}`;
      b.setAttribute('aria-label', `Listen to sound at ${fmtTime(s.time)}, lane ${s.lane + 1}`);
      b.addEventListener('click', () => listen(Math.max(scope.lo, s.time - 150)));
      return b;
    }));
    if (sounds.length > shown.length) table.append(row([`… ${sounds.length - shown.length} more: narrow the scope`]));
  }
  timeline.hidden = false;
}
