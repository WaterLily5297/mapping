/** Render the listening tracks, collision markers, musical analysis segments, and per-event inspector for Compose preview. */
import { densePreviewSections } from '../analysis/previewdensity';
import type { MusicMap, Part, PartSound, SuspectedPitchJump } from '../automap/musicmap';
import { timbreChange } from '../automap/timbre';
import type { Note } from '../core/beatmap';
import type { VibeSound } from '../automap/vibemapping';
import type { EndReason, SoundEvent, VibeTrace } from '../vibe';
import { SIGNAL, rgba } from './palette';

const END_HOW_V1: Record<VibeSound['endBy'], string> = {
  level: 'its band fell 10 dB under its peak',
  'own-bins': 'followed on its own frequencies and channels until they fell 10 dB',
  masked: 'a later sound at nearly the same place took over its frequencies: struck again, or not separable in the mix',
  'audio-end': 'the audio ended',
};

const END_HOW_V2: Record<EndReason, string> = {
  decay: 'natural acoustic decay to endDropDb under peak',
  release: 'rapid note-off release after sustain plateau',
  'reverb-tail': 'rapid drop followed by slow room reverb tail',
  restruck: 'same pitch re-articulated at the same stereo position',
  'taken-over': 'later sound at nearly the same place took over >80% of its spectral energy',
  'audio-end': 'the audio ended while sustaining',
};

const MOOD_COLOR: Record<string, string> = {
  sparse: 'rgba(138,148,168,0.45)',
  calm: 'rgba(127,211,224,0.6)',
  ambient: 'rgba(199,166,255,0.65)',
  building: 'rgba(244,196,106,0.75)',
  driving: 'rgba(255,154,122,0.8)',
  intense: rgba(SIGNAL, 0.88),
};

function renderEventInspector(box: HTMLElement | null, ev: SoundEvent, fmtTime: (ms: number) => string) {
  if (!box) return;
  const dur = ev.endMs - ev.startMs;
  const lines = [
    `Event: ${ev.id} (${ev.source})`,
    `Status: ${ev.status.toUpperCase()}${ev.blockedBy ? ` — blocked by ${ev.blockedBy} (${ev.selectionRule ?? 'deterministic'})` : ''}`,
    `Timing: start ${ev.startMs.toFixed(2)} ms (${fmtTime(ev.startMs)}) → end ${ev.endMs.toFixed(2)} ms (${dur.toFixed(1)} ms)`,
    `Written: ${ev.note ? `${ev.note.timeMs}${ev.note.endMs !== undefined ? `–${ev.note.endMs} ms (LN)` : ' ms (tap)'} in lane ${ev.note.lane + 1}` : 'not written (unexported)'}`,
    `End reason: ${ev.endReason} — ${END_HOW_V2[ev.endReason]}${ev.endedBy ? ` (by ${ev.endedBy})` : ''}`,
    `Stereo: pan ${ev.stereo.pan.toFixed(3)} → lane ${ev.lane + 1} | L/R ${Math.round(ev.stereo.left * 100)}%/${Math.round(ev.stereo.right * 100)}% | conf ${ev.stereo.confidence.toFixed(2)} (${ev.stereo.centerKind}, ${ev.stereo.method})`,
    `Pitch & timbre: ${ev.pitchHz ? `${ev.pitchHz.toFixed(1)} Hz (clarity ${ev.pitchClarity.toFixed(2)})` : 'unpitched'} | centroid ${ev.timbre.brightnessHz} Hz | attack ${ev.timbre.attackMs} ms | decay ${ev.timbre.decayDbPerS} dB/s | level ${ev.timbre.levelDb} dB (rel ${ev.timbre.relativeDynamicsDb >= 0 ? '+' : ''}${ev.timbre.relativeDynamicsDb} dB)`,
    `Instrument guess: ${ev.instrument.label} (${ev.instrument.role}, conf ${ev.instrument.confidence.toFixed(2)})`,
    `Candidates (${ev.candidates.length}): ${ev.candidates.slice(0, 6).join(', ')}${ev.joinedBecause.length ? ` | joined: ${ev.joinedBecause.join('; ')}` : ''}`,
  ];
  box.textContent = lines.join('\n');
  box.hidden = false;
}

export function drawPreviewTimeline(
  timeline: HTMLElement,
  scope: { lo: number; hi: number },
  notes: readonly Note[],
  keys: number,
  stars: number,
  music: MusicMap | null,
  fmtTime: (ms: number) => string,
  listen: (ms: number) => void,
  /** Previous Vibe Mapping v1 sounds (optional) */
  sounds?: VibeSound[],
  /** New Independent Strict Vibe Mapping v2 full trace (optional) */
  trace?: VibeTrace,
  /** a Strict v2 sound was picked (collision marker or sound row), for the workbench overlays */
  onSelectEvent?: (ev: SoundEvent) => void,
) {
  const pct = (t: number) => ((t - scope.lo) * 100) / Math.max(1, scope.hi - scope.lo);
  const density = timeline.querySelector<HTMLElement>('[data-preview-track="density"]')!;
  const pitch = timeline.querySelector<HTMLElement>('[data-preview-track="pitch"]')!;
  const timbre = timeline.querySelector<HTMLElement>('[data-preview-track="timbre"]')!;
  const clash = timeline.querySelector<HTMLElement>('[data-preview-track="collisions"]')!;
  const musical = timeline.querySelector<HTMLElement>('[data-preview-track="musical"]');
  const inspector = timeline.querySelector<HTMLElement>('#vibe-inspector');
  if (inspector) { inspector.hidden = true; inspector.textContent = ''; }

  const hasVibe = !!sounds || !!trace;
  timeline.querySelectorAll<HTMLElement>('[data-preview-row="collisions"]').forEach((x) => { x.hidden = !hasVibe; });
  timeline.querySelectorAll<HTMLElement>('[data-preview-row="musical"]').forEach((x) => { x.hidden = !trace; });
  for (const track of [density, pitch, timbre, clash, ...(musical ? [musical] : [])]) track.replaceChildren();

  timeline.querySelector('[data-preview-start]')!.textContent = fmtTime(scope.lo);
  timeline.querySelector('[data-preview-end]')!.textContent = fmtTime(scope.hi);
  density.textContent = 'No dense sections';
  pitch.textContent = music ? 'No suspected jumps' : 'Build from instruments to check';
  timbre.textContent = music ? 'No strong shifts' : 'Build from instruments to check';
  clash.textContent = 'No collisions';
  if (musical) musical.textContent = 'No segments';

  const marker = (track: HTMLElement, t0: number, t1: number, label: string, listenAt: number, color?: string, onClickExtra?: () => void) => {
    if (!track.childElementCount) track.textContent = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.style.left = `min(${Math.max(0, pct(t0))}%, calc(100% - 14px))`;
    button.style.width = `${Math.max(0, pct(t1) - pct(t0))}%`;
    if (color) button.style.background = color;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => {
      onClickExtra?.();
      listen(listenAt);
    });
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
  for (const { instrument, sounds: ps } of music?.parts ?? []) {
    for (let i = 1; i < ps.length; i++) {
      const before = ps[i - 1], after = ps[i];
      if (after.time < scope.lo || after.time >= scope.hi || after.time - before.time > 600) continue;
      const change = timbreChange(before.timbre, after.timbre), bin = Math.floor(pct(after.time) / 8);
      if (change >= 0.075 && change > (shifts.get(bin)?.change ?? 0)) shifts.set(bin, { instrument, before, after, change });
    }
  }
  let last = -Infinity;
  for (const { instrument, before, after } of [...shifts.values()].sort((a, b) => a.after.time - b.after.time)) {
    if (pct(after.time) - last < 6) continue;
    last = pct(after.time);
    const label = `Listen to timbre shift at ${fmtTime(after.time)} · ${instrument} · brightness ${before.timbre.centroid} → ${after.timbre.centroid} Hz · attack ${before.timbre.attackMs} → ${after.timbre.attackMs} ms`;
    marker(timbre, after.time, after.time, label, before.time);
  }

  const table = timeline.querySelector<HTMLElement>('#gen-sounds .sound-table') ?? timeline.querySelector<HTMLElement>('.sound-table');
  const makeRow = (cells: string[], cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    for (const c of cells) {
      const span = document.createElement('span');
      span.textContent = c;
      b.append(span);
    }
    return b;
  };

  if (trace) {
    // Stage 3 musical analysis segments track
    if (musical) {
      for (const seg of trace.musicalAnalysis.segments) {
        if (seg.t1Ms < scope.lo || seg.t0Ms > scope.hi) continue;
        const t0 = Math.max(scope.lo, seg.t0Ms);
        const t1 = Math.min(scope.hi, seg.t1Ms);
        const label = `${fmtTime(seg.t0Ms)}–${fmtTime(seg.t1Ms)} · ${seg.mood} · energy ${Math.round(seg.energy * 100)}% (±${Math.round(seg.uncertainty * 100)}% unc) · ${seg.eventRateHz} ev/s · ${seg.meanLevelDb} dB`;
        marker(musical, t0, t1, label, seg.t0Ms, MOOD_COLOR[seg.mood] ?? 'rgba(154,180,255,0.6)');
      }
    }

    // Stage 5 collision markers (every unexported/collided event listed individually)
    const evById = new Map(trace.events.map((e) => [e.id, e]));
    for (const c of trace.collisions) {
      const blk = c.blockingEndMs !== undefined
        ? `a hold ${fmtTime(c.blockingStartMs)}–${fmtTime(c.blockingEndMs)}`
        : `a note at ${fmtTime(c.blockingStartMs)}`;
      const ev = evById.get(c.eventId);
      const label = `Listen to collision at ${fmtTime(c.timeMs)} · lane ${c.lane + 1} (position ${c.pan.toFixed(2)}) is taken by ${blk} · this sound is not written (${c.selectionRule})`;
      marker(clash, c.timeMs, c.timeMs, label, Math.max(scope.lo, c.blockingStartMs - 150), undefined, () => {
        if (ev) { renderEventInspector(inspector, ev, fmtTime); onSelectEvent?.(ev); }
      });
    }

    // Sound event table (v2)
    if (table) {
      const head = makeRow(['start', 'end (found by)', 'lane', 'L / R', 'x', 'written'], 'head');
      head.disabled = true;
      const scoped = trace.events.filter((e) => e.status !== 'out-of-range');
      const shown = scoped.slice(0, 2000);
      table.replaceChildren(
        head,
        ...shown.map((ev) => {
          const time = Math.round(ev.startMs);
          const dur = Math.max(0, ev.endMs - ev.startMs);
          const endCell =
            ev.note?.endMs !== undefined
              ? `${ev.note.endMs} (${ev.endReason})`
              : dur >= trace.settings.holdFromMs
                ? `${Math.round(ev.endMs)} (${ev.endReason})`
                : `tap ${Math.round(dur)} ms`;
          const blkEv = ev.blockedBy ? evById.get(ev.blockedBy) : undefined;
          const blkText = ev.blockedBy
            ? blkEv?.note?.endMs !== undefined
              ? `no: a hold ${fmtTime(blkEv.note.timeMs)}–${fmtTime(blkEv.note.endMs)}`
              : `no: a note at ${fmtTime(blkEv?.startMs ?? ev.startMs)}`
            : 'yes';
          const b = makeRow(
            [
              String(time),
              endCell,
              String(ev.lane + 1),
              `${Math.round(ev.stereo.left * 100)} / ${Math.round(ev.stereo.right * 100)}`,
              ev.stereo.pan.toFixed(2),
              blkText,
            ],
            ev.status === 'blocked' ? 'blocked' : '',
          );
          b.title = `${ev.id}: start ${ev.startMs} ms, sustain ${dur.toFixed(1)} ms (${END_HOW_V2[ev.endReason]}), pan ${ev.stereo.pan} (conf ${ev.stereo.confidence}, ${ev.stereo.centerKind}), ${ev.instrument.label} (${ev.instrument.confidence})`;
          b.setAttribute('aria-label', `Listen to sound at ${fmtTime(time)}, lane ${ev.lane + 1}`);
          b.addEventListener('click', () => {
            renderEventInspector(inspector, ev, fmtTime);
            onSelectEvent?.(ev);
            listen(Math.max(scope.lo, time - 150));
          });
          return b;
        }),
      );
      if (scoped.length > shown.length) table.append(makeRow([`… ${scoped.length - shown.length} more: narrow the scope`]));
    }
  } else if (sounds) {
    // Previous Vibe Mapping v1 rendering (kept intact for comparison)
    const held = (b: NonNullable<VibeSound['blockedBy']>) =>
      b.end !== undefined ? `a hold ${fmtTime(b.time)}–${fmtTime(b.end)}` : `a note at ${fmtTime(b.time)}`;
    for (const s of sounds) {
      if (!s.blockedBy) continue;
      const label = `Listen to collision at ${fmtTime(s.time)} · lane ${s.lane + 1} (position ${s.pan.toFixed(2)}) is taken by ${held(s.blockedBy)} · this sound is not written`;
      marker(clash, s.time, s.time, label, Math.max(scope.lo, s.blockedBy.time - 150));
    }
    if (table) {
      const head = makeRow(['start', 'end (found by)', 'lane', 'L / R', 'x', 'written'], 'head');
      head.disabled = true;
      const shown = sounds.slice(0, 2000);
      table.replaceChildren(
        head,
        ...shown.map((s) => {
          const end = s.end !== undefined ? `${s.end} (${s.endBy})` : `tap ${Math.round(s.sustainMs)} ms`;
          const b = makeRow(
            [String(s.time), end, String(s.lane + 1), `${Math.round(s.left * 100)} / ${Math.round(s.right * 100)}`, s.pan.toFixed(2), s.blockedBy ? `no: ${held(s.blockedBy)}` : 'yes'],
            s.blockedBy ? 'blocked' : '',
          );
          b.title = `${s.source}: detected at ${s.detected} ms, sustain ${s.sustainMs} ms (${END_HOW_V1[s.endBy]}${s.through ? `, through ${s.through} later sound${s.through === 1 ? '' : 's'}` : ''}${s.maskedBy !== undefined ? `, taken over at ${s.maskedBy} ms` : ''}), bands ${s.bands.join(', ')}${s.centred ? ', centred' : ''}`;
          b.setAttribute('aria-label', `Listen to sound at ${fmtTime(s.time)}, lane ${s.lane + 1}`);
          b.addEventListener('click', () => listen(Math.max(scope.lo, s.time - 150)));
          return b;
        }),
      );
      if (sounds.length > shown.length) table.append(makeRow([`… ${sounds.length - shown.length} more: narrow the scope`]));
    }
  }

  timeline.hidden = false;
}
