/**
 * Compose workbench diagnostics around a Strict Vibe v2 preview: the synced spectrogram with its
 * stereo-pan overlay, and collision auditioning (listen to the blocked sound, the note blocking it,
 * both in turn, or the mix around them with onset ticks; note a verdict per collision; export the
 * verdicts). Everything here only reads the trace; Strict v2 output is never changed.
 */
import type { AudioPlayer } from './audio';
import { SpectroController } from './spectrogram';
import { concatClips, eventBand, eventClipRange, playClip, renderClip, stopClip, type Clip } from './audition';
import type { SoundEvent, VibeCollision, VibeTrace } from '../vibe/types';

export type CollisionVerdict = 'independent' | 'artifact' | 'unsure';

export interface WorkbenchDeps {
  audio: AudioPlayer;
  seek(ms: number): void;
  fmtTime(ms: number): string;
  status(msg: string): void;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function setupWorkbench(d: WorkbenchDeps) {
  const spectro = new SpectroController(
    { canvas: $<HTMLCanvasElement>('spec-canvas'), panStrip: $<HTMLCanvasElement>('spec-pan-strip'), readout: $('spec-readout') },
    () => {
      const a = d.audio;
      if (!a.samples) return null;
      const rate = (a.constructor as typeof AudioPlayer).ANALYSIS_RATE;
      return a.stereo ? { left: a.stereo[0], right: a.stereo[1], rate, key: `${a.fileName}:${a.samples.length}` } : { left: a.samples, right: null, rate, key: `${a.fileName}:${a.samples.length}` };
    },
    (ms) => d.seek(ms),
  );
  let trace: VibeTrace | null = null;
  let evById = new Map<string, SoundEvent>();
  let collisions: VibeCollision[] = [];
  let selected = -1;
  const verdicts = new Map<string, CollisionVerdict>();

  const visible = () => !$('vibe-spectro').hidden && !$('gen-timeline').hidden;
  const repaint = () => { if (visible()) spectro.render(d.audio.now()); };

  $<HTMLSelectElement>('spec-mode').addEventListener('change', (e) => { spectro.mode = (e.target as HTMLSelectElement).value === 'follow' ? 'follow' : 'scope'; repaint(); });
  $<HTMLInputElement>('spec-pan').addEventListener('change', (e) => { spectro.byPan = (e.target as HTMLInputElement).checked; repaint(); });
  $<HTMLInputElement>('spec-events').addEventListener('change', (e) => { spectro.showEvents = (e.target as HTMLInputElement).checked; repaint(); });

  // keep the playhead in step while playing
  let raf = 0;
  const loop = () => { raf = 0; if (d.audio.playing && visible()) { repaint(); raf = requestAnimationFrame(loop); } };
  d.audio.el.addEventListener('play', () => { if (!raf) raf = requestAnimationFrame(loop); });
  d.audio.el.addEventListener('seeked', repaint);

  // ---------------------------------------------------------------- collision auditioning
  const panel = $('vibe-audition');
  const say = (t: string) => { $('aud-status').textContent = t; };
  const source = () => {
    const a = d.audio;
    if (!a.samples) return null;
    const rate = (a.constructor as typeof AudioPlayer).ANALYSIS_RATE;
    return { L: a.stereo ? a.stereo[0] : a.samples, R: a.stereo ? a.stereo[1] : null, rate };
  };
  const current = () => {
    const c = collisions[selected];
    return c ? { c, blocked: evById.get(c.eventId), blocker: evById.get(c.blockedByEventId) } : null;
  };
  const clipOf = (ev: SoundEvent, ticks: boolean): Clip | null => {
    const s = source();
    if (!s) return null;
    const r = eventClipRange(ev);
    return renderClip(s.L, s.R, s.rate, {
      ...r,
      band: $<HTMLInputElement>('aud-band').checked ? eventBand(ev, s.rate) : undefined,
      ticks: ticks ? [{ ms: ev.startMs, hz: 1760 }] : [],
    });
  };
  const play = async (what: 'blocked' | 'blocker' | 'ab' | 'context') => {
    const cur = current();
    if (!cur?.blocked || !cur.blocker) { say('Pick a collision first.'); return; }
    const s = source();
    if (!s) { say('Load the audio first.'); return; }
    const ticks = $<HTMLInputElement>('aud-ticks').checked;
    let clip: Clip | null = null, label = '';
    if (what === 'blocked') { clip = clipOf(cur.blocked, ticks); label = `blocked sound ${cur.blocked.id}`; }
    else if (what === 'blocker') { clip = clipOf(cur.blocker, ticks); label = `blocking note ${cur.blocker.id}`; }
    else if (what === 'ab') {
      const a = clipOf(cur.blocker, ticks), b = clipOf(cur.blocked, ticks);
      if (a && b) clip = concatClips([a, b], 300);
      label = 'blocking note, then blocked sound';
    } else {
      const lo = Math.max(0, Math.min(cur.blocker.startMs, cur.blocked.startMs) - 400);
      const hi = Math.max(cur.blocked.startMs, Math.min(cur.blocker.endMs, cur.blocker.startMs + 2500)) + 500;
      clip = renderClip(s.L, s.R, s.rate, { fromMs: lo, toMs: hi, ticks: ticks ? [{ ms: cur.blocker.startMs, hz: 880 }, { ms: cur.blocked.startMs, hz: 1760 }] : [] });
      label = 'the mix around both (low tick: blocking note, high tick: blocked sound)';
    }
    if (!clip) return;
    if (d.audio.playing) await d.audio.toggle().catch(() => {});
    const secs = (clip.left.length / clip.rate).toFixed(2);
    panel.dataset.playing = what;
    say(`Auditioning ${label} (${secs} s)${$<HTMLInputElement>('aud-band').checked && what !== 'context' ? ', band-isolated' : ''}.`);
    try { await playClip(clip); }
    catch (e) { say(`Audition failed: ${(e as Error).message}`); }
    finally { if (panel.dataset.playing === what) delete panel.dataset.playing; }
  };

  const showSelected = () => {
    const cur = current();
    const title = $('aud-title');
    if (!cur) { title.textContent = collisions.length ? `${collisions.length} collisions` : 'No collisions in this preview'; return; }
    const { c, blocked, blocker } = cur;
    const held = c.blockingEndMs !== undefined ? `hold ${d.fmtTime(c.blockingStartMs)}–${d.fmtTime(c.blockingEndMs)}` : `note at ${d.fmtTime(c.blockingStartMs)}`;
    const pitch = (e?: SoundEvent) => (e?.pitchHz ? `${e.pitchHz.toFixed(1)} Hz` : 'unpitched');
    title.textContent = `Collision ${selected + 1}/${collisions.length} at ${d.fmtTime(c.timeMs)} · lane ${c.lane + 1} · ${pitch(blocked)} (${blocked?.endReason ?? '?'}) blocked by ${held} · ${pitch(blocker)}${blocker?.endReason ? ` (${blocker.endReason})` : ''}`;
    const v = verdicts.get(c.eventId);
    panel.querySelectorAll<HTMLButtonElement>('[data-verdict]').forEach((b) => b.classList.toggle('on', b.dataset.verdict === v));
    spectro.selectedEventId = c.eventId;
    repaint();
  };
  const select = (i: number, seek = true) => {
    if (!collisions.length) { selected = -1; showSelected(); return; }
    selected = ((i % collisions.length) + collisions.length) % collisions.length;
    panel.hidden = false;
    showSelected();
    if (seek) d.seek(Math.max(0, Math.round(collisions[selected].blockingStartMs - 150)));
  };

  $('vibe-audition-open').addEventListener('click', () => { panel.hidden = !panel.hidden; if (!panel.hidden && selected < 0) select(0); });
  $('aud-prev').addEventListener('click', () => select(selected - 1));
  $('aud-next').addEventListener('click', () => select(selected + 1));
  $('aud-blocked').addEventListener('click', () => void play('blocked'));
  $('aud-blocker').addEventListener('click', () => void play('blocker'));
  $('aud-ab').addEventListener('click', () => void play('ab'));
  $('aud-context').addEventListener('click', () => void play('context'));
  $('aud-stop').addEventListener('click', () => { stopClip(); delete panel.dataset.playing; say('Stopped.'); });
  panel.querySelectorAll<HTMLButtonElement>('[data-verdict]').forEach((b) => b.addEventListener('click', () => {
    const cur = current(); if (!cur) return;
    const v = b.dataset.verdict as CollisionVerdict;
    if (verdicts.get(cur.c.eventId) === v) verdicts.delete(cur.c.eventId); else verdicts.set(cur.c.eventId, v);
    showSelected();
    say(`${verdicts.size} of ${collisions.length} collisions have a verdict.`);
  }));
  $('aud-export').addEventListener('click', () => {
    if (!trace) return;
    const out = {
      kind: 'maniamap-collision-audit',
      version: 1,
      note: 'Listening verdicts for Strict Vibe v2 collisions. Diagnostic only: never used to generate or train.',
      audio: { file: d.audio.fileName, sha256: d.audio.sha256 },
      keys: trace.settings.keys,
      collisions: collisions.map((c) => ({
        eventId: c.eventId, blockedByEventId: c.blockedByEventId, timeMs: c.timeMs, lane: c.lane,
        blockedPitchHz: evById.get(c.eventId)?.pitchHz ?? null, blockedEndReason: evById.get(c.eventId)?.endReason,
        verdict: verdicts.get(c.eventId) ?? null,
      })),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
    a.download = `${(d.audio.fileName || 'vibe').replace(/\.[^.]+$/, '')}-${trace.settings.keys}k-collision-audit.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  return {
    /** New preview: scope and (when Strict v2) its trace. Verdicts stay for the same events. */
    setPreview(scope: { lo: number; hi: number }, tr: VibeTrace | null, keys: number) {
      stopClip();
      trace = tr;
      evById = new Map((tr?.events ?? []).map((e) => [e.id, e]));
      collisions = [...(tr?.collisions ?? [])].sort((a, b) => a.timeMs - b.timeMs);
      selected = -1;
      panel.hidden = true;
      $('vibe-audition-open').hidden = !collisions.length;
      say('');
      spectro.setData(scope, tr, keys);
      showSelected();
      requestAnimationFrame(repaint);
    },
    /** A collision marker or sound row was picked on the timeline. */
    selectEvent(ev: SoundEvent) {
      const i = collisions.findIndex((c) => c.eventId === ev.id);
      if (i >= 0) select(i, false);
      else { spectro.selectedEventId = ev.id; repaint(); }
    },
    clear() { stopClip(); trace = null; collisions = []; selected = -1; panel.hidden = true; },
    repaint,
  };
}
