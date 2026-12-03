/**
 * The editor's three workspaces, after osu!stable's top tabs:
 *
 * - Compose: charting and the song's structure. The lanes (with the waveform inside them), the song
 *   bar with named sections, the parts playing in each, Sound Priority marks, and a right-hand panel:
 *   Stems (mute, solo, volume, which waveform the lanes show), Patterns (the unit of regeneration and
 *   what has emerged in the chart, with candidates to compare), Feel (the physical load of the part
 *   on screen or the range), Generate (sound-driven regeneration of a scope, with the weights and the
 *   Sound Priority marks).
 * - Timing & SV: red lines, meter, snap, and scroll velocity.
 * - Design & Replay: song setup, background, playtest and replays with hit-error heatmaps.
 *
 * The sidebar's tabs are shared out between the workspaces; nothing that existed is removed.
 */
import type { Editor } from './editor';
import type { AudioPlayer } from './audio';
import type { Analysis } from '../automap/analysis';
import type { Attack } from '../automap/attacks';
import type { SoundDrivenOptions, PriorityMark, PriorityFocus } from '../automap/sounddriven';
import { SYNC_LEAD_MS } from '../automap/sounddriven';
import { songSections, suggestPriority, type SongSection } from '../automap/songmap';
import { feelOf } from '../analysis/feel';
import { PATTERN_INFO } from '../analysis/patterns';
import { parseOsu, getKeys, writeOsu, cloneBeatmap, osuFileName, type Note, type Beatmap } from '../core/beatmap';
import { redLines } from '../core/timing';
import { mergeRange } from '../tools/timingedit';
import type { SongTrack } from './sourcespanel';
import { tensionAt, windowAt, type MusicMap, type PartInput } from '../automap/musicmap';
import { musicRole } from '../automap/musicchart';
import { hasLaneModel } from '../automap/learnedlanes';
import type { ComposeOptions } from './composeworker';
import { drawPreviewTimeline } from './previewtimeline';
import { setupWorkbench } from './workbench';
import { forkPlayableDraft, playabilityIssues, type DraftResult } from '../analysis/playabledraft';
import { buildPairwisePreference, evaluateTourneyAlignment, fitTourneyPreferenceWeights, type PairwisePreferenceItem } from '../analysis/tourneyalign';
import type { VibeResult, VibeSound } from '../automap/vibemapping';
import type { CentreRule, VibeInput, VibeTrace } from '../vibe';
import { setButtonIcon } from './icons';
import type { MusicCues } from '../ai/cues';
import { genParamsHtml, type GenEngine, type GenParams } from './genparams';
import { SIGNAL, COOL, rgba } from './palette';

export interface ComposeDeps {
  editor: Editor;
  audio: AudioPlayer;
  getAnalysis(): Analysis | null;
  status(msg: string): void;
  fmtTime(ms: number): string;
  setRange(lo: number, hi: number): void;
  sources: { tracks(): SongTrack[]; voiceRegions(): { t0: number; t1: number }[]; parts(): { source: string; t0: number; t1: number }[]; onTracks(fn: () => void): void };
  /** the sidebar tab to show */
  showTab(tab: string): void;
}

export type EditorMode = 'compose' | 'timing' | 'design';
/** which sidebar tabs belong to which workspace */
export const MODE_TABS: Record<EditorMode, string[]> = {
  compose: ['tools', 'auto', 'patterns', 'phrases', 'analysis', 'sources', 'check', 'help'],
  timing: ['timing', 'sv', 'help'],
  design: ['song', 'design', 'help'],
};
export type PatternSize = 'micro' | 'phrase' | 'bar' | 'section';
export const COMPOSE_FILE = 'maniamap-compose.json';

const FOCUS_COLOR: Record<PriorityFocus, string> = { any: 'rgba(255,214,120,0.9)', drums: 'rgba(255,140,90,0.9)', voice: 'rgba(241,154,178,0.95)', melody: 'rgba(143,214,164,0.95)' };
const SECTION_COLORS = ['#9ab4ff', '#f19ab2', '#8fd6a4', '#f4c46a', '#c7a6ff', '#7fd3e0', '#ff9a7a', '#d9b38c'];

export interface ComposeState { sections: SongSection[] | null; marks: PriorityMark[] }

export function initCompose(d: ComposeDeps) {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const ed = d.editor;
  let mode: EditorMode = 'compose';
  let state: ComposeState = { sections: null, marks: [] };
  let attacks: Attack[] = [];
  let attacksFor = '';
  let music: MusicMap | null = null;
  let musicPending: Promise<MusicMap> | null = null;
  const excludedStems = new Set<SongTrack>();
  let size: PatternSize = 'bar';

  // ------------------------------------------------------------------ persistence (per chart, and in the .osz)
  const chartId = () => { const m = ed.map; return `maniamap.compose.v1:${m.metadata.get('Title') ?? ''}|${m.metadata.get('Version') ?? ''}|${m.general.get('AudioFilename') ?? ''}`; };
  let loadedFor = '';
  const save = () => { try { localStorage.setItem(chartId(), JSON.stringify(state)); } catch { /* full or unavailable */ } };
  const loadIfNew = () => {
    const id = chartId();
    if (id === loadedFor) return;
    if (loadedFor) clearPreview();
    loadedFor = id;
    state = { sections: null, marks: [] };
    try { const raw = localStorage.getItem(id); if (raw) state = sanitize(JSON.parse(raw)); } catch { /* none */ }
    marksChanged();
  };
  const sanitize = (j: unknown): ComposeState => {
    const v = j as Partial<ComposeState>;
    const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
    const sections = Array.isArray(v?.sections) ? v!.sections.filter((s) => s && num(s.t0) && num(s.t1) && s.t1 > s.t0 && typeof s.name === 'string').map((s) => ({ t0: s.t0, t1: s.t1, name: s.name, letter: String(s.letter ?? ''), energy: num(s.energy) ? s.energy : 0 })) : null;
    const marks = Array.isArray(v?.marks) ? v!.marks.filter((m) => m && num(m.t0) && num(m.t1) && m.t1 > m.t0).map((m) => ({ t0: m.t0, t1: m.t1, focus: (['any', 'drums', 'voice', 'melody'] as const).includes(m.focus as PriorityFocus) ? m.focus : 'any', strength: num(m.strength) ? m.strength : 1 })) : [];
    return { sections: sections?.length ? sections : null, marks };
  };

  // ------------------------------------------------------------------ workspaces
  const workbenchToggle = $('workbench-toggle');
  workbenchToggle.addEventListener('click', () => {
    const open = document.body.dataset.workbench !== 'open';
    document.body.dataset.workbench = open ? 'open' : '';
    workbenchToggle.setAttribute('aria-expanded', String(open));
  });
  const setMode = (m: EditorMode) => {
    mode = m;
    document.querySelectorAll<HTMLElement>('#modebar [data-editor-mode]').forEach((b) => b.classList.toggle('on', b.dataset.editorMode === m));
    document.querySelectorAll<HTMLElement>('#tabs [data-tab]').forEach((b) => { b.hidden = !MODE_TABS[m].includes(b.dataset.tab!); });
    const active = document.querySelector<HTMLElement>('#tabs [data-tab].active');
    if (!active || active.hidden) d.showTab(MODE_TABS[m][0]);
    $('rightpanel').hidden = workbenchToggle.hidden = m !== 'compose';
    $('mode-hint').textContent = m === 'compose' ? 'Charting, the song\'s structure and sound' : m === 'timing' ? 'Red lines, meter, snap and scroll speed' : 'Song setup, background, playtest and replays';
    document.body.dataset.workspace = m;
    try { localStorage.setItem('maniamap.editorMode', m); } catch { /* none */ }
  };
  document.querySelectorAll<HTMLElement>('#modebar [data-editor-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.editorMode as EditorMode)));
  document.querySelectorAll<HTMLElement>('#rightpanel .subtabs [data-rp]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll<HTMLElement>('#rightpanel .subtabs [data-rp]').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll<HTMLElement>('#rightpanel [data-rpanel]').forEach((p) => { p.hidden = p.dataset.rpanel !== b.dataset.rp; });
    if (b.dataset.rp === 'feel') renderFeel();
    if (b.dataset.rp === 'patterns') renderEmerged();
  }));

  // ------------------------------------------------------------------ worker
  const worker = new Worker(new URL('./composeworker.ts', import.meta.url), { type: 'module' });
  let seq = 0;
  const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; error?: string }>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.ok) p.ok(e.data); else p.fail(new Error(e.data.error));
  };
  const call = <T>(msg: Record<string, unknown>): Promise<T> => new Promise((ok, fail) => { const id = ++seq; pending.set(id, { ok: ok as (v: unknown) => void, fail }); worker.postMessage({ ...msg, id }); });

  const songKey = () => `${d.audio.fileName}|${d.audio.samples?.length ?? 0}`;
  const findSounds = async (): Promise<boolean> => {
    if (!d.audio.samples) { d.status('Open the song\'s audio first.'); return false; }
    const sens = Number($<HTMLInputElement>('gen-sens').value);
    const key = `${songKey()}|${sens}`;
    if (key === attacksFor && attacks.length) return true;
    d.status('Finding the song\'s sounds (attacks to the millisecond)…');
    const r = await call<{ attacks: Attack[] }>({ type: 'attacks', mono: d.audio.samples, rate: 22050, left: d.audio.stereo?.[0], right: d.audio.stereo?.[1], sensitivity: sens });
    attacks = r.attacks;
    attacksFor = key;
    ed.attackTicks = attacks.map((a) => a.time + SYNC_LEAD_MS);
    d.status(`Found ${attacks.length} sounds.${$<HTMLInputElement>('cw-atk').checked ? ' Their attacks are marked at the lanes\' left edge.' : ''}`);
    if (!$<HTMLInputElement>('cw-atk').checked) ed.attackTicks = [];
    return true;
  };

  const instruments = $<HTMLInputElement>('gen-instruments');
  const learnedLanes = $<HTMLInputElement>('gen-learned-lanes');
  const vibeBox = $<HTMLInputElement>('gen-vibe');
  const showLaneOption = () => { $('gen-learned-wrap').hidden = !instruments.checked || vibeBox.checked || !hasLaneModel(getKeys(ed.map)); };

  // Vibe Mapping: every sound, its own millisecond and length, the lane of its stereo position
  let vibeSent = '';
  let vibe2Sent = '';
  type VibeReply = { osu: string; stars: number; report: VibeResult['report']; sounds: VibeSound[] };
  type Vibe2Reply = { osu: string; stars: number; trace: VibeTrace };
  const vibeEngineChoice = () => ($<HTMLSelectElement>('gen-vibe-engine')?.value === 'v1' ? 'v1' : 'v2') as 'v1' | 'v2';
  const vibeCentreRule = () => ($<HTMLSelectElement>('gen-vibe-centre')?.value === 'odd-middle-even-right' ? 'odd-middle-even-right' : 'odd-middle-even-left') as CentreRule;

  const vibeSources = () => {
    if ($<HTMLSelectElement>('gen-vibe-from').value === 'stems') {
      const stems = d.sources.tracks().filter((t) => t.analysis && !excludedStems.has(t));
      if (stems.length) return {
        key: stems.map((t) => `${t.name}:${t.analysis!.pcm.length}:${t.analysis!.left ? 2 : 1}`).join(','),
        audio: stems.map((t) => ({ name: t.name, pcm: t.analysis!.pcm, rate: t.analysis!.rate, left: t.analysis!.left, right: t.analysis!.right })),
        v2Inputs: stems.map((t): VibeInput => ({
          name: t.name,
          rate: t.analysis!.rate,
          left: t.analysis!.left ?? t.analysis!.pcm,
          right: t.analysis!.right ?? null,
          info: { kind: t.analysis!.source === 'stem' ? 'recorded-stem' : 'separated-stem', decode: `WebAudio stem ${t.analysis!.rate} Hz`, decodeDelayMs: 0, offsetMs: 0 },
        })),
      };
      d.status('No stems are included in the mixer: using the mix.');
    }
    const L = d.audio.stereo?.[0] ?? d.audio.samples!;
    const R = d.audio.stereo?.[1] ?? null;
    return {
      key: 'mix',
      audio: [{ name: 'mix', pcm: d.audio.samples!, rate: 22050, left: d.audio.stereo?.[0], right: d.audio.stereo?.[1] }],
      v2Inputs: [{
        name: d.audio.fileName || 'mix',
        rate: 22050,
        left: L,
        right: R,
        info: {
          sha256: d.audio.sha256 || undefined,
          originalSampleRate: d.audio.originalSampleRate,
          decode: d.audio.decodeInfo,
          decodeDelayMs: d.audio.decodeDelayMs,
          offsetMs: 0,
          kind: 'mix',
        },
      }] as VibeInput[],
    };
  };

  const runVibeV1 = async (sc: { lo: number; hi: number }): Promise<VibeReply> => {
    const src = vibeSources(), sens = Number($<HTMLInputElement>('gen-sens').value);
    const key = `${songKey()}|${sens}|${src.key}`;
    const msg = {
      type: 'vibe', key, sensitivity: sens,
      opts: { keys: getKeys(ed.map), holdFromMs: Number($<HTMLInputElement>('gen-vibe-hold').value) || 100, range: sc, timing: redLines(ed.map).map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })) },
    };
    if (vibeSent !== key) d.status('Finding every sound (Previous Vibe v1)…');
    let r: VibeReply;
    try { r = await call<VibeReply>(vibeSent === key ? msg : { ...msg, audio: src.audio }); }
    catch (e) { if ((e as Error).message !== 'need-audio') throw e; r = await call<VibeReply>({ ...msg, audio: src.audio }); }
    vibeSent = key;
    return r;
  };

  const runVibeV2 = async (sc: { lo: number; hi: number }): Promise<Vibe2Reply> => {
    const src = vibeSources();
    const key = `${songKey()}|v2|${src.key}`;
    const msg = {
      type: 'vibe2', key, endDropDb: 10,
      opts: {
        keys: getKeys(ed.map),
        holdFromMs: Number($<HTMLInputElement>('gen-vibe-hold').value) || 100,
        centreRule: vibeCentreRule(),
        range: sc,
        timing: redLines(ed.map).map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })),
      },
    };
    if (vibe2Sent !== key) d.status('Analysing every sound independently (Strict Vibe Mapping v2)…');
    let r: Vibe2Reply;
    try { r = await call<Vibe2Reply>(vibe2Sent === key ? msg : { ...msg, inputs: src.v2Inputs }); }
    catch (e) { if ((e as Error).message !== 'need-audio') throw e; r = await call<Vibe2Reply>({ ...msg, inputs: src.v2Inputs }); }
    vibe2Sent = key;
    return r;
  };
  const findMusic = async (): Promise<boolean> => {
    const pcm = d.audio.samples;
    if (!pcm) { d.status('Open the song\'s audio first.'); return false; }
    if (music) return true;
    const tracks = d.sources.tracks().filter((track) => track.analysis);
    const parts = tracks.flatMap((t) => excludedStems.has(t) ? [] : [t.analysis!]);
    if (tracks.length && !parts.length) { $('gen-music').textContent = 'Include a stem in the mixer to analyse it.'; return false; }
    // A loaded stem takes precedence where the separator supplied the same instrument.
    const inputs = parts.filter((p) => p.source === 'stem' || !parts.some((q) => q.source === 'stem' && q.instrument === p.instrument));
    const fallback: PartInput = { instrument: 'other', pcm, rate: 22050, left: d.audio.stereo?.[0], right: d.audio.stereo?.[1], source: 'mix-guess' };
    if (!musicPending) {
      $('gen-music').textContent = inputs.length ? 'Analysing instrument stems…' : 'Estimating instruments from the mix…';
      musicPending = call<{ music: MusicMap }>({ type: 'music', parts: inputs.length ? inputs : [fallback] }).then((r) => r.music);
    }
    const pending = musicPending;
    try {
      const result = await pending;
      if (musicPending !== pending) return music === result;
      music = result;
      if (!state.sections && d.getAnalysis()) analyzeSongSections();
      drawBar();
      return true;
    } catch (e) {
      if (musicPending === pending) $('gen-music').textContent = `Instrument analysis failed. ${(e as Error).message}`;
      throw e;
    } finally { if (musicPending === pending) musicPending = null; }
  };

  // ------------------------------------------------------------------ sections and the song bar
  const beatAt = (t: number) => { const reds = redLines(ed.map); let r = reds[0]; for (const x of reds) { if (x.time <= t) r = x; else break; } return r ? { time: r.time, beat: r.beatLength, meter: r.meter || 4 } : { time: 0, beat: 500, meter: 4 }; };
  const analyzeSongSections = () => {
    const a = d.getAnalysis();
    if (!a) { d.status('Open the song\'s audio first.'); return; }
    const reds = redLines(ed.map);
    const bpm = reds.length ? 60000 / reds[0].beatLength : 120, off = reds[0]?.time ?? 0;
    state.sections = songSections(a, bpm, off, d.audio.durationMs || a.durationMs);
    save();
    drawBar();
    d.status(`${state.sections.length} sections: ${state.sections.map((s) => `${s.name} ${s.letter}`).join(', ')}. Drag a boundary to move it; right-click a section to split, join, rename or mark it.`);
  };
  const sectionAt = (t: number) => state.sections?.find((s) => t >= s.t0 && t < s.t1) ?? null;

  const bar = $<HTMLCanvasElement>('songbar');
  const barX = (t: number) => (t / Math.max(1, d.audio.durationMs || 1)) * bar.clientWidth;
  const barT = (x: number) => (x / Math.max(1, bar.clientWidth)) * (d.audio.durationMs || 1);
  let scope: { lo: number; hi: number } | null = null;
  const drawBar = () => {
    const dpr = window.devicePixelRatio || 1, W = bar.clientWidth, H = bar.clientHeight;
    if (bar.width !== Math.round(W * dpr)) { bar.width = Math.round(W * dpr); bar.height = Math.round(H * dpr); }
    const c = bar.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    c.fillStyle = 'rgba(20,24,34,1)';
    c.fillRect(0, 0, W, H);
    const dur = d.audio.durationMs;
    if (!dur) { c.fillStyle = '#8a94a8'; c.font = '11px system-ui'; c.fillText('Open a song to see its sections', 8, 20); return; }
    const parts = [...d.sources.parts(), ...(music?.windows.flatMap((w) => w.active.map((source) => ({ source, t0: w.t0, t1: w.t1 }))) ?? [])];
    if (music) {
      c.beginPath();
      music.tension.values.forEach((v, i) => c.lineTo(barX(i * music!.tension.stepMs), H - 7 - v * 10));
      c.strokeStyle = '#8fd6a4'; c.stroke();
    }
    for (const [i, s] of (state.sections ?? []).entries()) {
      const x0 = barX(s.t0), x1 = barX(s.t1);
      c.fillStyle = SECTION_COLORS[(s.letter.charCodeAt(0) - 65 + SECTION_COLORS.length) % SECTION_COLORS.length];
      c.globalAlpha = 0.25 + 0.5 * s.energy;
      c.fillRect(x0, 0, x1 - x0, 20);
      c.globalAlpha = 1;
      c.fillStyle = '#0a0c11';
      c.fillRect(x1 - 1, 0, 1, H);
      c.fillStyle = '#e8ecf4';
      c.font = '600 11px system-ui';
      if (x1 - x0 > 30) c.fillText(`${s.name} ${s.letter}`, x0 + 4, 14, x1 - x0 - 8);
      // the parts playing through most of the section
      const here = [...new Set(parts.filter((p) => Math.min(p.t1, s.t1) - Math.max(p.t0, s.t0) > 0.4 * (s.t1 - s.t0)).map((p) => p.source === 'vocal' ? 'vocals' : p.source))];
      if (here.length && x1 - x0 > 40) { c.fillStyle = '#b9c2d6'; c.font = '10px system-ui'; c.fillText(here.slice(0, 4).join(' · '), x0 + 4, 31, x1 - x0 - 8); }
      void i;
    }
    for (const m of state.marks) { c.fillStyle = FOCUS_COLOR[m.focus ?? 'any']; c.fillRect(barX(m.t0), H - 6, Math.max(2, barX(m.t1) - barX(m.t0)), 5); }
    if (scope) { c.strokeStyle = 'rgba(255,214,120,0.95)'; c.lineWidth = 1.5; c.strokeRect(barX(scope.lo) + 0.5, 1, Math.max(2, barX(scope.hi) - barX(scope.lo)), H - 2); c.lineWidth = 1; }
    if (ed.rangeA !== null || ed.rangeB !== null) { c.fillStyle = rgba(COOL, 0.25); const a = ed.rangeA ?? 0, b = ed.rangeB ?? dur; c.fillRect(barX(Math.min(a, b)), 20, Math.abs(barX(b) - barX(a)), H - 26); }
    c.fillStyle = SIGNAL;
    c.fillRect(barX(d.audio.now()) - 1, 0, 2, H);
  };
  let drag: { i: number; x: number; moved: boolean } | null = null;
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const x = e.offsetX;
    const i = (state.sections ?? []).findIndex((s, k) => k > 0 && Math.abs(barX(s.t0) - x) <= 3);
    if (i > 0) { drag = { i, x: e.clientX, moved: false }; return; }
    ed.seek(Math.max(0, barT(x)));
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag || !state.sections) return;
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 3) return;
    drag.moved = true;
    const r = bar.getBoundingClientRect();
    const t = Math.round(barT(e.clientX - r.left));
    const prev = state.sections[drag.i - 1], cur = state.sections[drag.i];
    if (t > prev.t0 + 500 && t < cur.t1 - 500) { prev.t1 = t; cur.t0 = t; drawBar(); }
  });
  window.addEventListener('mouseup', (e) => {
    if (!drag) return;
    // a click on a boundary that did not move is a seek
    if (!drag.moved) { const r = bar.getBoundingClientRect(); ed.seek(Math.max(0, barT(e.clientX - r.left))); }
    else save();
    drag = null;
  });
  bar.addEventListener('mousemove', (e) => { bar.style.cursor = (state.sections ?? []).some((s, k) => k > 0 && Math.abs(barX(s.t0) - e.offsetX) <= 4) ? 'col-resize' : 'pointer'; });
  const menu = $('songbar-menu');
  bar.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const t = barT(e.offsetX), s = sectionAt(t);
    if (!s || !state.sections) return;
    const i = state.sections.indexOf(s);
    menu.innerHTML = '';
    const item = (label: string, fn: () => void) => { const b = document.createElement('button'); b.textContent = label; b.addEventListener('click', () => { menu.hidden = true; fn(); save(); drawBar(); }); menu.append(b); };
    item(`Split at ${d.fmtTime(t)}`, () => { state.sections!.splice(i + 1, 0, { ...s, t0: Math.round(t) }); s.t1 = Math.round(t); });
    if (i < state.sections.length - 1) item('Join with the next', () => { s.t1 = state.sections![i + 1].t1; state.sections!.splice(i + 1, 1); });
    item('Rename…', () => { const n = prompt('Section name', s.name); if (n) s.name = n.trim().slice(0, 24) || s.name; });
    item('Mark as Sound Priority', () => addMark(s.t0, s.t1));
    item('Use as the auto-map range', () => d.setRange(s.t0, s.t1));
    menu.style.left = `${e.clientX}px`; menu.style.top = `${e.clientY}px`;
    menu.hidden = false;
  });
  window.addEventListener('click', (e) => { if (!menu.contains(e.target as Node)) menu.hidden = true; });
  $('songbar-redo').addEventListener('click', analyzeSongSections);

  // ------------------------------------------------------------------ Sound Priority
  const marksChanged = () => {
    ed.priorityBands = state.marks.map((m) => ({ t0: m.t0, t1: m.t1, color: FOCUS_COLOR[m.focus ?? 'any'] }));
    renderMarks();
    drawBar();
  };
  const addMark = (t0: number, t1: number, focus = $<HTMLSelectElement>('pri-focus').value as PriorityFocus) => {
    state.marks.push({ t0: Math.round(Math.min(t0, t1)), t1: Math.round(Math.max(t0, t1)), focus, strength: 1 });
    state.marks.sort((a, b) => a.t0 - b.t0);
    save(); marksChanged();
    d.status(`Sound Priority: ${d.fmtTime(t0)}–${d.fmtTime(t1)}, ${focus === 'any' ? 'any sound' : focus}.`);
  };
  const renderMarks = () => {
    const list = $('pri-list');
    list.innerHTML = '';
    state.marks.forEach((m, i) => {
      const row = document.createElement('div');
      row.className = 'item pri';
      const sw = document.createElement('i'); sw.style.background = FOCUS_COLOR[m.focus ?? 'any'];
      const t = document.createElement('span'); t.className = 'grow'; t.textContent = `${d.fmtTime(m.t0)}–${d.fmtTime(m.t1)}`;
      const sel = document.createElement('select');
      for (const f of ['any', 'drums', 'voice', 'melody']) { const o = document.createElement('option'); o.value = f; o.textContent = f; sel.append(o); }
      sel.value = m.focus ?? 'any';
      sel.addEventListener('change', () => { m.focus = sel.value as PriorityFocus; save(); marksChanged(); });
      sel.addEventListener('click', (e) => e.stopPropagation());
      const del = document.createElement('button'); del.title = 'remove this mark'; setButtonIcon(del, 'x', { aria: 'Remove this mark' });
      del.addEventListener('click', (e) => { e.stopPropagation(); state.marks.splice(i, 1); save(); marksChanged(); });
      row.append(sw, t, sel, del);
      row.addEventListener('click', () => ed.seek(m.t0));
      list.append(row);
    });
    $('pri-empty').hidden = state.marks.length > 0;
  };
  $('pri-add').addEventListener('click', () => { const s = scopeFor($<HTMLSelectElement>('gen-scope').value); if (s) addMark(s.lo, s.hi); });
  $('pri-suggest').addEventListener('click', async () => {
    if (!state.sections) analyzeSongSections();
    if (!state.sections || !(await findSounds())) return;
    const sug = suggestPriority(state.sections, attacks, beatAt(0).beat, d.sources.voiceRegions());
    let added = 0;
    for (const m of sug) if (!state.marks.some((x) => x.t0 < m.t1 && x.t1 > m.t0)) { state.marks.push({ t0: m.t0, t1: m.t1, focus: m.focus, strength: m.strength }); added++; }
    state.marks.sort((a, b) => a.t0 - b.t0);
    save(); marksChanged();
    d.status(added ? `Suggested ${added} mark${added === 1 ? '' : 's'}: ${sug.slice(0, 4).map((m) => m.why).join('; ')}${sug.length > 4 ? '…' : ''}` : 'No new marks to suggest.');
  });

  // ------------------------------------------------------------------ scopes (Pattern Size around the cursor)
  const scopeFor = (kind: string): { lo: number; hi: number } | null => {
    const sc = scopeRaw(kind);
    return sc ? { lo: Math.max(0, sc.lo), hi: Math.max(sc.lo + 1, sc.hi) } : null;
  };
  const scopeRaw = (kind: string): { lo: number; hi: number } | null => {
    const now = d.audio.now(), dur = d.audio.durationMs || ed.lastNoteTime();
    if (kind === 'range') { if (ed.rangeA === null && ed.rangeB === null) { d.status('Set an auto-map range first (A / B on the Auto-map tab, or a section\'s menu).'); return null; } return { lo: Math.min(ed.rangeA ?? 0, ed.rangeB ?? dur), hi: Math.max(ed.rangeA ?? 0, ed.rangeB ?? dur) }; }
    if (kind === 'song') return { lo: 0, hi: dur };
    if (kind === 'priority') { if (!state.marks.length) { d.status('No Sound Priority marks yet.'); return null; } return { lo: Math.min(...state.marks.map((m) => m.t0)), hi: Math.max(...state.marks.map((m) => m.t1)) }; }
    const b = beatAt(now);
    const k = Math.floor((now - b.time) / b.beat);
    if (size === 'micro') return { lo: now - b.beat / 2, hi: now + b.beat / 2 };
    if (size === 'phrase') { const lo = b.time + k * b.beat; return { lo, hi: lo + 2 * b.beat }; }
    if (size === 'section') { const s = sectionAt(now); if (s) return { lo: s.t0, hi: s.t1 }; d.status('No sections yet: using the bar. Find sections with the sections button on the song bar.'); }
    const barLen = b.beat * b.meter, j = Math.floor((now - b.time) / barLen), lo = b.time + j * barLen;
    return { lo, hi: lo + barLen };
  };
  document.querySelectorAll<HTMLElement>('#ps-size [data-size]').forEach((x) => x.addEventListener('click', () => {
    size = x.dataset.size as PatternSize;
    document.querySelectorAll<HTMLElement>('#ps-size [data-size]').forEach((y) => y.classList.toggle('on', y === x));
    renderEmerged();
  }));

  // ------------------------------------------------------------------ generation
  const options = (sc: { lo: number; hi: number }): ComposeOptions => ({
    keys: getKeys(ed.map),
    stars: Number($<HTMLInputElement>('gen-stars').value) || 4,
    holds: Number($<HTMLInputElement>('gen-holds').value),
    learnedLanes: learnedLanes.checked,
    timing: redLines(ed.map).map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })),
    weights: { attack: Number($<HTMLInputElement>('gen-wa').value), timbre: Number($<HTMLInputElement>('gen-wt').value), voice: Number($<HTMLInputElement>('gen-wv').value) },
    voiceRegions: d.sources.voiceRegions(),
    priority: state.marks,
    range: sc,
  });
  type GenResult = {
    instruments: boolean; name: string; osu: string; stars: number; notes?: Note[];
    report: { chosen: number; directionKept: number; directionSteps: number; moved: number; dropped: number };
    /** Previous Vibe Mapping v1 */
    vibe?: { report: VibeResult['report']; sounds: VibeSound[] };
    /** New Independent Strict Vibe Mapping v2 */
    vibe2?: { trace: VibeTrace };
    /** True for strict Vibe Mapping modes (never mutated by normal-mode auto-fixes/sync lead) */
    strict?: boolean;
    /** Playable draft forked from a Strict v2 preview (NOT strict; Strict v2 stays as generated) */
    draft?: DraftResult & { from: VibeTrace };
  };
  type Generated = GenResult & { notes: Note[]; keys: number; targetStars: number; music: MusicMap | null; lead: number };

  const buildVibeV2Generated = (r: Vibe2Reply, keys: number, sc: { lo: number; hi: number }): Generated => {
    const s = r.trace.summary;
    return {
      name: 'Strict Vibe v2', instruments: true, strict: true, osu: r.osu, stars: r.stars, keys, targetStars: r.stars, music, lead: 0,
      report: { chosen: s.written, directionKept: 0, directionSteps: 0, moved: 0, dropped: s.blocked },
      vibe2: { trace: r.trace },
      notes: parseOsu(r.osu).notes.filter((n) => n.time >= Math.round(sc.lo) && n.time <= Math.ceil(sc.hi) + 1),
    };
  };

  const buildVibeV1Generated = (r: VibeReply, keys: number, sc: { lo: number; hi: number }): Generated => ({
    name: 'Previous Vibe v1', instruments: true, strict: true, osu: r.osu, stars: r.stars, keys, targetStars: r.stars, music, lead: 0,
    report: { chosen: r.report.notes, directionKept: 0, directionSteps: 0, moved: 0, dropped: r.report.collisions },
    vibe: { report: r.report, sounds: r.sounds },
    notes: parseOsu(r.osu).notes.filter((n) => n.time >= Math.round(sc.lo) && n.time <= Math.ceil(sc.hi) + 1),
  });

  const generate = async (sc: { lo: number; hi: number }, variants?: { name: string; patch: Partial<SoundDrivenOptions> }[]): Promise<Generated[] | null> => {
    const audio = d.audio.samples;
    if (vibeBox.checked) {
      if (!audio) { d.status('Open the song\'s audio first.'); return null; }
      const keys = getKeys(ed.map);
      if (vibeEngineChoice() === 'v1') {
        const r = await runVibeV1(sc);
        await findMusic().catch(() => false);
        if (d.audio.samples !== audio || !vibeBox.checked || keys !== getKeys(ed.map)) return null;
        d.status(`Previous Vibe v1: ${r.report.notes} notes from ${r.report.sounds} sounds${r.report.collisions ? `, ${r.report.collisions} collision${r.report.collisions === 1 ? '' : 's'} shown on the preview timeline` : ''}.`);
        return [buildVibeV1Generated(r, keys, sc)];
      }
      const r = await runVibeV2(sc);
      await findMusic().catch(() => false);
      if (d.audio.samples !== audio || !vibeBox.checked || keys !== getKeys(ed.map)) return null;
      const s = r.trace.summary;
      d.status(`Strict Vibe v2: ${s.written} notes from ${s.events} sounds${s.blocked ? `, ${s.blocked} collision${s.blocked === 1 ? '' : 's'} shown on the preview timeline` : ''}${r.trace.exportVerification.ok ? ' · round-trip ok' : ' · round-trip warning'}.`);
      return [buildVibeV2Generated(r, keys, sc)];
    }
    const useMusic = instruments.checked;
    if (!(await (useMusic ? findMusic() : findSounds())) || d.audio.samples !== audio) return null;
    const currentMusic = music;
    const opts = options(sc);
    const alignRerank = !variants?.length && !!($<HTMLInputElement>('gen-align-rerank')?.checked);
    const r = await call<{ results: GenResult[] }>({ type: 'generate', instruments: useMusic, alignRerank, opts, variants });
    if (d.audio.samples !== audio || instruments.checked !== useMusic || opts.keys !== getKeys(ed.map)
      || (useMusic && (currentMusic !== music || opts.learnedLanes !== learnedLanes.checked))) return null;
    return r.results.map((x) => ({ ...x, instruments: useMusic, keys: opts.keys, targetStars: opts.stars, music: useMusic ? currentMusic : null, lead: SYNC_LEAD_MS, notes: parseOsu(x.osu).notes.filter((n) => n.time >= Math.round(sc.lo + SYNC_LEAD_MS) && n.time <= sc.hi) }));
  };

  const apply = (notes: Note[], sc: { lo: number; hi: number }, label: string, exactHolds: boolean, lead = SYNC_LEAD_MS, strict = false) => {
    // Strict mode on whole-song scope replaces chart notes losslessly without mergeRange ever dropping/shortening LNs.
    const wholeSong = strict && sc.lo <= 1 && sc.hi >= (d.audio.durationMs || sc.hi) - 5;
    if (wholeSong) {
      const next: Beatmap = { ...ed.map, notes: notes.map((n) => ({ ...n })) };
      ed.commit(next, `${label}: ${notes.length} strict notes applied losslessly. Ctrl+Z undoes it.`);
      ed.ghostNotes = [];
      return;
    }
    const gen: Beatmap = { ...ed.map, notes } as Beatmap;
    const r = mergeRange(ed.map, gen, Math.round(sc.lo + (strict ? 0 : lead)), Math.round(sc.hi), 4, { exactHolds: exactHolds || strict });
    ed.commit(r.map, `${label}: ${r.added} notes from the song's sounds${r.removed ? `, ${r.removed} replaced` : ''}${r.dropped ? `, ${r.dropped} left out where notes stay` : ''}. Ctrl+Z undoes it.`);
    ed.ghostNotes = [];
  };

  const timeline = $('gen-timeline');
  let preview: { notes: Note[]; sc: { lo: number; hi: number }; instruments: boolean; lead: number; strict?: boolean; trace?: VibeTrace } | null = null;
  type CompareKey = 'v2' | 'v1' | 'ranked' | 'draft';
  let compareSlot: { v2?: Generated; v1?: Generated; ranked?: Generated; draft?: Generated; active: CompareKey } = { active: 'v2' };
  const workbench = setupWorkbench({ audio: d.audio, seek: (ms) => ed.seek(ms), fmtTime: d.fmtTime, status: d.status });
  let previewRequest = 0;

  const clearPreview = () => {
    previewRequest++;
    if (preview) $('gen-note').textContent = '';
    preview = scope = null;
    compareSlot = { active: 'v2' };
    ed.ghostNotes = [];
    timeline.hidden = true;
    timeline.style.setProperty('--preview-cursor-visible', 'hidden');
    const ds = $('vibe-diff-summary'); if (ds) ds.hidden = true;
    const dl = $('vibe-diff-list'); if (dl) { dl.hidden = true; dl.replaceChildren(); }
    workbench.clear();
    $('vibe-cmp-draft').hidden = true;
    $('draft-save').hidden = true;
    $('draft-note').textContent = '';
    $('draft-log').hidden = true;
    $('draft-log').replaceChildren();
    const pb = $('gen-pair-box'); if (pb) pb.hidden = true;
    const gp = $('gen-params'); if (gp) { gp.hidden = true; gp.replaceChildren(); $('gen-params-empty').hidden = false; }
  };

  /** the settings behind the preview and target vs result (read-only) */
  const genParamsBox = $('gen-params');
  const renderGenParams = (r: Generated, sc: { lo: number; hi: number }) => {
    const engine: GenEngine = r.draft ? 'draft' : r.vibe2 ? 'vibe-v2' : r.vibe ? 'vibe-v1' : r.instruments ? 'instruments' : 'sound';
    const strict = engine === 'vibe-v1' || engine === 'vibe-v2' || engine === 'draft';
    const sel = (id: string) => { const el = $<HTMLSelectElement>(id); return el?.selectedOptions[0]?.textContent ?? el?.value ?? ''; };
    const params: GenParams = {
      engine,
      keys: r.keys,
      scope: sc,
      stars: strict ? null : r.targetStars,
      holds: Number($<HTMLInputElement>('gen-holds').value),
      weights: { attack: Number($<HTMLInputElement>('gen-wa').value), timbre: Number($<HTMLInputElement>('gen-wt').value), voice: Number($<HTMLInputElement>('gen-wv').value) },
      sensitivity: Number($<HTMLInputElement>('gen-sens').value),
      priorityMarks: state.marks.length,
      voiceRegions: d.sources.voiceRegions().length,
      learnedLanes: engine === 'instruments' && hasLaneModel(r.keys) ? learnedLanes.checked : null,
      alignRerank: !strict && !!$<HTMLInputElement>('gen-align-rerank')?.checked,
      vibe: strict ? { holdMs: Number($<HTMLInputElement>('gen-vibe-hold').value) || 100, centre: sel('gen-vibe-centre'), from: sel('gen-vibe-from') } : null,
    };
    genParamsBox.innerHTML = genParamsHtml(params, { name: r.name, stars: r.stars, notes: r.notes, report: r.report });
    genParamsBox.hidden = false;
    $('gen-params-empty').hidden = true;
  };

  const describeVibe2 = (tr: VibeTrace) => {
    const s = tr.summary, K = s.perLane.length;
    const centre = K % 2 ? `lane ${(K + 1) / 2}` : tr.settings.centreRule === 'odd-middle-even-right' ? `lane ${K / 2 + 1}, right of centre` : `lane ${K / 2}, left of centre`;
    const pctC = s.events ? Math.round((s.centred / s.events) * 100) : 0;
    return `${s.written} notes from ${s.events} sounds (★ ${tr.stars.toFixed(2)}, readout only), ${s.holds} holds; `
      + `${s.centred} centred (${pctC}%, ${s.trueCentred} true-center, ${s.lowConfidencePan} low-conf) → ${centre}${s.mono ? ' [MONO]' : ''}; `
      + `${s.blocked ? `${s.blocked} collision${s.blocked === 1 ? '' : 's'} logged` : 'no collisions'}`;
  };
  const describeDraft = (x: NonNullable<GenResult['draft']>) => {
    const s = x.stats;
    return `Playable draft (NOT strict; forked from Strict v2, which stays as generated): ${s.draftNotes} notes from ${s.strictNotes} Strict notes; `
      + `${s['jack-moved']} jacks moved, ${s['jack-dropped']} left out, ${s['release-shortened']} holds shortened, ${s['hold-to-tap']} holds to taps`
      + `${s['blocked-rehomed'] + s['blocked-skipped'] ? `, ${s['blocked-rehomed']} collided sounds placed (${s['blocked-skipped']} without a free lane)` : ''}`;
  };
  const describe = (x: GenResult) => x.draft ? describeDraft(x.draft) : x.vibe2 ? describeVibe2(x.vibe2.trace) : x.vibe ? describeVibe(x.vibe.report, x.notes?.length ?? 0, x.stars) : `${x.name && x.name !== 'chart' ? `${x.name} · ` : ''}${x.notes?.length ?? 0} notes (★ ${x.stars.toFixed(2)} for these notes alone), direction kept ${x.report.directionSteps ? Math.round((x.report.directionKept / x.report.directionSteps) * 100) : 100}%`;
  const describeVibe = (s: VibeResult['report'], notes: number, stars: number) => {
    const K = s.perLane.length;
    const centre = K % 2 ? `lane ${(K + 1) / 2}` : `lane ${K / 2}, left of the centre (no middle lane in ${K}K)`;
    return `${notes} notes from ${s.sounds} sounds (★ ${stars.toFixed(2)}, not targeted), ${s.holds} holds at their measured length; `
      + `${s.centred} centred → ${centre}${s.mono ? '. Mono audio: no stereo position, so every sound is centred' : ''}; `
      + `${s.collisions ? `${s.collisions} sound${s.collisions === 1 ? '' : 's'} not written: ${s.collisions === 1 ? 'its' : 'their'} lane was still taken (Collisions on the timeline)` : 'no collisions'}`;
  };

  /** Compute onset/end/lane diff between two generated previews on the same scope. */
  const renderCompareDiff = (a: Generated, b: Generated) => {
    const ds = $('vibe-diff-summary'), dl = $('vibe-diff-list');
    if (!ds || !dl) return;
    let matched = 0, laneDiffs = 0, lnDiffs = 0;
    const rows: { t: number; text: string }[] = [];
    const usedB = new Set<number>();
    for (const na of a.notes) {
      // nearest start within 25 ms; at equal distance the same lane wins, so unchanged chords match themselves
      let best = -1, bestCost = Infinity;
      for (let j = 0; j < b.notes.length; j++) {
        if (usedB.has(j)) continue;
        const dt = Math.abs(b.notes[j].time - na.time);
        if (dt > 25) continue;
        const cost = dt * 2 + (b.notes[j].column === na.column ? 0 : 1);
        if (cost < bestCost) { bestCost = cost; best = j; }
      }
      if (best < 0) continue;
      usedB.add(best);
      matched++;
      const nb = b.notes[best];
      if (na.column !== nb.column) {
        laneDiffs++;
        if (rows.length < 120) rows.push({ t: na.time, text: `${d.fmtTime(na.time)} · lane ${na.column + 1} → ${nb.column + 1} (Δt=${nb.time - na.time}ms)` });
      }
      if (na.endTime !== undefined && nb.endTime !== undefined && Math.abs(na.endTime - nb.endTime) >= 40) {
        lnDiffs++;
        const dLen = (nb.endTime - nb.time) - (na.endTime - na.time);
        if (rows.length < 120) rows.push({ t: na.time, text: `${d.fmtTime(na.time)} · LN len Δ ${dLen >= 0 ? '+' : ''}${dLen} ms (col ${na.column + 1})` });
      }
    }
    const holdsA = a.notes.filter((n) => n.endTime !== undefined).length;
    const holdsB = b.notes.filter((n) => n.endTime !== undefined).length;
    ds.textContent = `Diff (${a.name} vs ${b.name}): notes ${a.notes.length} vs ${b.notes.length} · holds ${holdsA} vs ${holdsB} · matched ${matched} · lane diffs ${laneDiffs} · LN end diffs (>=40ms) ${lnDiffs}`;
    ds.hidden = false;
    dl.replaceChildren(...rows.map((r) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = r.text;
      btn.addEventListener('click', () => { ed.seek(Math.max(0, r.t - 200)); });
      return btn;
    }));
    dl.hidden = rows.length === 0;
  };

  const updateCompareButtons = () => {
    for (const [id, k] of [['vibe-cmp-v2', 'v2'], ['vibe-cmp-v1', 'v1'], ['vibe-cmp-ranked', 'ranked'], ['vibe-cmp-draft', 'draft']] as const) {
      const el = $(id);
      if (el) el.classList.toggle('on', compareSlot.active === k);
    }
  };

  const showPreview = (r: Generated, sc: { lo: number; hi: number }) => {
    const trace = r.vibe2?.trace ?? r.draft?.from;
    preview = { notes: r.notes, sc, instruments: r.instruments, lead: r.lead, strict: r.strict, trace };
    scope = sc;
    ed.ghostNotes = r.notes;
    if (r.draft) { compareSlot.draft = r; compareSlot.active = 'draft'; }
    else if (r.vibe2) { compareSlot.v2 = r; compareSlot.active = 'v2'; }
    else if (r.vibe) { compareSlot.v1 = r; compareSlot.active = 'v1'; }
    else { compareSlot.ranked = r; compareSlot.active = 'ranked'; }
    updateCompareButtons();
    $('gen-note').textContent = `Preview ${d.fmtTime(sc.lo)}–${d.fmtTime(sc.hi)}: ${describe(r)}. Outlined in the lanes; Regenerate puts it in.`;
    renderGenParams(r, sc);
    drawPreviewTimeline(timeline, sc, r.notes, r.keys, r.targetStars, r.music, d.fmtTime, (time) => {
      ed.seek(Math.max(0, time));
      if (!d.audio.playing) void d.audio.toggle().catch((err: Error) => d.status(err.message));
    }, r.vibe?.sounds, trace, (ev) => workbench.selectEvent(ev));
    workbench.setPreview(sc, trace ?? null, r.keys);
    $('vibe-cmp-draft').hidden = !compareSlot.draft;
    $('draft-save').hidden = !compareSlot.draft;
    const j325 = $('vibe-jump-325'), j346 = $('vibe-jump-346'), expBtn = $('vibe-export-json');
    if (j325) j325.hidden = (d.audio.durationMs || 0) < 205170;
    if (j346) j346.hidden = (d.audio.durationMs || 0) < 226000;
    // Lightweight A/B preference review is strictly for non-strict playable previews (never Strict Vibe v2)
    const pb = $('gen-pair-box');
    if (pb) {
      pb.hidden = !!r.strict;
      const ps = $('gen-pair-scores');
      if (!r.strict && ps) {
        const mkSeg = (ns: readonly Note[]) => {
          const m = cloneBeatmap(ed.map);
          m.notes = ns.filter((n) => n.time >= sc.lo - 2 && n.time <= sc.hi + 2).map((n) => ({ ...n }));
          return evaluateTourneyAlignment(m);
        };
        const repA = mkSeg(ed.map.notes);
        const repB = mkSeg(r.notes);
        ps.textContent = `A/B align: A ${repA.alignmentScore.toFixed(1)} (kin ${repA.kinematics.kinematicsScore.toFixed(0)}) vs B ${repB.alignmentScore.toFixed(1)} (kin ${repB.kinematics.kinematicsScore.toFixed(0)})`;
      }
    }
    if (expBtn) expBtn.hidden = !r.vibe2?.trace;
    drawBar();
  };

  const switchCompare = async (target: CompareKey) => {
    const sc = preview?.sc ?? scopeFor($<HTMLSelectElement>('gen-scope').value);
    if (!sc || !d.audio.samples) return;
    const base = compareSlot.v2 ?? compareSlot.v1 ?? compareSlot.ranked;
    try {
      let chosen = compareSlot[target];
      if (!chosen && target === 'draft') return;
      if (!chosen) {
        const keys = getKeys(ed.map);
        if (target === 'v2') chosen = buildVibeV2Generated(await runVibeV2(sc), keys, sc);
        else if (target === 'v1') chosen = buildVibeV1Generated(await runVibeV1(sc), keys, sc);
        else {
          if (!(await findMusic())) return;
          const opts = { ...options(sc), learnedLanes: hasLaneModel(keys) };
          const r = await call<{ results: GenResult[] }>({ type: 'generate', instruments: true, opts });
          const x = r.results[0];
          chosen = { ...x, name: 'Ranked / Instruments', instruments: true, keys, targetStars: opts.stars, music, lead: SYNC_LEAD_MS, notes: parseOsu(x.osu).notes.filter((n) => n.time >= Math.round(sc.lo + SYNC_LEAD_MS) && n.time <= sc.hi) };
        }
        compareSlot[target] = chosen;
      }
      compareSlot.active = target;
      showPreview(chosen, sc);
      if (base && base !== chosen) renderCompareDiff(base, chosen);
    } catch (e) {
      d.status(`Comparison failed: ${(e as Error).message}`);
    }
  };

  $('vibe-cmp-v2')?.addEventListener('click', () => { void switchCompare('v2'); });
  $('vibe-cmp-v1')?.addEventListener('click', () => { void switchCompare('v1'); });
  $('vibe-cmp-ranked')?.addEventListener('click', () => { void switchCompare('ranked'); });
  $('vibe-cmp-draft').addEventListener('click', () => { void switchCompare('draft'); });

  // ------------------------------------------------------------------ Strict-to-Playable draft fork
  // A separate copy: Strict v2's notes and trace are read, never changed, and stay the reference.
  const draftOptions = () => ({
    minJackMs: Math.max(0, Number($<HTMLInputElement>('draft-jack').value) || 0),
    minReleaseGapMs: Math.max(0, Number($<HTMLInputElement>('draft-gap').value) || 0),
    maxLaneShift: Math.max(0, Math.round(Number($<HTMLInputElement>('draft-shift').value) || 0)),
    rehomeBlocked: $<HTMLInputElement>('draft-rehome').checked,
  });
  const renderDraftLog = (x: NonNullable<GenResult['draft']>) => {
    const log = $('draft-log');
    const shown = x.changes.slice(0, 400);
    log.replaceChildren(...shown.map((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `${d.fmtTime(c.timeMs)} · ${c.kind} · lane ${c.fromLane + 1}${c.toLane !== undefined ? ` → ${c.toLane + 1}` : ''} · ${c.detail}`;
      b.addEventListener('click', () => ed.seek(Math.max(0, c.timeMs - 200)));
      return b;
    }));
    if (x.changes.length > shown.length) { const more = document.createElement('span'); more.textContent = `… ${x.changes.length - shown.length} more`; log.append(more); }
    log.hidden = !x.changes.length;
  };
  $('draft-fork').addEventListener('click', () => {
    const strict = compareSlot.v2;
    const tr = strict?.vibe2?.trace;
    const sc = preview?.sc;
    if (!strict || !tr || !sc) { $('draft-note').textContent = 'Preview with Strict v2 first: the draft is forked from it.'; return; }
    const opts = draftOptions();
    const blocked = tr.events
      .filter((e) => e.status === 'blocked' && e.startMs >= sc.lo && e.startMs <= sc.hi)
      .map((e) => ({ id: e.id, timeMs: e.startMs, endMs: e.endMs, lane: e.lane, pan: e.stereo.pan }));
    const res = forkPlayableDraft(strict.notes, strict.keys, opts, blocked, tr.settings.holdFromMs);
    const draft: Generated = {
      ...strict, name: 'Playable draft', strict: true, vibe2: undefined, osu: '',
      notes: res.notes, draft: { ...res, from: tr },
      report: { ...strict.report, chosen: res.notes.length, dropped: res.stats['jack-dropped'] },
    };
    compareSlot.draft = draft;
    const before = playabilityIssues(strict.notes, strict.keys, opts.minJackMs, opts.minReleaseGapMs);
    const after = playabilityIssues(res.notes, strict.keys, opts.minJackMs, opts.minReleaseGapMs);
    showPreview(draft, sc);
    renderCompareDiff(strict, draft);
    renderDraftLog(draft.draft!);
    $('draft-note').textContent = `${res.changes.length} change${res.changes.length === 1 ? '' : 's'} from Strict v2. Same-lane jacks under ${opts.minJackMs} ms: ${before.jacks} → ${after.jacks}; tight releases: ${before.tightReleases} → ${after.tightReleases}; overlaps: ${before.overlaps} → ${after.overlaps}. Strict v2 is unchanged (switch back with "Strict v2").`;
  });
  $('draft-save').addEventListener('click', () => {
    const x = compareSlot.draft, sc = preview?.sc;
    if (!x || !sc) return;
    const wholeSong = sc.lo <= 1 && sc.hi >= (d.audio.durationMs || sc.hi) - 5;
    const base = cloneBeatmap(ed.map);
    const map = wholeSong ? { ...base, notes: x.notes.map((n) => ({ ...n })) } : mergeRange(base, { ...base, notes: x.notes } as Beatmap, Math.round(sc.lo), Math.round(sc.hi), 4, { exactHolds: true }).map;
    map.metadata = new Map(map.metadata);
    map.metadata.set('Version', `${map.metadata.get('Version') || `${x.keys}K`} (Playable draft)`);
    map.metadata.set('BeatmapID', '0');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([writeOsu(map)], { type: 'text/plain' }));
    a.download = osuFileName(map);
    a.click();
    URL.revokeObjectURL(a.href);
    d.status(`Saved the playable draft as a new difficulty (${map.metadata.get('Version')}). The open chart is unchanged.`);
  });
  $('vibe-jump-325')?.addEventListener('click', () => { ed.seek(205170); });
  $('vibe-jump-346')?.addEventListener('click', () => { ed.seek(226000); });
  $('vibe-export-json')?.addEventListener('click', () => {
    const tr = preview?.trace ?? compareSlot.v2?.vibe2?.trace;
    if (!tr) return;
    const blob = new Blob([JSON.stringify(tr, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(d.audio.fileName || 'vibe').replace(/\.[^.]+$/, '')}-${tr.settings.keys}k-vibe2-trace.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('gen-preview').addEventListener('click', async () => {
    const sc = scopeFor($<HTMLSelectElement>('gen-scope').value); if (!sc) return;
    clearPreview();
    const request = previewRequest;
    scope = sc; drawBar();
    try {
      const r = await generate(sc);
      if (r && request === previewRequest) showPreview(r[0], sc);
    } catch (e) { d.status(`Generation failed: ${(e as Error).message}`); }
  });
  $('gen-apply').addEventListener('click', async () => {
    const sc = preview?.sc ?? scopeFor($<HTMLSelectElement>('gen-scope').value); if (!sc) return;
    try {
      const result = preview ?? (await generate(sc))?.[0];
      if (!result?.notes) return;
      const label = `Regenerated ${d.fmtTime(sc.lo)}–${d.fmtTime(sc.hi)}${preview && compareSlot.active === 'draft' ? ' (playable draft, not strict)' : ''}`;
      apply(result.notes, sc, label, result.instruments, result.lead, !!result.strict);
      clearPreview(); drawBar();
    } catch (e) { d.status(`Generation failed: ${(e as Error).message}`); }
  });
  $('gen-cancel').addEventListener('click', () => { clearPreview(); drawBar(); });
  // Lightweight in-editor 2-choice A/B preference collection (exports JSON for scripts/bench/tourney-align.ts --fit-prefs)
  const recordedPairs: PairwisePreferenceItem[] = [];
  const pairExportBtn = $('gen-pair-export');
  const pairFitBtn = $('gen-pair-fit');
  const downloadJson = (filename: string, data: unknown) => {
    const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const recordPairVote = (winner: 'A' | 'B') => {
    if (!preview || preview.strict) return;
    const { lo, hi } = preview.sc;
    const currentSeg = ed.map.notes.filter((n) => n.time >= lo - 2 && n.time <= hi + 2);
    const previewSeg = preview.notes.filter((n) => n.time >= lo - 2 && n.time <= hi + 2);
    if (!currentSeg.length && !previewSeg.length) return;
    const tagSel = $<HTMLSelectElement>('gen-pair-tag');
    const tags = tagSel?.value ? [tagSel.value] : [];
    const item = buildPairwisePreference(
      `ed-pair-${recordedPairs.length + 1}`,
      currentSeg,
      previewSeg,
      getKeys(ed.map),
      ed.map.timingPoints,
      winner,
      tags,
    );
    recordedPairs.push(item);
    if (pairExportBtn) {
      pairExportBtn.hidden = false;
      pairExportBtn.textContent = `Export pairs (${recordedPairs.length})`;
    }
    if (pairFitBtn && recordedPairs.length >= 3) pairFitBtn.hidden = false;
    d.status(`Recorded A/B preference #${recordedPairs.length} (winner: ${winner === 'A' ? 'Current' : 'Preview'}${tags.length ? `, tag: ${tags[0]}` : ''}).`);
  };
  $('gen-pair-diff')?.addEventListener('click', () => {
    if (!preview || preview.strict) return;
    const { lo, hi } = preview.sc;
    const cur = ed.map.notes.filter((n) => n.time >= lo - 2 && n.time <= hi + 2);
    const nxt = preview.notes.filter((n) => n.time >= lo - 2 && n.time <= hi + 2);
    const binMs = 4000;
    const bins = new Map<number, number>();
    const keyOf = (n: Note) => `${Math.round(n.time / 12)}:${n.column}:${n.endTime !== undefined ? 1 : 0}`;
    const setA = new Set(cur.map(keyOf));
    const setB = new Set(nxt.map(keyOf));
    for (const n of cur) if (!setB.has(keyOf(n))) { const b = Math.floor((n.time - lo) / binMs); bins.set(b, (bins.get(b) ?? 0) + 1); }
    for (const n of nxt) if (!setA.has(keyOf(n))) { const b = Math.floor((n.time - lo) / binMs); bins.set(b, (bins.get(b) ?? 0) + 1); }
    let bestBin = 0, bestCnt = -1;
    for (const [b, c] of bins) if (c > bestCnt) { bestCnt = c; bestBin = b; }
    const targetMs = Math.max(0, lo + bestBin * binMs);
    ed.seek(targetMs);
    d.status(bestCnt > 0 ? `Jumped to largest A/B diff at ${d.fmtTime(targetMs)} (${bestCnt} changed notes in 4s).` : `Current (A) and Preview (B) match across ${d.fmtTime(lo)}–${d.fmtTime(hi)}.`);
  });
  $('gen-pair-a')?.addEventListener('click', () => recordPairVote('A'));
  $('gen-pair-b')?.addEventListener('click', () => recordPairVote('B'));
  pairExportBtn?.addEventListener('click', () => {
    if (!recordedPairs.length) return;
    downloadJson(`tourney-pairwise-prefs-${recordedPairs.length}.json`, recordedPairs);
  });
  pairFitBtn?.addEventListener('click', () => {
    if (recordedPairs.length < 3) return;
    const fit = fitTourneyPreferenceWeights(recordedPairs, { seed: 42 });
    downloadJson(`tourney-aligned-weights-${recordedPairs.length}pairs.json`, fit);
    d.status(`Calibrated alignment weights on ${fit.pairsUsed} pairs (train acc ${(fit.trainAccuracy * 100).toFixed(1)}%).`);
  });
  for (const control of [$('gen-scope'), learnedLanes, $('gen-align-rerank'), $('gen-vibe-hold'), $('gen-vibe-from'), $('gen-vibe-engine'), $('gen-vibe-centre')].filter(Boolean)) {
    control.addEventListener('change', () => { clearPreview(); $('ps-list').innerHTML = ''; drawBar(); });
  }
  vibeBox.addEventListener('change', () => {
    if (vibeBox.checked && instruments.checked) { instruments.checked = false; }
    $('gen-vibe-opts').hidden = !vibeBox.checked;
    $('gen-target').hidden = vibeBox.checked;
    showLaneOption(); clearPreview(); $('ps-list').innerHTML = ''; drawBar();
  });
  $('gen-find').addEventListener('click', () => { attacksFor = ''; void findSounds(); });
  for (const id of ['gen-wa', 'gen-wt', 'gen-wv']) $(id).addEventListener('input', () => { $(`${id}-v`).textContent = Number($<HTMLInputElement>(id).value).toFixed(1); });

  // candidates: the same scope weighed four ways, to compare before choosing
  const VARIANTS = [
    { name: 'As heard', patch: {} },
    { name: 'Attack-led (drive)', patch: { weights: { attack: 1.6, timbre: 0.6, voice: 0.6 } } },
    { name: 'Timbre-led (colour)', patch: { weights: { attack: 0.8, timbre: 2, voice: 0.8 } } },
    { name: 'Voice-led (inflection)', patch: { weights: { attack: 0.6, timbre: 0.8, voice: 2 } } },
  ];
  $('ps-cands').addEventListener('click', async () => {
    const sc = scopeFor('size'); if (!sc) return;
    if (vibeBox.checked) { $('ps-list').textContent = 'Vibe Mapping has one result, every sound as heard: use Preview on the Generate tab.'; return; }
    scope = sc; drawBar();
    $('ps-scope').textContent = `${d.fmtTime(sc.lo)}–${d.fmtTime(sc.hi)}`;
    const list = $('ps-list');
    list.textContent = 'Making candidates…';
    try {
      const rs = await generate(sc, VARIANTS.map((v) => ({ name: v.name, patch: { ...v.patch, weights: { ...options(sc).weights, ...v.patch.weights } } })));
      if (!rs) { list.textContent = ''; return; }
      list.innerHTML = '';
      for (const r of rs) {
        const row = document.createElement('div');
        row.className = 'item cand';
        const t = document.createElement('span'); t.className = 'grow'; t.textContent = `${r.name}: ${describe(r)}`;
        const pv = document.createElement('button'); pv.textContent = 'Preview';
        pv.addEventListener('click', (e) => { e.stopPropagation(); previewRequest++; showPreview(r, sc); list.querySelectorAll('.cand').forEach((x) => x.classList.toggle('on', x === row)); });
        const use = document.createElement('button'); use.textContent = 'Use';
        use.addEventListener('click', (e) => { e.stopPropagation(); apply(r.notes, sc, `${r.name} for ${d.fmtTime(sc.lo)}–${d.fmtTime(sc.hi)}`, r.instruments, r.lead); clearPreview(); drawBar(); });
        row.append(t, pv, use);
        row.addEventListener('click', () => ed.seek(sc.lo));
        list.append(row);
      }
    } catch (e) { list.textContent = `Failed: ${(e as Error).message}`; }
  });
  $('ps-clear').addEventListener('click', () => { clearPreview(); $('ps-list').innerHTML = ''; drawBar(); });

  /** the patterns that emerged in the chart around the scope (the classifier's reading, not templates) */
  const renderEmerged = () => {
    const list = $('ps-emerged');
    list.innerHTML = '';
    const sc = scopeFor('size');
    const secs = ed.patterns?.sections.filter((s) => !sc || (s.end >= sc.lo && s.start <= sc.hi)) ?? [];
    if (!secs.length) { list.innerHTML = '<p class="muted small">Nothing charted here yet, or the pattern lane is off (Patterns tab).</p>'; return; }
    for (const s of secs.slice(0, 12)) {
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML = '<i class="sw"></i><span class="grow"></span>';
      (row.querySelector('i') as HTMLElement).style.background = PATTERN_INFO[s.type].color;
      row.querySelector('.grow')!.textContent = `${PATTERN_INFO[s.type].name} · ${s.speed} · ${s.notes} notes${s.tags.anchors.length ? ` · anchor ${s.tags.anchors.map((a) => a + 1).join('/')}` : ''}`;
      row.addEventListener('click', () => ed.seek(s.start));
      list.append(row);
    }
  };

  // ------------------------------------------------------------------ Feel
  const feelScope = (): { lo: number; hi: number; what: string } => {
    if (ed.rangeA !== null || ed.rangeB !== null) { const r = scopeFor('range')!; return { ...r, what: 'the auto-map range' }; }
    const now = d.audio.now();
    return { lo: ed.yToTime(ed.canvasHeight(), now), hi: ed.yToTime(0, now), what: 'what is on screen' };
  };
  let lastFeel = '';
  const renderFeel = () => {
    if ($('rightpanel').hidden || $<HTMLElement>('rp-feel').hidden) return;
    const sc = feelScope();
    const key = `${Math.round(sc.lo / 250)}|${Math.round(sc.hi / 250)}|${ed.map.notes.length}|${ed.loadCount}`;
    if (key === lastFeel) return;
    lastFeel = key;
    const f = feelOf(ed.map, sc.lo, sc.hi);
    $('feel-scope').textContent = `${sc.what}: ${d.fmtTime(Math.max(0, sc.lo))}–${d.fmtTime(sc.hi)}`;
    const cell = (k: string, v: string) => `<div><b>${v}</b><span>${k}</span></div>`;
    const fs = f.feelScore;
    $('feel-nums').innerHTML = [
      cell('feel score', `${fs.score.toFixed(1)} / 100`),
      cell('flow / jack', `${fs.subScores.flow} / ${fs.subScores.jackComfort}`),
      cell('LN indep / bal', `${fs.subScores.lnIndependence} / ${fs.subScores.handBalance}`),
      cell('notes', String(f.notes)), cell('shortest gap', f.minRowGapMs === null ? '–' : `${Math.round(f.minRowGapMs)} ms`),
      cell('shortest lane repeat', f.minLaneRepeatMs === null ? '–' : `${Math.round(f.minLaneRepeatMs)} ms`), cell('chords', `${Math.round(f.chordShare * 100)}%`),
      cell('left / right hand', `${Math.round(f.hands.left * 100)} / ${Math.round(f.hands.right * 100)}${f.hands.middle ? ` (+${Math.round(f.hands.middle * 100)} middle)` : ''}`),
      cell('jacks', String(f.jacks)), cell('holds', String(f.holds)), cell('peak notes/s', String(f.maxNps)),
    ].join('');
    // lane-to-lane moves
    const tc = $<HTMLCanvasElement>('feel-trans'), K = f.transitions.length, g = tc.getContext('2d')!;
    g.clearRect(0, 0, tc.width, tc.height);
    const mx = Math.max(1, ...f.transitions.flat()), cs = tc.width / Math.max(1, K);
    for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { g.fillStyle = `rgba(154,180,255,${(f.transitions[i][j] / mx) * 0.95 + 0.04})`; g.fillRect(j * cs + 1, i * cs + 1, cs - 2, cs - 2); }
    // load over time
    const lc = $<HTMLCanvasElement>('feel-load'), l = lc.getContext('2d')!;
    l.clearRect(0, 0, lc.width, lc.height);
    const mxn = Math.max(1, f.maxNps, ...f.load.map((x) => x.held));
    const bw = lc.width / Math.max(1, f.load.length);
    f.load.forEach((x, i) => {
      l.fillStyle = 'rgba(241,154,178,0.85)'; l.fillRect(i * bw, lc.height - (x.nps / mxn) * lc.height, Math.max(1, bw - 1), (x.nps / mxn) * lc.height);
      l.fillStyle = 'rgba(143,214,164,0.8)'; l.fillRect(i * bw, lc.height - (x.held / mxn) * lc.height, Math.max(1, bw - 1), 2);
    });
  };

  // ------------------------------------------------------------------ Stems: mute, solo, volume, the waveform in the lanes
  interface Strip { name: string; track: SongTrack | null; mute: boolean; solo: boolean; vol: number }
  let strips: Strip[] = [];
  let laneSource = 'song (mix)';
  const buffers = new Map<string, AudioBuffer>();
  const envelopes = new Map<string, Float32Array>();
  const decodeCtx = () => (window as unknown as { __mmCtx?: AudioContext }).__mmCtx ??= new AudioContext();
  const bufferOf = async (s: Strip): Promise<AudioBuffer | null> => {
    const bytes = s.track?.bytes ?? d.audio.bytes;
    if (!bytes) return null;
    if (!buffers.has(s.name)) buffers.set(s.name, await decodeCtx().decodeAudioData(bytes.slice().buffer));
    return buffers.get(s.name)!;
  };
  const renderStems = () => {
    const tracks = d.sources.tracks();
    strips = [strips.find((s) => s.track === null) ?? { name: 'song (mix)', track: null, mute: false, solo: false, vol: 1 }, ...tracks.map((t) => ({ mute: true, solo: false, vol: 1, ...strips.find((s) => s.track === t), name: t.name, track: t }))];
    const list = $('stems-list');
    list.innerHTML = '';
    for (const s of strips) {
      const row = document.createElement('div');
      row.className = 'item stem';
      const name = document.createElement('span'); name.className = 'grow'; name.textContent = s.name;
      const mk = (label: string, title: string, on: boolean, toggle: () => void) => {
        const b = document.createElement('button'); b.textContent = label; b.title = `${title} ${s.name}`;
        b.setAttribute('aria-label', b.title); b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on);
        b.addEventListener('click', () => { toggle(); renderStems(); remix(); }); return b;
      };
      const vol = document.createElement('input'); vol.type = 'range'; vol.min = '0'; vol.max = '1.5'; vol.step = '0.05'; vol.value = String(s.vol); vol.title = 'volume';
      vol.addEventListener('change', () => { s.vol = Number(vol.value); remix(); });
      const lane = document.createElement('input'); lane.type = 'radio'; lane.name = 'lane-wave'; lane.checked = laneSource === s.name; lane.title = 'show this waveform in the lanes';
      lane.setAttribute('aria-label', `Show ${s.name} waveform`);
      vol.setAttribute('aria-label', `${s.name} volume`);
      lane.addEventListener('change', () => { laneSource = s.name; void laneWave(); });
      row.append(lane, name, mk('M', 'Mute', s.mute, () => { s.mute = !s.mute; }), mk('S', 'Solo', s.solo, () => { s.solo = !s.solo; }), vol);
      const track = s.track;
      if (track?.analysis) {
        const include = document.createElement('input'); include.type = 'checkbox'; include.checked = !excludedStems.has(track);
        include.title = `Use ${s.name} for chart analysis`; include.setAttribute('aria-label', include.title);
        include.addEventListener('change', () => {
          if (include.checked) excludedStems.delete(track); else excludedStems.add(track);
          clearMusic();
          $('gen-music').textContent = 'Stem selection changed. Preview or regenerate to analyse these stems.';
        });
        row.append(include);
      }
      list.append(row);
    }
    $('stems-note').textContent = tracks.length ? 'Mute and solo control playback. The round control shows that waveform. Checkboxes select the stems used for charting.' : 'Separated and loaded stems appear here.';
  };
  let remixTimer = 0;
  const remix = () => {
    clearTimeout(remixTimer);
    remixTimer = window.setTimeout(async () => {
      const soloed = strips.some((s) => s.solo);
      const on = strips.filter((s) => (soloed ? s.solo : !s.mute) && s.vol > 0);
      if (on.length === 1 && on[0].name === 'song (mix)' && on[0].vol === 1) { await d.audio.listen(null); return; }
      if (!on.length) { d.audio.pause(); d.status('Everything is muted.'); return; }
      try {
        const bufs = (await Promise.all(on.map(bufferOf))).filter((b): b is AudioBuffer => !!b);
        const len = Math.max(...bufs.map((b) => b.length)), rate = bufs[0].sampleRate;
        const off = new OfflineAudioContext(2, len, rate);
        on.forEach((s, i) => { const src = off.createBufferSource(); src.buffer = bufs[i]; const g = off.createGain(); g.gain.value = s.vol; src.connect(g).connect(off.destination); src.start(); });
        const out = await off.startRendering();
        await d.audio.listen(wav(out), 'audio/wav');
        d.status(`Playing ${on.map((s) => s.name).join(' + ')}.`);
      } catch (e) { d.status(`Could not mix the stems: ${(e as Error).message}`); }
    }, 250);
  };
  const laneWave = async () => {
    const s = strips.find((x) => x.name === laneSource);
    if (!s || !s.track) { ed.laneWave.env = null; return; }
    if (!envelopes.has(s.name)) {
      const b = await bufferOf(s);
      if (!b) return;
      const per = Math.round(b.sampleRate * 0.005), ch = b.getChannelData(0), env = new Float32Array(Math.ceil(ch.length / per));
      let mx = 0;
      for (let i = 0; i < env.length; i++) { let p = 0; for (let j = i * per; j < Math.min(ch.length, (i + 1) * per); j++) p = Math.max(p, Math.abs(ch[j])); env[i] = p; mx = Math.max(mx, p); }
      if (mx > 0) for (let i = 0; i < env.length; i++) env[i] /= mx;
      envelopes.set(s.name, env);
    }
    ed.laneWave.env = envelopes.get(s.name)!;
  };
  $('cw-on').addEventListener('change', () => { ed.laneWave.on = $<HTMLInputElement>('cw-on').checked; });
  $('cw-op').addEventListener('input', () => { ed.laneWave.opacity = Number($<HTMLInputElement>('cw-op').value); });
  $('cw-atk').addEventListener('change', async () => {
    if ($<HTMLInputElement>('cw-atk').checked) { if (await findSounds()) ed.attackTicks = attacks.map((a) => a.time + SYNC_LEAD_MS); }
    else ed.attackTicks = [];
  });
  const clearMusic = () => {
    const hadPreview = !!preview;
    clearPreview();
    if (hadPreview) $('gen-note').textContent = 'Preview cleared after the audio or stems changed.';
    music = null; musicPending = null; $('gen-music').textContent = '';
  };
  instruments.addEventListener('change', () => {
    if (instruments.checked && vibeBox.checked) { vibeBox.checked = false; $('gen-vibe-opts').hidden = true; $('gen-target').hidden = false; }
    showLaneOption();
    clearPreview();
    if (instruments.checked && d.audio.samples) void findMusic().catch((e: Error) => d.status(e.message));
  });
  const refreshMusic = () => {
    clearMusic();
    if (instruments.checked && d.audio.samples) void findMusic().catch((e: Error) => d.status(e.message));
  };
  d.sources.onTracks(() => {
    const current = d.sources.tracks();
    for (const track of excludedStems) if (!current.includes(track)) excludedStems.delete(track);
    buffers.clear(); envelopes.clear(); renderStems(); showLaneOption(); refreshMusic();
  });
  const showMusic = () => {
    if (!music) return;
    const time = d.audio.now(), w = windowAt(music, time);
    const nearest = music.parts.flatMap((part) => part.sounds.filter((s) => Math.abs(s.time - time) <= 100).map((sound) => ({ part, sound })))
      .sort((a, b) => Math.abs(a.sound.time - time) - Math.abs(b.sound.time - time) || b.sound.salience - a.sound.salience)[0];
    const heading = music.guessed ? 'Instrument guesses from mix' : 'Instrument stems';
    const line = w?.main ? `Lead ${w.main} · ${w.relation}${w.second ? ` with ${w.second}` : ''}` : 'No lead detected';
    const t = nearest?.sound.timbre;
    const sound = nearest && t ? ` · ${nearest.part.instrument} (${musicRole(w, nearest.part.instrument)}) · ${t.hardness >= 0.5 ? 'hard' : 'soft'} attack ${t.attackMs} ms · brightness ${t.centroid} Hz · decay ${t.decayDbPerS} dB/s · distortion ${Math.round(t.distortion * 100)}%` : '';
    const text = `${heading} · ${line} · Tension ${Math.round(tensionAt(music, time) * 100)}%${sound}`;
    if ($('gen-music').textContent !== text) $('gen-music').textContent = text;
  };

  // ------------------------------------------------------------------ keep things fresh
  setInterval(() => {
    if (mode !== 'compose') return;
    drawBar(); renderFeel(); showMusic();
    if (preview) {
      const { lo, hi } = preview.sc, t = d.audio.now();
      const loopBox = $<HTMLInputElement>('vibe-loop');
      if (loopBox?.checked && d.audio.playing && hi > lo + 100 && (t >= hi || t < lo - 50)) {
        ed.seek(lo);
      }
      const inside = t >= lo && t < hi;
      timeline.style.setProperty('--preview-cursor-visible', inside ? 'visible' : 'hidden');
      if (inside) timeline.style.setProperty('--preview-cursor', `${(t - lo) * 100 / Math.max(1, hi - lo)}%`);
      if (!d.audio.playing) workbench.repaint();
    }
  }, 250);
  let startMode: EditorMode = 'compose';
  try { const m = localStorage.getItem('maniamap.editorMode'); if (m === 'timing' || m === 'design') startMode = m; } catch { /* none */ }
  setMode(startMode);
  showLaneOption();

  // ------------------------------------------------------------------ for the Analysis tab (read-only)
  let cuesCache: { key: string; cues: Pick<MusicCues, 'cues' | 'breaks' | 'stereo'> } | null = null;
  let cuesPending: { key: string; p: Promise<Pick<MusicCues, 'cues' | 'breaks' | 'stereo'> | null> } | null = null;
  const cuesKey = () => { const r = redLines(ed.map)[0]; return `${songKey()}|${r?.beatLength ?? 500}|${r?.time ?? 0}`; };
  const analysis = {
    /** what Compose has found so far; nothing is computed here */
    snapshot: () => ({
      sections: state.sections,
      onsets: attacksFor.startsWith(`${songKey()}|`) ? attacks.map((a) => a.time) : null,
      music,
      cues: cuesCache?.key === cuesKey() ? cuesCache.cues : null,
    }),
    findSounds: () => findSounds(),
    findMusic: () => findMusic().catch(() => false),
    findSections: () => { if (!state.sections) analyzeSongSections(); return !!state.sections; },
    findCues: async () => {
      const pcm = d.audio.samples;
      if (!pcm) return null;
      const key = cuesKey();
      if (cuesCache?.key === key) return cuesCache.cues;
      if (cuesPending?.key !== key) {
        const r = redLines(ed.map)[0];
        const p = call<{ cues: Pick<MusicCues, 'cues' | 'breaks' | 'stereo'> }>({ type: 'cues', mono: pcm, rate: 22050, left: d.audio.stereo?.[0], right: d.audio.stereo?.[1], beatMs: r?.beatLength ?? 500, beatOffsetMs: r?.time ?? 0 })
          .then((x) => { if (cuesKey() === key) cuesCache = { key, cues: x.cues }; return x.cues; })
          .catch(() => null)
          .finally(() => { if (cuesPending?.key === key) cuesPending = null; });
        cuesPending = { key, p };
      }
      return cuesPending.p;
    },
  };

  return {
    analysis,
    refresh: () => { loadIfNew(); showLaneOption(); renderMarks(); renderStems(); drawBar(); lastFeel = ''; renderFeel(); },
    setMode,
    exportState: (): ComposeState | null => (state.sections || state.marks.length ? state : null),
    importState: (j: unknown) => { loadIfNew(); state = sanitize(j); save(); marksChanged(); drawBar(); },
    songChanged: () => { clearMusic(); excludedStems.clear(); strips = []; renderStems(); attacks = []; attacksFor = ''; ed.attackTicks = []; buffers.clear(); envelopes.clear(); state.sections = state.sections ?? null; drawBar(); },
  };
}

/** an AudioBuffer as 16-bit PCM WAV */
export function wav(b: AudioBuffer): Uint8Array {
  const ch = b.numberOfChannels, n = b.length, rate = b.sampleRate;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); w(8, 'WAVEfmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, n * ch * 2, true);
  const data = Array.from({ length: ch }, (_, c) => b.getChannelData(c));
  let p = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { out.setInt16(p, Math.max(-32767, Math.min(32767, Math.round(data[c][i] * 32767))), true); p += 2; }
  return new Uint8Array(out.buffer);
}
