/**
 * Editor > Sources: where instruments and vocals start and stop, for review and correction.
 *
 * Findings come from stems the mapper loads (most reliable), a MIDI file (per part), or an estimate
 * from the mix alone (low confidence, labelled). The mapper accepts findings into their own
 * annotations, corrects edges and names, adds regions by hand, and can use a region as the auto-map
 * range. Findings, annotations and chart notes are separate records (src/tools/annotations.ts): none
 * of this changes the chart. Annotations are kept per chart in this browser and in the .osz.
 */
import { analyzeStem, alignToMix, stemName, separatedRegions, STEM_FRAME_MS, type DetectedSource } from '../automap/sources';
import { parseMidi, midiRegions, midiOnsets } from '../core/midi';
import {
  type AnnotationSet, type Annotation, type SourceEvent, type Origin,
  emptySet, replaceEvents, adopt, addManual, updateAnnotation, removeAnnotation, rejectEvent, eventStatus, originText, originKey, parseAnnotations,
} from '../tools/annotations';
import type { Beatmap } from '../core/beatmap';
import { instrumentName } from '../automap/instrumentparts';
import type { PartInput } from '../automap/musicmap';
import { separateSong, separationStatus, SEPARATION_HEADERS as API, type SeparationStatus } from './separationclient';
import { iconEl } from './icons';

export interface SourcesDeps {
  editor: { map: Beatmap; seek(t: number): void; sourceMarks: { t0: number; t1: number; color: string; dim?: boolean }[] };
  samples(): { pcm: Float32Array; rate: number } | null;
  /** a stem decoded at the analysis rate: mono, and both channels when it is stereo */
  decodeChannels(bytes: Uint8Array): Promise<{ mono: Float32Array; stereo: [Float32Array, Float32Array] | null }>;
  now(): number;
  durationMs(): number;
  setRange(lo: number, hi: number): void;
  /** the loaded song's file (for separation on this computer) */
  song(): { bytes: Uint8Array; name: string } | null;
  /** play the separated voice or background instead of the song (null: the song) */
  listen(bytes: Uint8Array | null): Promise<{ src: string; at: number }>;
  download(name: string, data: Uint8Array, type: string): void;
  status(msg: string): void;
  fmtTime(ms: number): string;
}

const PALETTE: Record<string, string> = { vocals: '#f19ab2', 'melody or vocals': '#8fd6a4', drums: '#f4c46a', bass: '#9ab4ff', melody: '#8fd6a4', piano: '#c7a6ff', guitar: '#ff9a7a', synth: '#7fd3e0', strings: '#d9b38c' };
export const colorOf = (source: string) => {
  const k = source.toLowerCase();
  if (PALETTE[k]) return PALETTE[k];
  for (const [name, c] of Object.entries(PALETTE)) if (k.includes(name.replace('?', ''))) return c;
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 60% 70%)`;
};

/** an audio track of the song: a separated part or a stem the mapper loaded (for the Stems mixer) */
export interface SongTrack { name: string; bytes: Uint8Array; type: string; analysis?: PartInput }

export function initSourcesPanel(d: SourcesDeps): { refresh(): void; exportSet(): AnnotationSet | null; importSet(json: unknown): void; tracks(): SongTrack[]; voiceRegions(): { t0: number; t1: number }[]; parts(): { source: string; t0: number; t1: number }[]; onTracks(fn: () => void): void } {
  const loadedStems: SongTrack[] = [];
  let loadedAudio: Uint8Array | undefined;
  const trackListeners: (() => void)[] = [];
  const tracksChanged = () => trackListeners.forEach((f) => f());
  const $ = (id: string) => document.getElementById(id)!;
  let set: AnnotationSet = emptySet();
  const chartId = () => { const m = d.editor.map; return `maniamap.sources.v1:${m.metadata.get('Title') ?? ''}|${m.metadata.get('Version') ?? ''}|${m.general.get('AudioFilename') ?? ''}`; };
  let loadedFor = '';
  const save = () => {
    try {
      if (set.events.length || set.annotations.length) localStorage.setItem(chartId(), JSON.stringify(set));
      else localStorage.removeItem(chartId());
    } catch { /* storage unavailable or full: the .osz still carries them */ }
  };
  const loadIfNewChart = () => {
    const id = chartId();
    if (id === loadedFor) return;
    loadedFor = id;
    set = emptySet();
    try { const raw = localStorage.getItem(id); if (raw) set = parseAnnotations(JSON.parse(raw)); } catch { /* none */ }
  };
  const change = (next: AnnotationSet) => { set = next; save(); render(); };
  const gapMs = () => Math.max(0, Number(($('src-gap') as HTMLInputElement).value) || 0) * 1000;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const span = (t0: number, t1: number) => `${d.fmtTime(t0)}–${d.fmtTime(t1)}`;

  const marks = () => {
    // the mapper's annotations bright, open findings faint; rejected ones not drawn
    d.editor.sourceMarks = [
      ...set.events.filter((e) => eventStatus(set, e) === 'open').map((e) => ({ t0: e.t0, t1: e.t1, color: colorOf(e.source), dim: true })),
      ...set.annotations.map((a) => ({ t0: a.t0, t1: a.t1, color: colorOf(a.source), dim: !a.approved })),
    ];
  };

  const button = (host: HTMLElement, label: string, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.textContent = label; b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    host.append(b);
    return b;
  };

  const render = () => {
    loadIfNewChart();
    if (stems && d.song()?.bytes !== stems.audio) {
      stems = null;
      $('src-listen-wrap').hidden = true; $('src-sep-save').hidden = true;
      ($('src-listen') as HTMLSelectElement).value = 'song';
    }
    const ev = $('src-events'), an = $('src-notes');
    ev.innerHTML = ''; an.innerHTML = '';
    const open = set.events.filter((e) => eventStatus(set, e) === 'open').length;
    $('src-summary').textContent = set.events.length || set.annotations.length
      ? `${set.events.length} found region${set.events.length === 1 ? '' : 's'} (${open} not yet reviewed), ${set.annotations.length} annotation${set.annotations.length === 1 ? '' : 's'} of yours (${set.annotations.filter((a) => a.approved).length} approved). None of this changes the chart.`
      : 'Load stems or a MIDI file, or estimate from the mix, to see where each part plays.';
    // findings, by part and origin
    const groups = new Map<string, SourceEvent[]>();
    for (const e of set.events) { const k = `${e.source}\u0000${originKey(e.origin)}`; groups.set(k, [...(groups.get(k) ?? []), e]); }
    for (const list of groups.values()) {
      const head = document.createElement('div');
      head.className = 'src-group';
      const sw = document.createElement('i'); sw.style.background = colorOf(list[0].source);
      const name = document.createElement('b'); name.textContent = list[0].source;
      const from = document.createElement('span'); from.className = 'muted small grow'; from.textContent = originText(list[0].origin);
      head.append(sw, name, from);
      const openIds = list.filter((e) => eventStatus(set, e) === 'open').map((e) => e.id);
      if (openIds.length > 1) button(head, 'Accept all', `accept the ${openIds.length} regions not yet reviewed`, () => change(adopt(set, openIds)));
      ev.append(head);
      for (const e of list) ev.append(eventRow(e));
    }
    // the mapper's annotations
    for (const a of [...set.annotations].sort((x, y) => x.t0 - y.t0)) an.append(annotationRow(a));
    $('src-notes-empty').hidden = set.annotations.length > 0;
    marks();
  };

  const eventRow = (e: SourceEvent) => {
    const st = eventStatus(set, e);
    const el = document.createElement('div');
    el.className = `item src-ev ${st}${e.origin.kind === 'mix-estimate' ? ' estimate' : ''}`;
    const t = document.createElement('span');
    t.className = 'grow';
    const err = Math.max(e.t0Err, e.t1Err);
    t.textContent = `${span(e.t0, e.t1)}${err ? `  ±${err} ms` : ''}  ${pct(e.confidence)} sure${st === 'rejected' ? '  rejected' : ''}`;
    if (st === 'accepted') { const ok = document.createElement('span'); ok.className = 'accepted'; ok.append(iconEl('check', 'ic-inline ok'), ' accepted'); t.append('  ', ok); }
    t.title = `start ±${e.t0Err} ms, end ±${e.t1Err} ms; ${originText(e.origin)}`;
    el.append(t);
    if (st === 'open') {
      button(el, 'Accept', 'take this region into your annotations (you can correct it there)', () => change(adopt(set, e.id)));
      button(el, 'Reject', 'not right: hide it from the overview', () => change(rejectEvent(set, e.id)));
    } else if (st === 'rejected') button(el, 'Restore', 'review it again', () => change(rejectEvent(set, e.id, false)));
    el.addEventListener('click', () => d.editor.seek(e.t0));
    return el;
  };

  const annotationRow = (a: Annotation) => {
    const el = document.createElement('div');
    el.className = `item src-an${a.approved ? ' approved' : ''}${a.edited ? ' edited' : ''}`;
    const sw = document.createElement('i'); sw.style.background = colorOf(a.source);
    const name = document.createElement('input');
    name.value = a.source; name.className = 'src-name'; name.setAttribute('aria-label', 'part name');
    name.addEventListener('click', (e) => e.stopPropagation());
    name.addEventListener('change', () => change(updateAnnotation(set, a.id, { source: name.value })));
    const t = document.createElement('span');
    t.className = 'grow';
    t.textContent = `${span(a.t0, a.t1)}  ${originText(a.origin)}${a.edited ? ', corrected' : ''}`;
    el.append(sw, name, t);
    button(el, 'Start = now', 'set the start to the playback position', () => change(updateAnnotation(set, a.id, { t0: d.now() })));
    button(el, 'End = now', 'set the end to the playback position', () => change(updateAnnotation(set, a.id, { t1: d.now() })));
    button(el, 'Use as range', 'set the auto-map range to this region', () => { d.setRange(a.t0, a.t1); d.status(`Auto-map range set to ${a.source}, ${span(a.t0, a.t1)}.`); });
    button(el, a.approved ? 'Unapprove' : 'Approve', a.approved ? 'keep it as a draft, not a cue' : 'mark it as checked: a cue you rely on', () => change(updateAnnotation(set, a.id, { approved: !a.approved })));
    button(el, 'Delete', 'remove this annotation (the finding it came from stays)', () => change(removeAnnotation(set, a.id)));
    el.addEventListener('click', () => d.editor.seek(a.t0));
    return el;
  };

  // ------------------------------------------------------------------ finding

  /** the mix estimate runs in a worker: seconds on a full song, and the page stays responsive */
  let estimating = false;
  const estimate = (pcm: Float32Array, rate: number) => new Promise<DetectedSource[]>((resolve, reject) => {
    const w = new Worker(new URL('./sourcesworker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<{ ok: boolean; found?: DetectedSource[]; error?: string }>) => { w.terminate(); if (e.data.ok) resolve(e.data.found!); else reject(new Error(e.data.error)); };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'worker failed')); };
    w.postMessage({ pcm, rate });
  });
  $('src-mix').addEventListener('click', async () => {
    const s = d.samples();
    if (!s) { d.status('Load an audio file first.'); return; }
    if (estimating) return;
    estimating = true;
    ($('src-mix') as HTMLButtonElement).disabled = true;
    d.status('Estimating parts from the mix… (the chart is not changed)');
    try {
      const found = await estimate(s.pcm, s.rate);
      change(replaceEvents(set, 'mix-estimate', [{ origin: { kind: 'mix-estimate' }, sources: found }]));
      const n = found.reduce((k, x) => k + x.regions.length, 0);
      d.status(`Estimated ${n} region${n === 1 ? '' : 's'} from the mix (${found.map((x) => x.source).join(', ') || 'none'}). These are low-confidence estimates at the scale of sections, and the mix cannot tell a voice from a lead instrument: Separate voice and background, stems or MIDI give better ones.`);
    } catch (e) { d.status(`Estimating from the mix failed: ${(e as Error).message}`); }
    finally { estimating = false; ($('src-mix') as HTMLButtonElement).disabled = false; }
  });

  // ------------------------------------------------------------------ voice and background separation

  const note = (t: string) => { $('src-sep-note').textContent = t; };
  const workbenchNote = (t: string) => { $('wb-sep-note').textContent = t; };
  const jobNote = (t: string) => { note(t); workbenchNote(t); };
  const sepBtn = $('src-sep') as HTMLButtonElement, cancelBtn = $('src-sep-cancel') as HTMLButtonElement;
  const instrumentBtn = $('src-sep-instruments') as HTMLButtonElement;
  const wbSeparate = $('wb-separate') as HTMLButtonElement, wbCancel = $('wb-cancel') as HTMLButtonElement;
  const disableSeparation = (disabled: boolean) => {
    sepBtn.disabled = instrumentBtn.disabled = wbSeparate.disabled = disabled;
    cancelBtn.hidden = wbCancel.hidden = !disabled;
  };
  /** the separated stems of the song now loaded (kept for listening and saving, not saved with the chart) */
  let stems: { song: string; audio: Uint8Array; tracks: SongTrack[]; files: Record<string, Uint8Array> } | null = null;
  let sepState: SeparationStatus | null = null;
  let running = '';
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const refreshSep = async () => {
    sepState = await separationStatus();
    instrumentBtn.hidden = !sepState?.available;
    wbSeparate.hidden = !sepState;
    wbSeparate.textContent = sepState?.available ? 'Separate instruments' : 'Set up separation';
    if (!sepState) { sepBtn.hidden = true; note('Separation needs the maniamap app (it runs on this computer); load stems instead.'); return; }
    sepBtn.hidden = false;
    if (running) return;
    sepBtn.textContent = sepState.available ? 'Separate voice and background' : 'Set up voice and background separation';
    note(sepState.available
      ? 'Splits the song into the human voice and everything else on this computer (Demucs, about half the song\'s length on a CPU, seconds on an NVIDIA GPU). Voice + background add up to the song exactly.'
      : 'Not set up yet: a one-time download of about 1.3 GB (Demucs, MIT licence). Everything then runs on this computer, nothing is uploaded.');
    if (sepState.setup) void followSetup(sepState.setup);
  };

  const followSetup = async (id: string) => {
    running = 'setup'; disableSeparation(true);
    try {
      for (;;) {
        const j = await (await fetch(`api/setup/${id}`, { headers: API })).json() as { state: string; seconds: number; log: string[] };
        jobNote(`Setting up separation… ${j.seconds} s. ${j.log[j.log.length - 1] ?? ''}`);
        if (j.state !== 'running') { d.status(j.state === 'done' ? 'Voice and background separation is set up.' : `Separation setup ${j.state}: ${j.log.slice(-2).join(' ')}`); break; }
        await wait(1500);
      }
    } finally { running = ''; disableSeparation(false); workbenchNote(''); await refreshSep(); }
  };
  let setupId = '';
  let jobId = '';

  const separate = async (mode: 'voice' | 'instruments') => {
    const song = d.song(), mix = d.samples();
    if (!song || !mix) { d.status('Load the song\'s audio first.'); return; }
    const label = mode === 'voice' ? 'voice and background' : 'six instrument parts';
    running = 'separate'; disableSeparation(true);
    const t0 = Date.now();
    try {
      jobNote('Starting local separation…');
      const { files, info } = await separateSong(song, mode, (id) => { jobId = id; }, (j) => {
        jobNote(`Separating ${label}… ${Math.round(j.progress * 100)}% (${j.seconds} s)`);
      });
      jobNote('Reading the separated stems…');
      const found = [], tracks: SongTrack[] = [];
      const gap = gapMs(), model = `Demucs ${info?.model ?? (mode === 'voice' ? 'htdemucs_ft' : 'htdemucs_6s')}`;
      for (const [part, bytes] of Object.entries(files)) {
        const { mono: pcm, stereo } = await d.decodeChannels(bytes);
        const name = part === 'vocals' ? 'voice' : part;
        // the separator writes stereo parts: both channels go on to the analysis (stereo position)
        const analysis = mode === 'instruments' && part !== 'background'
          ? { instrument: instrumentName(part), pcm, rate: mix.rate, source: 'separated' as const, left: stereo?.[0], right: stereo?.[1] } : undefined;
        tracks.push({ name: `${name} (separated)`, bytes, type: 'audio/flac', analysis });
        const origin: Origin = { kind: 'separated', model, part };
        found.push({ origin, sources: [{ source: part, regions: separatedRegions(pcm, mix.pcm, mix.rate, { gapMs: gap }) }] });
      }
      if (d.song()?.bytes !== song.bytes) return;
      stems = { song: song.name, audio: song.bytes, tracks, files };
      const listen = $('src-listen') as HTMLSelectElement;
      listen.value = 'song';
      while (listen.options.length > 3) listen.remove(3);
      for (const part of Object.keys(files)) if (part !== 'vocals' && part !== 'background') listen.add(new Option(`${part} only`, part));
      tracksChanged();
      change(replaceEvents(set, 'separated', found));
      $('src-listen-wrap').hidden = false; $('src-sep-save').hidden = false;
      d.status(`Separated in ${Math.round((Date.now() - t0) / 1000)} s. The ${label} are available in Stems.`);
      note(mode === 'instruments' ? 'Six instrument stems ready. The other stem includes synths and remaining sounds.' : 'Separated. Voice + background add up to the song exactly.');
      workbenchNote('');
    } catch (e) {
      const msg = (e as Error).message;
      d.status(msg === 'cancelled' ? 'Separation cancelled.' : `Separation failed: ${msg}`);
      jobNote('');
    } finally { running = ''; jobId = ''; disableSeparation(false); if (!stems) await refreshSep(); }
  };
  instrumentBtn.addEventListener('click', () => { if (!running) void separate('instruments'); });

  const startSeparation = async (mode: 'voice' | 'instruments') => {
    if (running) return;
    if (!sepState) await refreshSep();
    if (!sepState) return;
    if (sepState.available) {
      if (mode === 'instruments' && d.samples()) ($('gen-instruments') as HTMLInputElement).checked = true;
      await separate(mode);
      return;
    }
    const r = await fetch('api/setup', { method: 'POST', headers: API, body: JSON.stringify({ what: 'separation' }) });
    const j = await r.json() as { id?: string; error?: string };
    if (!j.id) { d.status(`Could not start the setup: ${j.error}`); return; }
    setupId = j.id;
    await followSetup(j.id);
  };
  sepBtn.addEventListener('click', () => void startSeparation('voice'));
  wbSeparate.addEventListener('click', () => void startSeparation('instruments'));
  $('wb-load-stems').addEventListener('click', () => $('src-stems').click());
  const cancelSeparation = async () => {
    if (running === 'separate' && jobId) await fetch(`api/separation/jobs/${jobId}/cancel`, { method: 'POST', headers: API });
    if (running === 'setup' && setupId) await fetch(`api/setup/${setupId}/cancel`, { method: 'POST', headers: API });
  };
  for (const button of [cancelBtn, wbCancel]) button.addEventListener('click', () => void cancelSeparation());
  $('src-listen').addEventListener('change', async () => {
    const v = ($('src-listen') as HTMLSelectElement).value;
    const now = await d.listen(stems?.files[v] ?? null);
    // what plays now, from where (read by the browser test)
    Object.assign(($('src-listen') as HTMLSelectElement).dataset, { playing: v, src: now.src, at: String(Math.round(now.at)) });
    d.status(v === 'song' ? 'Playing the song.' : `Playing the ${v === 'vocals' ? 'voice' : v} only (the chart and analysis still use the song).`);
  });
  $('src-sep-save').addEventListener('click', () => {
    if (!stems) return;
    const base = stems.song.replace(/\.[^.]+$/, '');
    for (const [part, bytes] of Object.entries(stems.files)) d.download(`${base} - ${part}.flac`, bytes, 'audio/flac');
  });
  void refreshSep();

  $('src-stems').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    const mix = d.samples();
    if (!files.length) return;
    if (!mix) { d.status('Load the song\'s audio first: stems are lined up with it.'); return; }
    const audio = d.song()?.bytes;
    if (audio !== loadedAudio) { loadedStems.length = 0; loadedAudio = audio; }
    const notes: string[] = [];
    let next = set;
    for (const f of files) {
      d.status(`Reading stem ${f.name}…`);
      try {
        const raw = new Uint8Array(await f.arrayBuffer());
        const { mono: pcm, stereo } = await d.decodeChannels(raw);
        const i = loadedStems.findIndex((t) => t.name === f.name);
        if (i >= 0) loadedStems.splice(i, 1);
        if (audio !== d.song()?.bytes) return;
        const r = analyzeStem(mix.pcm, pcm, mix.rate, { gapMs: gapMs() });
        const shift = Math.round(r.offsetMs * mix.rate / 1000);
        const from = Math.max(0, -shift), to = Math.min(mix.pcm.length, Math.max(0, shift));
        const align = (x: Float32Array) => { const y = new Float32Array(mix.pcm.length); y.set(x.subarray(from, from + y.length - to), to); return y; };
        // a stereo stem keeps both channels, moved by the same offset, for its stereo position
        loadedStems.push({ name: f.name, bytes: raw, type: f.type || 'audio/wav', analysis: { instrument: instrumentName(stemName(f.name)), pcm: align(pcm), rate: mix.rate, source: 'stem', left: stereo ? align(stereo[0]) : undefined, right: stereo ? align(stereo[1]) : undefined } });
        const origin: Origin = { kind: 'stem', file: f.name, offsetMs: r.offsetMs };
        next = replaceEvents(next, originKey(origin), [{ origin, sources: [{ source: stemName(f.name), regions: r.regions }] }]);
        const lenDiff = Math.abs((pcm.length / mix.rate) * 1000 - d.durationMs());
        notes.push(`${f.name}: ${r.regions.length} region${r.regions.length === 1 ? '' : 's'}${r.offsetMs ? `, moved ${r.offsetMs > 0 ? '+' : ''}${r.offsetMs} ms to line up with the song` : r.ambiguous ? ' (taken as it is: the beat fits more than one offset)' : ''}${lenDiff > 1000 ? `; its length differs from the song by ${(lenDiff / 1000).toFixed(1)} s, check it is this song's stem` : ''}`);
      } catch (e) { notes.push(`${f.name}: could not be read (${(e as Error).message})`); }
    }
    change(next);
    tracksChanged();
    d.status(notes.join(' · '));
  });

  $('src-midi').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      const file = parseMidi(new Uint8Array(await f.arrayBuffer()));
      if (!file.parts.length) { d.status(`${f.name} has no notes.`); return; }
      const mix = d.samples();
      const al = mix ? alignToMix(mix.pcm, mix.rate, midiOnsets(file, STEM_FRAME_MS, Math.ceil(mix.pcm.length / mix.rate * 1000 / STEM_FRAME_MS))) : { offsetMs: 0, ambiguous: false, clarity: 0 };
      const found = file.parts.map((p) => {
        const origin: Origin = { kind: 'midi', file: f.name, part: p.name, offsetMs: al.offsetMs };
        return { origin, sources: [{ source: p.name, regions: midiRegions(p, { gapMs: gapMs(), offsetMs: al.offsetMs }) }] };
      });
      change(replaceEvents(set, `midi:${f.name}`, found));
      d.status(`${f.name}: ${file.parts.length} part${file.parts.length === 1 ? '' : 's'} (${file.parts.map((p) => p.name).join(', ')})${al.offsetMs ? `, moved ${al.offsetMs > 0 ? '+' : ''}${al.offsetMs} ms to line up with the song` : '; taken from 0 ms as written'}.`);
    } catch (e) { d.status(`${f.name}: ${(e as Error).message}`); }
  });

  $('src-add').addEventListener('click', () => {
    const name = ($('src-new-name') as HTMLInputElement).value.trim() || 'vocals';
    const t = d.now();
    change(addManual(set, name, t, Math.min(t + 4000, Math.max(t + 1, d.durationMs()))));
    d.status(`Added ${name} from ${d.fmtTime(t)}. Play to where it stops and press End = now.`);
  });

  return {
    refresh: render,
    exportSet: () => (set.events.length || set.annotations.length ? set : null),
    importSet: (json) => { loadIfNewChart(); set = parseAnnotations(json); save(); render(); },
    tracks: () => [
      ...(stems && stems.audio === d.song()?.bytes ? stems.tracks : []),
      ...(loadedAudio === d.song()?.bytes ? loadedStems : []),
    ],
    // where a voice sings: the mapper's vocal annotations, else found vocal regions (separated or a vocals stem)
    voiceRegions: () => {
      const isVoice = (s: string) => /vocal|voice|vox|sing/i.test(s);
      const mine = set.annotations.filter((a) => isVoice(a.source)).map((a) => ({ t0: a.t0, t1: a.t1 }));
      if (mine.length) return mine;
      return set.events.filter((e) => isVoice(e.source) && eventStatus(set, e) !== 'rejected').map((e) => ({ t0: e.t0, t1: e.t1 }));
    },
    onTracks: (fn) => { trackListeners.push(fn); },
    // what plays where: the mapper's annotations, and found regions not rejected
    parts: () => [
      ...set.annotations.map((a) => ({ source: a.source, t0: a.t0, t1: a.t1 })),
      ...set.events.filter((e) => eventStatus(set, e) !== 'rejected').map((e) => ({ source: e.source, t0: e.t0, t1: e.t1 })),
    ],
  };
}
