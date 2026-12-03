import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import {
  type Beatmap, parseOsu, writeOsu, createBeatmap, getKeys, osuFileName, cloneBeatmap, sortNotes,
} from '../core/beatmap';
import { redLines, redLineAt } from '../core/timing';
import { detectTiming, sliceAnalysis } from '../automap/tempomap';
import { annotatePulse } from '../automap/pulse';
import { annotateMeters, meterScan, type MeterChange } from '../automap/meter';
import { checkTiming, flaggedSpans } from '../automap/timingcheck';
import { proposeLocalFix } from '../automap/timingfix';
import { diffTiming, diffSummary, applyTimingProposal, barStartTime, mergeRange, withRedLinesOf, chartRedLines, type ProposedLine, type TimingDiffKind } from '../tools/timingedit';
import * as T from '../tools/transforms';
import { analyze, analyzeStereo, type Analysis } from '../automap/analysis';
import { generateFromAnalysis, loudnessForMap, type Difficulty, type StyleChoice, PRESETS } from '../automap/generate';
import { generateForStars } from '../automap/target';
import { starRating } from '../analysis/difficulty';
import { fitDifficulty, rebirthToOfficial } from '../tools/difficultyfit';
import { AudioPlayer } from './audio';
import { initStudio } from './studio';
import { initArtSlot } from './artslot';
import { initPhrasesPanel, CUES_FILE, type SavedCue } from './phrasespanel';
import { initSourcesPanel } from './sourcespanel';
import { ANNOTATIONS_FILE } from '../tools/annotations';
import { initCompose, COMPOSE_FILE } from './compose';
import { initTimingDesign } from './timingdesign';
import { MANIA_DESCRIPTORS } from '../ai/descriptors';
import { Editor, defaultLayout, fmtTime } from './editor';
import { classifyPatterns, notesOfType, summarize, describeTags, PATTERN_INFO, type PatternType } from '../analysis/patterns';
import { feelSummary, feelColor, HOTSPOT_LABEL } from '../analysis/feelsummary';
import { evaluateTourneyAlignment } from '../analysis/tourneyalign';
import { computeMsd } from '../analysis/msd';
import { auditChartMod, applySurgicalModFix, applySafeModFixes, type ModAuditReport } from '../analysis/modcheck';
import { analyzeAudioProfile, type AudioProfile } from '../automap/audiofeatures';
import { estimateSongCeiling, auditSectionContrast, enforceSectionCeilings, type SongCeilingProfile } from '../automap/songceiling';
import { bindAudioDashboardSeek, drawAudioDashboard, renderAudioChips, renderAudioSections } from './audiopanel';
import { setPlayState, setButtonIcon, icon, setStarText } from './icons';
import { barsSvg, radarSvg } from './svgviz';
import { buildSongAnalysis, songAnalysisHtml } from './songanalysis';
import { loadZoom, saveZoom, sliderToZoom, zoomToSlider, zoomLabel, zoomForBeats, ZOOM_DEFAULT } from './zoom';
import {
  applyArrangementToSelection,
  extractReferenceFromNotes,
  findSimilarReferences,
  insertReferenceAtCursor,
  type AdaptOptions,
  type PatternReference,
} from '../analysis/patternlib';
import { applySectionSvTemplate, type SectionSvPreset } from '../tools/sv';
import { initReferencePanel } from './refpanel';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const AUTOSAVE_KEY = 'maniamap.autosave.v1';

const audio = new AudioPlayer();
audio.setVolume(0.6);

/** files of the currently opened .osz (kept so export can re-pack backgrounds etc.) */
let oszFiles: Record<string, Uint8Array> = {};
/** name of the .osu inside the .osz that we are editing */
let currentOsuName = '';
let analysisCache: { key: string; a: Analysis } | null = null;

function status(msg: string) { setStarText($('status'), msg); }

function restoreAutosave(): Beatmap | null {
  try {
    const t = localStorage.getItem(AUTOSAVE_KEY);
    return t ? parseOsu(t) : null;
  } catch { return null; }
}
let autosaveTimer = 0;
function autosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    try { localStorage.setItem(AUTOSAVE_KEY, writeOsu(editor.map)); } catch { /* storage unavailable */ }
  }, 800);
}

const restored = restoreAutosave();
const editor = new Editor(
  restored ?? createBeatmap({ keys: 4, bpm: 180, title: 'Untitled' }),
  audio,
  $<HTMLCanvasElement>('field'),
  $<HTMLCanvasElement>('overview'),
);
if (restored) status(`Restored autosaved map (${getKeys(restored)}K, ${restored.notes.length} notes). Open the audio file to continue.`);
editor.onStatus = status;
editor.onChange = () => { refreshUI(); autosave(); schedulePatterns(); };

// ------------------------------------------------------------------ files

async function readFile(f: File): Promise<Uint8Array> {
  return new Uint8Array(await f.arrayBuffer());
}

function download(name: string, data: Uint8Array | string, type = 'application/octet-stream') {
  const blob = new Blob([typeof data === 'string' ? data : data], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function openMapFile(f: File) {
  const bytes = await readFile(f);
  if (f.name.toLowerCase().endsWith('.osz')) {
    oszFiles = unzipSync(bytes);
    const osus = Object.keys(oszFiles).filter((n) => n.toLowerCase().endsWith('.osu'));
    const mania = osus.filter((n) => /^\s*Mode\s*:\s*3/m.test(strFromU8(oszFiles[n])));
    if (!mania.length) { status('This .osz has no osu!mania difficulties (Mode: 3).'); return; }
    const sel = $<HTMLSelectElement>('diff-select');
    sel.innerHTML = '';
    for (const n of mania) {
      const m = /Version\s*:(.*)/.exec(strFromU8(oszFiles[n]));
      const k = /CircleSize\s*:\s*([\d.]+)/.exec(strFromU8(oszFiles[n]));
      sel.add(new Option(`${k ? `${k[1]}K ` : ''}${m ? m[1].trim() : n}`, n));
    }
    sel.hidden = mania.length < 2;
    await loadOsuFromOsz(mania[0]);
  } else {
    oszFiles = {};
    currentOsuName = f.name;
    $<HTMLSelectElement>('diff-select').hidden = true;
    editor.load(parseOsu(strFromU8(bytes)));
    status(`Opened ${f.name}. Now open the audio file "${editor.map.general.get('AudioFilename')}".`);
  }
}

async function loadOsuFromOsz(name: string) {
  currentOsuName = name;
  const map = parseOsu(strFromU8(oszFiles[name]));
  editor.load(map);
  const audioName = map.general.get('AudioFilename') ?? '';
  const key = Object.keys(oszFiles).find((n) => n.toLowerCase() === audioName.toLowerCase());
  if (key && audio.fileName !== key) {
    status(`Loading audio ${key}…`);
    await audio.load(oszFiles[key], key);
    compose.songChanged();
    analysisCache = null;
  }
  if (oszFiles[CUES_FILE]) {
    try { phrasesPanel.importCues((JSON.parse(strFromU8(oszFiles[CUES_FILE])) as { cues: SavedCue[] }).cues ?? []); } catch { /* unreadable: ignore */ }
  }
  if (oszFiles[ANNOTATIONS_FILE]) {
    try { sourcesPanel.importSet(JSON.parse(strFromU8(oszFiles[ANNOTATIONS_FILE]))); } catch { /* unreadable: ignore */ }
  }
  if (oszFiles[COMPOSE_FILE]) {
    try { compose.importState(JSON.parse(strFromU8(oszFiles[COMPOSE_FILE]))); } catch { /* unreadable: ignore */ }
  }
  status(`Opened ${name} (${getKeys(map)}K, ${map.notes.length} notes)`);
}

$<HTMLInputElement>('open-map').addEventListener('change', async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try { await openMapFile(f); } catch (err) { status(`Error: ${(err as Error).message}`); }
  (e.target as HTMLInputElement).value = '';
});

$<HTMLSelectElement>('diff-select').addEventListener('change', (e) => {
  void loadOsuFromOsz((e.target as HTMLSelectElement).value);
});

$<HTMLInputElement>('open-audio').addEventListener('change', async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  status(`Loading ${f.name}…`);
  await audio.load(await readFile(f), f.name);
  compose.songChanged();
  analysisCache = null;
  if (editor.map.general.get('AudioFilename') !== f.name) {
    const next = cloneBeatmap(editor.map);
    next.general.set('AudioFilename', f.name);
    editor.commit(next, 'audio set');
  }
  status(`Audio ${f.name} loaded (${fmtTime(audio.durationMs)})`);
  (e.target as HTMLInputElement).value = '';
});
audio.onLoaded = () => refreshUI();

function saveOsu() {
  download(osuFileName(editor.map), writeOsu(editor.map), 'text/plain');
  status(`Saved ${osuFileName(editor.map)}`);
}
$('save-osu').addEventListener('click', saveOsu);
window.addEventListener('keydown', (e) => {
  if (editor.active && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveOsu(); }
});

$('export-osz').addEventListener('click', () => {
  const files: Record<string, Uint8Array> = { ...oszFiles };
  if (currentOsuName && files[currentOsuName]) delete files[currentOsuName];
  files[osuFileName(editor.map)] = strToU8(writeOsu(editor.map));
  const audioName = editor.map.general.get('AudioFilename') ?? '';
  if (audio.bytes && audioName && !files[audioName]) files[audioName] = audio.bytes;
  if (!audio.bytes && !oszFiles[audioName]) status('Warning: no audio loaded, so the .osz has no audio file.');
  // the mapper's review marks on recurring phrases travel with the mapset
  const cues = phrasesPanel.exportCues();
  if (cues.length) files[CUES_FILE] = strToU8(JSON.stringify({ version: 1, cues }));
  else delete files[CUES_FILE];
  // instrument/vocal findings and the mapper's annotations too (the chart's notes are in the .osu)
  const ann = sourcesPanel.exportSet();
  if (ann) files[ANNOTATIONS_FILE] = strToU8(JSON.stringify(ann));
  else delete files[ANNOTATIONS_FILE];
  // the Compose tab's sections and Sound Priority marks
  const cs = compose.exportState();
  if (cs) files[COMPOSE_FILE] = strToU8(JSON.stringify({ version: 1, ...cs }));
  else delete files[COMPOSE_FILE];
  const m = editor.map.metadata;
  download(`${m.get('Artist')} - ${m.get('Title')}.osz`.replace(/[\\/:*?"<>|]/g, ''), zipSync(files, { level: 6 }));
});

// ------------------------------------------------------------------ top bar

$('play').addEventListener('click', () => void audio.toggle());
$<HTMLSelectElement>('rate').addEventListener('change', (e) => audio.setRate(Number((e.target as HTMLSelectElement).value)));
$<HTMLInputElement>('volume').addEventListener('input', (e) => audio.setVolume(Number((e.target as HTMLInputElement).value)));
$<HTMLSelectElement>('divisor').addEventListener('change', (e) => { editor.divisor = Number((e.target as HTMLSelectElement).value); refreshUI(); });
$$('#modes button').forEach((b) => b.addEventListener('click', () => { editor.mode = b.dataset.mode as typeof editor.mode; refreshUI(); }));
$('live').addEventListener('click', () => { editor.live = !editor.live; refreshUI(); status(editor.live ? `Live mapping ON. Keys: ${editor.layout}` : 'Live mapping off'); });
setButtonIcon($('undo'), 'undo', { aria: 'Undo (Ctrl+Z)' });
setButtonIcon($('redo'), 'redo', { aria: 'Redo (Ctrl+Y)' });
$('undo').addEventListener('click', () => editor.undo());
$('redo').addEventListener('click', () => editor.redo());
$<HTMLInputElement>('snapcolor').addEventListener('change', (e) => { editor.colorBySnap = (e.target as HTMLInputElement).checked; });
$<HTMLInputElement>('wave').addEventListener('change', (e) => { editor.showWaveform = (e.target as HTMLInputElement).checked; });
$<HTMLInputElement>('ticks').addEventListener('change', (e) => { editor.hitTicks = (e.target as HTMLInputElement).checked; });
// vertical zoom: slider (logarithmic), − / +, fit N beats, reset; remembered in this browser
const zoomSlider = $<HTMLInputElement>('zoom');
const zoomStore = (() => { try { return window.localStorage; } catch { return null; } })();
const renderZoom = () => {
  const red = redLineAt(editor.map, audio.now());
  zoomSlider.value = String(zoomToSlider(editor.pxPerMs));
  $('zoom-v').textContent = zoomLabel(editor.pxPerMs, { beatLength: red?.beatLength, divisor: editor.divisor, visiblePx: editor.judgeY });
};
let zoomSaveTimer = 0;
editor.onZoom = (px) => {
  renderZoom();
  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = window.setTimeout(() => saveZoom(zoomStore, px), 250);
};
editor.setZoom(loadZoom(zoomStore));
renderZoom();
zoomSlider.addEventListener('input', () => editor.setZoom(sliderToZoom(Number(zoomSlider.value))));
$('zoom-in').addEventListener('click', () => editor.zoom(1.15));
$('zoom-out').addEventListener('click', () => editor.zoom(1 / 1.15));
$('zoom-reset').addEventListener('click', () => editor.setZoom(ZOOM_DEFAULT));
$<HTMLSelectElement>('zoom-fit').addEventListener('change', (e) => {
  const sel = e.target as HTMLSelectElement;
  const beats = Number(sel.value);
  sel.value = '';
  if (!beats) return;
  const red = redLineAt(editor.map, audio.now());
  if (!red) { status('Add a timing point first: fitting beats needs the BPM.'); return; }
  editor.setZoom(zoomForBeats(editor.judgeY, red.beatLength, beats));
});
window.addEventListener('resize', renderZoom);
audio.el.addEventListener('play', () => setPlayState($('play'), true));
audio.el.addEventListener('pause', () => setPlayState($('play'), false));
setPlayState($('play'), false);

// ------------------------------------------------------------------ tabs

$$('#tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  $$('section[data-panel]').forEach((s) => { s.hidden = s.dataset.panel !== b.dataset.tab; });
  if (b.dataset.tab === 'check') renderCheck();
  if (b.dataset.tab === 'tools') renderStarsNow();
  if (b.dataset.tab === 'patterns') runPatterns();
}));

// ------------------------------------------------------------------ song panel

const META_FIELDS = ['Title', 'TitleUnicode', 'Artist', 'ArtistUnicode', 'Creator', 'Version', 'Source', 'Tags'];
const DIFF_FIELDS: [string, string][] = [['HPDrainRate', 'HP'], ['OverallDifficulty', 'OD']];

function renderSongForms() {
  const mf = $('meta-form');
  mf.innerHTML = '';
  for (const f of META_FIELDS) {
    const l = document.createElement('label');
    l.textContent = f;
    const i = document.createElement('input');
    i.value = editor.map.metadata.get(f) ?? '';
    i.addEventListener('change', () => {
      const next = cloneBeatmap(editor.map);
      next.metadata.set(f, i.value);
      editor.commit(next, `${f} changed`);
    });
    l.append(i);
    mf.append(l);
  }
  const df = $('diff-form');
  df.innerHTML = '';
  const kl = document.createElement('label');
  kl.innerHTML = `Keys <input value="${getKeys(editor.map)}K" disabled />`;
  df.append(kl);
  for (const [key, name] of DIFF_FIELDS) {
    const l = document.createElement('label');
    l.textContent = name;
    const i = document.createElement('input');
    i.type = 'number'; i.step = '0.1'; i.min = '0'; i.max = '10';
    i.value = editor.map.difficulty.get(key) ?? '8';
    i.addEventListener('change', () => {
      const next = cloneBeatmap(editor.map);
      next.difficulty.set(key, String(Math.max(0, Math.min(10, Number(i.value)))));
      editor.commit(next, `${name} changed`);
    });
    l.append(i);
    df.append(l);
  }
}

$('new-map').addEventListener('click', () => {
  const keys = Number($<HTMLInputElement>('new-keys').value);
  if (!(keys >= 1 && keys <= 18)) { status('Keys must be 1..18'); return; }
  if (editor.map.notes.length && !confirm('Replace the current map with an empty one? (Ctrl+Z to undo)')) return;
  const bpm = redLines(editor.map)[0];
  const next = createBeatmap({
    keys,
    title: editor.map.metadata.get('Title'),
    artist: editor.map.metadata.get('Artist'),
    audioFilename: audio.fileName || editor.map.general.get('AudioFilename'),
    bpm: bpm ? 60000 / bpm.beatLength : 180,
    offset: bpm?.time ?? 0,
  });
  editor.commit(next, `new ${keys}K map`);
  editor.layout = defaultLayout(keys);
});

$('set-preview').addEventListener('click', () => {
  const next = cloneBeatmap(editor.map);
  next.general.set('PreviewTime', String(Math.round(audio.now())));
  editor.commit(next, 'preview point set');
});

// ------------------------------------------------------------------ timing panel

function renderTiming() {
  const list = $('tp-list');
  list.innerHTML = '';
  editor.map.timingPoints.forEach((tp, idx) => {
    const d = document.createElement('div');
    d.className = `item ${tp.uninherited ? 'red' : 'green'}`;
    const label = tp.uninherited
      ? `${+(60000 / tp.beatLength).toFixed(3)} BPM  ${tp.meter}/4`
      : `SV ${(-100 / tp.beatLength).toFixed(2)}×`;
    d.innerHTML = `<span class="grow">${fmtTime(tp.time)} <span class="muted">(${Math.round(tp.time)})</span> — ${label}</span>`;
    const nudge = (ms: number) => {
      const next = cloneBeatmap(editor.map);
      next.timingPoints[idx].time += ms;
      editor.commit(next, `timing point moved ${ms > 0 ? '+' : ''}${ms}ms`);
    };
    for (const [txt, ms] of [['1', -1], ['1', 1]] as const) {
      const b = document.createElement('button');
      b.className = 'nudge';
      b.innerHTML = `${icon(ms < 0 ? 'minus' : 'plus', { cls: 'ic-inline' })}${txt}`;
      b.title = `move ${ms}ms`;
      b.addEventListener('click', (e) => { e.stopPropagation(); nudge(ms); });
      d.append(b);
    }
    const del = document.createElement('button');
    del.title = 'delete';
    setButtonIcon(del, 'x', { aria: 'Delete this timing point' });
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = cloneBeatmap(editor.map);
      next.timingPoints.splice(idx, 1);
      editor.commit(next, 'timing point deleted');
    });
    d.append(del);
    d.addEventListener('click', () => editor.seek(tp.time));
    list.append(d);
  });
}

function addTimingPoint(uninherited: boolean) {
  const next = cloneBeatmap(editor.map);
  const t = Math.round(audio.now());
  const val = uninherited ? Number($<HTMLInputElement>('tp-bpm').value) : Number($<HTMLInputElement>('tp-sv').value);
  if (!(val > 0)) { status('Enter a positive value'); return; }
  next.timingPoints = next.timingPoints.filter((p) => !(p.time === t && p.uninherited === uninherited));
  next.timingPoints.push({
    time: t,
    beatLength: uninherited ? 60000 / val : -100 / val,
    meter: Number($<HTMLInputElement>('tp-meter').value) || 4,
    sampleSet: 0, sampleIndex: 0, volume: 70, uninherited, effects: 0,
  });
  next.timingPoints.sort((a, b) => a.time - b.time || Number(b.uninherited) - Number(a.uninherited));
  editor.commit(next, uninherited ? `red line ${val} BPM at ${t}ms` : `SV ${val}× at ${t}ms`);
}
$('add-red').addEventListener('click', () => addTimingPoint(true));
function scaleBpm(f: number) {
  const next = cloneBeatmap(editor.map);
  const reds = next.timingPoints.filter((t) => t.uninherited);
  if (!reds.length) { status('No red line to change.'); return; }
  for (const t of reds) t.beatLength /= f;
  editor.commit(next, `BPM ${f > 1 ? '×2' : '÷2'}: now ${reds.map((t) => +(60000 / t.beatLength).toFixed(2)).join(', ')} BPM`);
}
$('bpm-x2').addEventListener('click', () => scaleBpm(2));
$('bpm-half').addEventListener('click', () => scaleBpm(0.5));
$('add-green').addEventListener('click', () => addTimingPoint(false));

const taps: number[] = [];
function tap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps.length = 0;
  taps.push(now);
  if (taps.length >= 4) {
    const bpm = (60000 * (taps.length - 1)) / (taps[taps.length - 1] - taps[0]);
    $('tap-out').textContent = `${bpm.toFixed(2)} BPM (${taps.length} taps)`;
    $<HTMLInputElement>('tp-bpm').value = bpm.toFixed(2);
  } else $('tap-out').textContent = `${taps.length} taps…`;
}
$('tap').addEventListener('click', tap);
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (editor.active && e.key.toLowerCase() === 't' && !e.ctrlKey && !editor.live && tag !== 'INPUT' && !$('tp-list').closest('section')!.hidden) tap();
});

function getAnalysis(): Analysis | null {
  if (!audio.samples) { status('Load an audio file first.'); return null; }
  const key = `${audio.fileName}:${audio.samples.length}`;
  if (analysisCache?.key !== key) {
    status('Analysing audio…');
    analysisCache = { key, a: audio.stereo ? analyzeStereo(audio.stereo[0], audio.stereo[1], AudioPlayer.ANALYSIS_RATE) : analyze(audio.samples, AudioPlayer.ANALYSIS_RATE) };
  }
  return analysisCache.a;
}

// ---- detected timing: a proposal the mapper reviews, then applies (one undoable step) or cancels

interface TimingProposal {
  lines: ProposedLine[];
  /** share of the strong hits on the grid: the chart's red lines now, and the proposal */
  fitNow: number | null;
  fitProposed: number;
  /** what it was detected for: the audio, the chart, and the chart's red lines at the time */
  audioKey: string;
  chartKey: string;
}
let proposal: TimingProposal | null = null;
const audioKey = () => (audio.samples ? `${audio.fileName}:${audio.samples.length}` : '');
/** the chart a proposal belongs to: a different map, key count or red line makes it stale */
const chartKey = () => JSON.stringify([
  editor.loadCount, getKeys(editor.map), editor.map.metadata.get('Title') ?? '', editor.map.metadata.get('Version') ?? '',
  chartRedLines(editor.map).map((r) => [r.time, r.beatLength, r.meter]),
]);
function proposalStale(p: TimingProposal): string | null {
  if (p.audioKey !== audioKey()) return 'The audio changed since this was detected. Detect again.';
  if (p.chartKey !== chartKey()) return 'The chart or its red lines changed since this was detected. Detect again.';
  return null;
}
const bpmText = (beatLength: number) => `${+(60000 / beatLength).toFixed(2)} BPM`;

function renderProposal() {
  const box = $('tp-proposal');
  box.hidden = !proposal;
  if (!proposal) return;
  const rows = diffTiming(editor.map, proposal.lines);
  const meterMode = $<HTMLSelectElement>('tp-prop-meter').value;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  $('tp-prop-fit').textContent = `Strong hits on the grid: ${proposal.fitNow === null ? '' : `now ${pct(proposal.fitNow)} → `}proposed ${pct(proposal.fitProposed)}.`;
  $('tp-prop-summary').textContent = `${proposal.lines.length} red line${proposal.lines.length === 1 ? '' : 's'}: ${diffSummary(rows)}`;
  const stale = proposalStale(proposal);
  $('tp-prop-stale').hidden = !stale;
  $('tp-prop-stale').textContent = stale ?? '';
  $<HTMLButtonElement>('tp-prop-apply').disabled = !!stale;
  const body = $('tp-prop-rows');
  body.innerHTML = '';
  const label: Record<TimingDiffKind, string> = { keep: 'same', replace: 'change', add: 'add', remove: 'remove' };
  for (const r of rows) {
    const tr = document.createElement('tr');
    tr.className = r.kind;
    const t = (r.proposed ?? r.current)!.time;
    const cur = r.current ? `${bpmText(r.current.beatLength)} ${r.current.meter}/4 @${Math.round(r.current.time)}` : '—';
    const p = r.proposed;
    const keepMeter = r.current ? r.current.meter : (redLineAt(editor.map, t)?.meter ?? 4);
    const meter = meterMode === '4' ? 4 : meterMode === 'detected' && p?.detectedMeter ? p.detectedMeter : keepMeter;
    const firstLine = p && p === proposal.lines[0];
    const at = p ? (meterMode === 'detected' && p.detectedMeter && firstLine ? barStartTime(p, p.detectedMeter) : Math.round(p.time)) : 0;
    const prop = p ? `${bpmText(p.beatLength)} ${meter}/4 @${at}` : '—';
    const pulseSel = p?.pulse && p.pulse.length > 1
      ? `<select class="pulse" aria-label="tempo reading for the line at ${fmtTime(t)}">${[...p.pulse].sort((x, y) => x.factor - y.factor).map((o) => `<option value="${o.factor}"${o.factor === (p.factor ?? 1) ? ' selected' : ''}>${o.factor === 1 ? 'as detected' : o.factor === 2 ? '2×' : '½×'} ${+(60000 / (p.baseBeatLength ?? p.beatLength) * o.factor).toFixed(2)}</option>`).join('')}</select>${p.ambiguous ? ' <span class="amb" title="the audio supports this tempo and its half or double almost equally: choose the one you want to map">also fits</span>' : ''}`
      : '';
    const sure = (p?.meterConfidence ?? 0) >= 0.3;
    const ear = p?.detectedMeter ? `${p.detectedMeter}/4, bar ${fmtTime(p.downbeat!)}${sure ? '' : ' (unsure)'}` : p ? 'too short to tell' : '';
    tr.innerHTML = `<td class="kind">${label[r.kind]}</td><td>${fmtTime(t)}</td><td>${cur}</td><td>${prop}${pulseSel ? `<br>${pulseSel}` : ''}</td><td class="ear${sure ? ' sure' : ''}">${ear}</td>`;
    const sel = tr.querySelector<HTMLSelectElement>('select.pulse');
    if (sel && p) {
      sel.addEventListener('click', (e) => e.stopPropagation());
      sel.addEventListener('change', () => {
        const f = Number(sel.value);
        p.factor = f;
        p.beatLength = (p.baseBeatLength ?? p.beatLength) / f;
        const an = analysisCache?.a;
        if (an && proposal) proposal.fitProposed = checkTiming(an, proposal.lines).onGrid;
        renderProposal();
      });
    }
    tr.addEventListener('click', () => editor.seek(t));
    body.append(tr);
  }
}

$('detect-timing').addEventListener('click', () => {
  if (!audio.samples) { status('Load an audio file first.'); return; }
  const forAudio = audioKey(), forChart = chartKey();
  $<HTMLSelectElement>('tp-prop-meter').value = 'keep';
  status('Detecting timing… (the chart is not changed)');
  $<HTMLButtonElement>('detect-timing').disabled = true;
  setTimeout(() => {
    try {
      const a = getAnalysis();
      if (!a) return;
      const lines = detectTiming(a).filter((l) => l.beatLength > 0 && Number.isFinite(l.beatLength) && Number.isFinite(l.time));
      if (!lines.length) { status('No timing found in this audio. The chart is unchanged.'); return; }
      // put the first red line on the first beat at or after 0 ms
      const first = { ...lines[0] };
      if (first.time < 0) first.time += Math.ceil(-first.time / first.beatLength) * first.beatLength;
      lines[0] = { time: Math.round(first.time), beatLength: first.beatLength };
      const rounded = lines.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength }));
      const reds = chartRedLines(editor.map);
      proposal = {
        lines: annotatePulse(a, annotateMeters(a, rounded), sliceAnalysis),
        fitNow: reds.length ? checkTiming(a, reds).onGrid : null,
        fitProposed: checkTiming(a, rounded).onGrid,
        audioKey: forAudio, chartKey: forChart,
      };
      const stale = proposalStale(proposal);
      if (stale) { proposal = null; status(`Detection finished, but ${stale[0].toLowerCase()}${stale.slice(1)}`); renderProposal(); return; }
      renderProposal();
      status(`Detected ${lines.length === 1 ? `one tempo, ${bpmText(lines[0].beatLength)}` : `${lines.length} tempo sections`}. Review it under Timing, then Apply or Cancel.`);
    } catch (e) {
      status(`Timing detection failed: ${(e as Error).message}. The chart is unchanged.`);
    } finally {
      $<HTMLButtonElement>('detect-timing').disabled = false;
    }
  }, 20);
});
$('tp-prop-meter').addEventListener('change', renderProposal);
$('tp-prop-cancel').addEventListener('click', () => { proposal = null; renderProposal(); status('Detected timing discarded. The chart is unchanged.'); });
$('tp-prop-apply').addEventListener('click', () => {
  if (!proposal) return;
  const stale = proposalStale(proposal);
  if (stale) { status(stale); renderProposal(); return; }
  const rows = diffTiming(editor.map, proposal.lines);
  const meterMode = $<HTMLSelectElement>('tp-prop-meter').value;
  const next = applyTimingProposal(editor.map, proposal.lines, meterMode === '4' ? { meter: 4 } : meterMode === 'detected' ? { detected: true } : {});
  proposal = null;
  editor.commit(next, `Timing applied (${diffSummary(rows)}). Notes and SV lines did not move; Ctrl+Z undoes it.`);
  $<HTMLInputElement>('tp-bpm').value = String(+(60000 / chartRedLines(next)[0].beatLength).toFixed(2));
});

// ---- check the chart's grid against the audio (report only)

$('check-timing').addEventListener('click', () => {
  if (!audio.samples) { status('Load an audio file first.'); return; }
  const reds = chartRedLines(editor.map);
  if (!reds.length) { status('The chart has no red line to check. Add one or detect timing first.'); return; }
  status('Checking the grid against the audio… (the chart is not changed)');
  setTimeout(() => {
    try {
      const a = getAnalysis();
      if (!a) return;
      const c = checkTiming(a, reds);
      // grid problems and, separately, parts whose bars sound like another meter than the red line's
      const meters = meterScan(a, reds);
      const spans: { t0: number; t1: number; verdict: string; meter?: MeterChange }[] = [
        ...flaggedSpans(c),
        ...meters.map((m) => ({ t0: m.t0, t1: m.t1, meter: m, verdict: `bars of ${m.meter} here; the red line says ${m.chartMeter}/4` })),
      ].sort((x, y) => x.t0 - y.t0);
      const box = $('tp-check');
      box.hidden = false;
      const off = Math.round(c.offsetMs);
      $('tp-check-summary').textContent = `${Math.round(c.onGrid * 100)}% of the strong hits are on the grid; overall the music is ${off === 0 ? 'on' : `${Math.abs(off)} ms ${off > 0 ? 'later than' : 'earlier than'}`} the grid. `
        + (spans.length ? `${spans.length} part${spans.length === 1 ? '' : 's'} to look at:` : 'Nothing to look at.');
      const list = $('tp-check-list');
      list.innerHTML = '';
      for (const sp of spans) {
        const d = document.createElement('div');
        d.className = 'item';
        const when = document.createElement('span');
        when.className = 'when';
        when.textContent = `${fmtTime(sp.t0)}–${fmtTime(sp.t1)}`;
        const what = document.createElement('span');
        what.className = 'grow';
        what.textContent = sp.verdict;
        const fixBtn = document.createElement('button');
        fixBtn.textContent = 'Propose a fix';
        fixBtn.title = 'Measure the tempo and beat of this part on its own and show the red lines that would fit it, for review';
        fixBtn.addEventListener('click', (e) => { e.stopPropagation(); if (sp.meter) proposeMeterFix(sp.meter); else proposeFixFor(sp.t0, sp.t1); });
        d.append(when, what, fixBtn);
        d.title = 'jump there';
        d.addEventListener('click', () => editor.seek(sp.t0));
        list.append(d);
      }
      status(spans.length ? `Grid check: ${spans.length} part${spans.length === 1 ? '' : 's'} to look at (listed under Timing).` : 'Grid check: the red lines fit the audio.');
    } catch (e) { status(`Grid check failed: ${(e as Error).message}`); }
  }, 20);
});

/** a meter change: red lines at the same BPM, in the heard meter from its bar start, and back after the part */
function proposeMeterFix(m: MeterChange) {
  const a = getAnalysis();
  if (!a) return;
  const reds = chartRedLines(editor.map);
  const at = redLineAt(editor.map, m.downbeat)!;
  const bar = at.beatLength * m.meter;
  const back = Math.round(m.downbeat + Math.max(1, Math.ceil((m.t1 - m.downbeat) / bar)) * bar);
  const lines: ProposedLine[] = reds.map((r) => ({ time: Math.round(r.time), beatLength: r.beatLength }));
  lines.push({ time: Math.round(m.downbeat), beatLength: at.beatLength, detectedMeter: m.meter, meterConfidence: m.confidence });
  const nextRed = reds.find((r) => r.time > m.downbeat);
  if (!nextRed || nextRed.time > back + at.beatLength) lines.push({ time: back, beatLength: at.beatLength, detectedMeter: m.chartMeter, meterConfidence: 1 });
  lines.sort((x, y) => x.time - y.time);
  proposal = { lines, fitNow: checkTiming(a, reds).onGrid, fitProposed: checkTiming(a, lines).onGrid, audioKey: audioKey(), chartKey: chartKey() };
  $<HTMLSelectElement>('tp-prop-meter').value = 'detected';
  renderProposal();
  editor.seek(m.downbeat);
  status(`Proposed ${m.meter}/4 from ${fmtTime(m.downbeat)}${lines.some((l) => l.time === back) ? ` back to ${m.chartMeter}/4 at ${fmtTime(back)}` : ''}, at the same BPM. Review it under Timing, then Apply or Cancel.`);
}

/** a local fix for one flagged part, shown in the same review table as detected timing */
function proposeFixFor(t0: number, t1: number) {
  const a = getAnalysis();
  if (!a) return;
  const forAudio = audioKey(), forChart = chartKey();
  const reds = chartRedLines(editor.map);
  const fix = proposeLocalFix(a, reds, t0, t1);
  $<HTMLSelectElement>('tp-prop-meter').value = 'keep';
  if (!fix) { status(`No better grid found for ${fmtTime(t0)}–${fmtTime(t1)}: free rhythm, or add the red lines by hand. The chart is unchanged.`); return; }
  proposal = {
    lines: annotateMeters(a, fix.lines.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength }))),
    fitNow: checkTiming(a, reds).onGrid,
    fitProposed: checkTiming(a, fix.lines).onGrid,
    audioKey: forAudio, chartKey: forChart,
  };
  renderProposal();
  editor.seek(fix.added[0].time);
  status(`Proposed ${fix.added.map((l) => `a ${bpmText(l.beatLength)} red line at ${fmtTime(l.time)}`).join(' and ')}. Review it under Timing, then Apply or Cancel.`);
}

// ------------------------------------------------------------------ tools panel

const lnOpts = () => ({
  gapBeats: Number($<HTMLInputElement>('ln-gap').value) || 0.25,
  maxBeats: Number($<HTMLInputElement>('ln-max').value) || 0,
});

const TOOLS: Record<string, [string, (m: Beatmap) => Beatmap]> = {
  mirror: ['Mirror', T.mirror],
  permute: ['Shuffle columns', (m) => T.permuteColumns(m, Date.now())],
  randomize: ['Randomize', (m) => T.randomize(m, Date.now())],
  fix: ['Remove overlaps', T.fixOverlaps],
  fullln: ['Full LN', (m) => T.fullLN(m, lnOpts())],
  inverse: ['Inverse LN', (m) => T.inverseLN(m, { ...lnOpts(), gapBeats: Math.min(lnOpts().gapBeats, 0.125) })],
  noln: ['LN → rice', T.removeLNs],
  quantize: ['Quantize', (m) => T.quantize(m, Number($<HTMLInputElement>('q-div').value) || 4)],
};
$$('[data-tool]').forEach((b) => b.addEventListener('click', () => {
  const [label, fn] = TOOLS[b.dataset.tool!];
  editor.applyTool(label, fn);
}));

$('conv').addEventListener('click', () => {
  const k = Number($<HTMLInputElement>('conv-keys').value);
  if (!(k >= 1 && k <= 18)) { status('Keys must be 1..18'); return; }
  const before = editor.map.notes.length;
  const out = T.convertKeys(editor.map, k, {
    seed: Number($<HTMLInputElement>('conv-seed').value) || 1,
    fill: Number($<HTMLInputElement>('conv-fill').value), spreadJacks: $<HTMLInputElement>('conv-spread').checked,
  });
  editor.commit(out, `Converted ${getKeys(editor.map)}K → ${k}K (${before} → ${out.notes.length} notes). ${dirtNote(editor.map, out)}`);
});

/** short "clean check" for the status bar */
function dirtNote(before: Beatmap, after: Beatmap): string {
  const b = T.dirt(before);
  const d = T.dirt(after);
  return `Clean check: fast jacks ${b.fastJacks.toFixed(0)}→${d.fastJacks.toFixed(0)}, tight LN releases ${b.tightReleases.toFixed(0)}→${d.tightReleases.toFixed(0)}, dirt ${b.score.toFixed(0)}→${d.score.toFixed(0)} (per 1000 notes).`;
}

for (const id of ['conv-fill', 'lnc-short', 'lnc-long', 'lnc-level']) {
  const i = $<HTMLInputElement>(id);
  const show = () => { (i.nextElementSibling as HTMLElement).textContent = Number(i.value).toFixed(2); };
  i.addEventListener('input', show);
  show();
}
$<HTMLSelectElement>('lnc-preset').addEventListener('change', (e) => {
  const p = T.LN_PRESETS[(e.target as HTMLSelectElement).value as T.LnPreset];
  $<HTMLInputElement>('lnc-short').value = String(p.short!.ratio);
  $<HTMLInputElement>('lnc-long').value = String(p.long!.ratio);
  $<HTMLInputElement>('lnc-level').value = String(p.long!.level);
  ['lnc-short', 'lnc-long', 'lnc-level'].forEach((id) => $(id).dispatchEvent(new Event('input')));
});
$('lnc-run').addEventListener('click', () => {
  const preset = $<HTMLSelectElement>('lnc-preset').value as T.LnPreset;
  const level = Number($<HTMLInputElement>('lnc-level').value);
  const before = editor.map;
  editor.applyTool(`LN converter (${preset})`, (m) => T.lnConvert(m, {
    preset,
    short: { ratio: Number($<HTMLInputElement>('lnc-short').value), level: Math.min(level, T.LN_PRESETS[preset].short!.level / T.LN_PRESETS[preset].long!.level * level) },
    long: { ratio: Number($<HTMLInputElement>('lnc-long').value), level },
    seed: Date.now() % 100000,
  }));
  status(`LN converter (${preset}) applied. ${dirtNote(before, editor.map)}`);
});

function renderStarsNow() {
  const el = $('sr-now');
  if (!editor.map.notes.length) { el.textContent = 'no notes yet'; return; }
  const st = starRating(editor.map).stars;
  const ln = editor.map.notes.filter((n) => n.endTime !== undefined).length / editor.map.notes.length;
  setStarText(el, `now ${st.toFixed(2)}★ (Rebirth) ~ ${rebirthToOfficial(st, ln).toFixed(2)}★ osu!`);
}
$('sr-adjust').addEventListener('click', () => {
  const target = Number($<HTMLInputElement>('sr-target').value);
  if (!(target > 0) || !editor.map.notes.length) return;
  status('adjusting difficulty…');
  setTimeout(() => {
    const before = editor.map;
    // contrast-aware when audio is loaded (and already analysed or quick to analyse)
    const an = audio.samples ? getAnalysis() : null;
    const r = fitDifficulty(before, target, { allowJacks: $<HTMLInputElement>('sr-jacks').checked, seed: Date.now() % 100000, ...(an ? { loudness: loudnessForMap(an, before) } : {}) });
    const what = r.removed ? `removed ${r.removed} notes` : r.added ? `added ${r.added} notes` : 'no change';
    const miss = r.reached ? '' : r.stars < target ? ' — no room for more clean notes (try allowing chord jacks, or a rate change)' : '';
    editor.commit(r.map, `Difficulty ${r.startStars.toFixed(2)}★ → ${r.stars.toFixed(2)}★ (target ${target}), ${what}${miss}. ${dirtNote(before, r.map)}`);
    renderStarsNow();
  }, 20);
});

$('rate-apply').addEventListener('click', () => {
  const r = Number($<HTMLInputElement>('rate-x').value);
  if (!(r > 0)) return;
  editor.commit(T.changeRate(editor.map, r), `Rate ${r}× applied to the chart`);
});

// ------------------------------------------------------------------ auto-map panel

for (const id of ['am-density', 'am-ln', 'am-pitch']) {
  const i = $<HTMLInputElement>(id);
  const show = () => { (i.nextElementSibling as HTMLElement).textContent = Number(i.value).toFixed(2); };
  i.addEventListener('input', show);
  show();
}
$<HTMLInputElement>('am-stars').addEventListener('input', (e) => {
  const on = !!(e.target as HTMLInputElement).value;
  for (const id of ['am-diff', 'am-density']) $<HTMLInputElement>(id).disabled = on;
});
$<HTMLSelectElement>('am-diff').addEventListener('change', (e) => {
  const p = PRESETS[(e.target as HTMLSelectElement).value as Difficulty];
  $<HTMLInputElement>('am-density').value = String(p.density);
  $<HTMLInputElement>('am-ln').value = String(p.lnRatio);
  ['am-density', 'am-ln'].forEach((id) => $(id).dispatchEvent(new Event('input')));
});

function renderRange() {
  const a = editor.rangeA, b = editor.rangeB;
  $('range-out').textContent = a === null && b === null ? 'whole song'
    : `${a === null ? 'start' : fmtTime(a)} → ${b === null ? 'end' : fmtTime(b)}`;
}
$('range-a').addEventListener('click', () => { editor.rangeA = Math.round(audio.now()); renderRange(); });
$('range-b').addEventListener('click', () => { editor.rangeB = Math.round(audio.now()); renderRange(); });
$('range-clear').addEventListener('click', () => { editor.rangeA = editor.rangeB = null; renderRange(); });

let engine: 'builtin' | 'ai' = 'builtin';

$('am-run').addEventListener('click', () => {
  if (engine === 'ai') { void runAiMap(); return; }
  $('am-status').textContent = 'working…';
  setTimeout(() => {
    try { runAutoMap(); } catch (e) { status(`Auto-map failed: ${(e as Error).message}`); }
    $('am-status').textContent = '';
  }, 20);
});

function runAutoMap() {
  const a = getAnalysis();
  if (!a) return;
  const keys = Number($<HTMLInputElement>('am-keys').value);
  if (!(keys >= 1 && keys <= 18)) { status('Keys must be 1..18'); return; }
  // the chart's timing: every valid red line, in order (tempo changes included)
  const reds = chartRedLines(editor.map);
  const range = mapRange();
  if (range && keys !== getKeys(editor.map)) { status(`Range auto-map needs the same key count as the map (${getKeys(editor.map)}K).`); return; }
  if (range && !reds.length) { status('A range is mapped on the chart\'s timing, and the chart has no red line yet: add one or detect timing first.'); return; }
  const wantTiming = $<HTMLInputElement>('am-timing').checked;
  // a range never changes the chart's timing, so its notes always follow the chart's grid
  const useTiming = reds.length > 0 && (wantTiming || !!range);
  const timingNote = range && !wantTiming ? ' (a range always uses the chart\'s timing)' : '';
  const chordV = $<HTMLInputElement>('am-chord').value;
  const divV = $<HTMLSelectElement>('am-div').value;
  const targetV = $<HTMLInputElement>('am-stars').value;
  const base = {
    keys,
    style: $<HTMLSelectElement>('am-style').value as StyleChoice,
    difficulty: $<HTMLSelectElement>('am-diff').value as Difficulty,
    density: Number($<HTMLInputElement>('am-density').value),
    lnRatio: Number($<HTMLInputElement>('am-ln').value),
    pitchFollow: Number($<HTMLInputElement>('am-pitch').value),
    maxChord: chordV ? Number(chordV) : undefined,
    divisor: divV ? Number(divV) : undefined,
    seed: Number($<HTMLInputElement>('am-seed').value) || 1,
    timingPoints: useTiming ? reds.map((p) => ({ ...p })) : undefined,
    bpm: useTiming ? 60000 / reds[0].beatLength : undefined,
    offset: useTiming ? reds[0].time : undefined,
  };
  if (targetV) {
    const target = Number(targetV);
    const r = generateForStars(a, { ...base, difficulty: undefined, density: undefined, targetStars: target });
    r.map.metadata.set('Version', `${keys}K ${r.stars.toFixed(1)}* (auto)`);
    const note = r.reached ? '' : r.stars < target ? ` (this song tops out around ${r.stars.toFixed(1)}★ at ${keys}K without dirty jacks)` : '';
    applyGenerated(r.map, keys, useTiming, `Auto-mapped to ${r.stars.toFixed(2)}★ (target ${target}${note})${timingNote}`);
    return;
  }
  applyGenerated(generateFromAnalysis(a, base), keys, useTiming, `Auto-mapped${timingNote}`);
}

/** The auto-map range in ms, or null for the whole song. */
function mapRange(): { lo: number; hi: number } | null {
  if (editor.rangeA === null && editor.rangeB === null) return null;
  return {
    lo: Math.min(editor.rangeA ?? 0, editor.rangeB ?? Infinity),
    hi: Math.max(editor.rangeA ?? 0, editor.rangeB ?? Infinity),
  };
}

/** Put a generated map into the editor: replace everything, or only the notes inside the range. */
function applyGenerated(gen: Beatmap, keys: number, keepTiming: boolean, label: string): boolean {
  const range = mapRange();
  const curKeys = getKeys(editor.map);
  const next = cloneBeatmap(editor.map);

  if (range) {
    if (keys !== curKeys) { status(`Range auto-map needs the same key count as the map (${curKeys}K).`); return false; }
    const { lo, hi } = range;
    // local merge on the chart's own timing: nothing outside the range moves, no chart-wide cleanup
    const r = mergeRange(editor.map, gen, lo, hi, editor.divisor >= 2 ? editor.divisor : 4);
    const kept = r.dropped || r.shortened ? `; ${r.dropped} new notes left out and ${r.shortened} holds shortened to keep the notes around them` : '';
    editor.commit(r.map, `${label} ${fmtTime(lo)}–${Number.isFinite(hi) ? fmtTime(hi) : 'end'}: ${r.removed} notes replaced by ${r.added}${kept}.`);
    return true;
  }

  if (editor.map.notes.length && !confirm(`Replace all ${editor.map.notes.length} notes with the generated ${keys}K chart? (Ctrl+Z to undo)`)) return false;
  next.difficulty = new Map(gen.difficulty);
  next.notes = gen.notes.map((n) => ({ ...n }));
  // the generator's own timing replaces the red lines; SV (green) lines stay
  if (!keepTiming) next.timingPoints = withRedLinesOf(next, gen);
  if (keys !== curKeys) {
    const v = next.metadata.get('Version') ?? '';
    next.metadata.set('Version', /\b\d+K\b/i.test(v) ? v.replace(/\b\d+K\b/i, `${keys}K`) : gen.metadata.get('Version')!);
    editor.layout = defaultLayout(keys);
  }
  if (audio.fileName) next.general.set('AudioFilename', audio.fileName);
  const tags = new Set([...(next.metadata.get('Tags') ?? '').split(/\s+/), ...(gen.metadata.get('Tags') ?? '').split(/\s+/)].filter(Boolean));
  next.metadata.set('Tags', [...tags].join(' '));
  const s = T.stats(next);
  editor.commit(next, `${label} ${keys}K: ${s.notes} notes (${s.lns} LN), ${s.mainBpm} BPM, avg ${s.avgNps.toFixed(1)} NPS. Edit it by hand from here.`);
  return true;
}

// ------------------------------------------------------------------ AI engine (Mapperatorinator via the local server)

const API_HEADERS = { 'x-maniamap': '1', 'content-type': 'application/json' };
let aiJobId: string | null = null;

for (const d of MANIA_DESCRIPTORS) {
  const l = document.createElement('label');
  l.title = d.group;
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.value = d.tag;
  l.append(box, d.tag);
  $('ai-tags').append(l);
}
for (const id of ['ai-ln', 'ai-cfg']) {
  const i = $<HTMLInputElement>(id);
  const show = () => { (i.nextElementSibling as HTMLElement).textContent = Number(i.value).toFixed(2); };
  i.addEventListener('input', show);
  show();
}

async function checkAi(): Promise<boolean> {
  const out = $('ai-avail');
  try {
    const r = await fetch('api/ai/status', { headers: API_HEADERS });
    if (!r.ok) throw new Error(String(r.status));
    const s = await r.json();
    out.textContent = s.available ? `Mapperatorinator ready (${s.dir}).` : s.problem;
    // LoRAs trained with `maniamap lora-train`
    const sel = $<HTMLSelectElement>('ai-lora');
    const keep = sel.value;
    sel.length = 1;
    for (const l of (s.loras ?? []) as { name: string; info: { beatmaps?: number; keys?: number[] } }[]) {
      const k = l.info.keys?.length ? ` · ${l.info.keys.join('/')}K` : '';
      sel.add(new Option(`${l.name}${k}${l.info.beatmaps ? ` · ${l.info.beatmaps} maps` : ''}`, l.name));
    }
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : '';
    return !!s.available;
  } catch {
    out.textContent = 'The AI engine needs the local server: start the editor with "maniamap editor".';
    return false;
  }
}

$$('#am-engine button').forEach((b) => b.addEventListener('click', () => {
  engine = b.dataset.engine as typeof engine;
  $$('#am-engine button').forEach((x) => x.classList.toggle('on', x === b));
  $('am-builtin').hidden = engine !== 'builtin';
  $('am-ai').hidden = engine !== 'ai';
  $('am-engine-help').textContent = engine === 'ai'
    ? 'Mapperatorinator (OliBomby, MIT) is an AI trained on ranked maps. It runs on your computer through "maniamap editor"; on a CPU a 1-minute song takes a few minutes. Always disclose AI use when you share a map.'
    : 'Creates notes from the loaded audio using onset detection, beat-grid snapping, pitch-to-column mapping and pattern rules. Works for any key count.';
  if (engine === 'ai') void checkAi();
}));

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

async function runAiMap() {
  if (aiJobId) return;
  if (!audio.bytes) { status('Load an audio file first.'); return; }
  const keys = Number($<HTMLInputElement>('am-keys').value);
  if (!(keys >= 1 && keys <= 18)) { status('Keys must be 1..18'); return; }
  if (!(await checkAi())) { status($('ai-avail').textContent ?? 'AI engine not available'); return; }
  const red = redLines(editor.map)[0];
  const useTiming = $<HTMLInputElement>('ai-timing').checked && !!red;
  const tags = $$('#ai-tags input').filter((i) => (i as HTMLInputElement).checked).map((i) => (i as HTMLInputElement).value);
  const range = mapRange();
  const seedV = $<HTMLInputElement>('ai-seed').value;
  const body = {
    audioBase64: toBase64(audio.bytes), audioName: audio.fileName || 'audio.mp3', keys,
    stars: Number($<HTMLInputElement>('ai-stars').value), fit: $<HTMLInputElement>('ai-fit').checked, ln: Number($<HTMLInputElement>('ai-ln').value), sv: 0,
    tags, year: Number($<HTMLInputElement>('ai-year').value), cfg: tags.length ? Number($<HTMLInputElement>('ai-cfg').value) : 1,
    seed: seedV ? Number(seedV) : undefined, device: $<HTMLSelectElement>('ai-device').value,
    lora: $<HTMLSelectElement>('ai-lora').value || undefined,
    timingOsu: useTiming ? writeOsu(editor.map) : undefined,
    start: range ? range.lo : undefined,
    end: range && Number.isFinite(range.hi) ? range.hi : undefined,
    title: editor.map.metadata.get('Title'), artist: editor.map.metadata.get('Artist'),
  };
  const r = await fetch('api/ai/jobs', { method: 'POST', headers: API_HEADERS, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) { status(`AI: ${j.error}`); return; }
  aiJobId = j.id;
  $('ai-cancel').hidden = false;
  $<HTMLButtonElement>('am-run').disabled = true;
  $('ai-progress').hidden = false;
  $('ai-check').innerHTML = '';
  status(`AI generating ${keys}K${tags.length ? ` (${tags.join(', ')})` : ''}…`);
  const poll = async () => {
    if (!aiJobId) return;
    let s;
    try { s = await (await fetch(`api/ai/jobs/${aiJobId}`, { headers: API_HEADERS })).json(); } catch { setTimeout(poll, 2000); return; }
    $('ai-progress').textContent = `${s.seconds}s\n${(s.log ?? []).slice(-8).join('\n')}`;
    $('am-status').textContent = s.state === 'running' ? `${s.seconds}s…` : '';
    if (s.state === 'running') { setTimeout(poll, 1500); return; }
    aiJobId = null;
    $('ai-cancel').hidden = true;
    $<HTMLButtonElement>('am-run').disabled = false;
    if (s.state !== 'done') { status(`AI ${s.state}: ${(s.error ?? '').split('\n')[0]}`); return; }
    const gen = parseOsu(s.osu);
    const starNote = s.stars !== undefined ? ` ${Number(s.stars).toFixed(2)}★${s.fitFrom !== undefined ? ` (adjusted from ${Number(s.fitFrom).toFixed(2)}★)` : ''}` : '';
    if (applyGenerated(gen, keys, useTiming, `AI-mapped${starNote}`)) {
      const check = $('ai-check');
      check.innerHTML = '';
      for (const c of (s.styleCheck ?? []) as { tag: string; matched: boolean; score?: number; judgedOn?: 'rhythm' }[]) {
        const d = document.createElement('div');
        d.className = `tag ${c.matched ? 'ok' : 'miss'}`;
        d.innerHTML = `<code></code><span class="score">${c.score !== undefined ? c.score.toFixed(2) : ''}</span><span class="why">${c.matched ? 'found in the generated map' : c.judgedOn === 'rhythm' ? 'not clearly found: judged on rhythm variety, which forced patterns keep from the AI' : 'not clearly found: try a higher style strength or another seed'}</span>`;
        d.querySelector('code')!.textContent = c.tag;
        check.append(d);
      }
      $('ai-progress').hidden = true;
    }
  };
  setTimeout(poll, 1000);
}

$('ai-cancel').addEventListener('click', async () => {
  if (!aiJobId) return;
  await fetch(`api/ai/jobs/${aiJobId}`, { method: 'DELETE', headers: API_HEADERS }).catch(() => undefined);
});

// ------------------------------------------------------------------ check panel

function renderCheck() {
  const s = T.stats(editor.map);
  $('stats').textContent = [
    `${s.keys}K  ·  ${s.mainBpm} BPM  ·  OD ${editor.map.difficulty.get('OverallDifficulty')}  ·  HP ${editor.map.difficulty.get('HPDrainRate')}`,
    `notes ${s.notes}   rice ${s.rice}   LN ${s.lns} (${s.lnPercent.toFixed(1)}%)`,
    `length ${fmtTime(s.lastTime)}   drain ${s.drainSeconds.toFixed(0)}s`,
    `NPS avg ${s.avgNps.toFixed(2)}   peak ${s.peakNps}`,
    ...(s.notes ? [(() => {
      const msd = computeMsd(editor.map);
      const topSkills = (Object.entries(msd.skillsets) as [string, number][]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ');
      return `stars ${msd.xxySr.toFixed(2)} (XXY SR)  ~ ${rebirthToOfficial(msd.xxySr, s.lnPercent / 100).toFixed(2)} osu!  ·  ${msd.overall.toFixed(1)} MSD (${topSkills})`;
    })()] : []),
    `jacks ${s.jacks}`,
    `per column  ${s.columnCounts.join(' · ')}`,
    `chords      ${s.chordSizes.map((c, i) => (c ? `${i + 1}:${c}` : '')).filter(Boolean).join('  ')}`,
  ].join('\n');
  const list = $('issues');
  list.innerHTML = '';
  const issues = T.validate(editor.map);
  if (!issues.length) list.innerHTML = '<div class="muted">No problems found.</div>';
  for (const i of issues.slice(0, 500)) {
    const d = document.createElement('div');
    d.className = `item ${i.severity}`;
    d.innerHTML = `${icon(i.severity === 'error' ? 'alert' : 'info', { cls: 'ic-inline sev' })}<span>${fmtTime(i.time)}</span><span class="muted">${i.column !== undefined ? `col ${i.column + 1}` : ''}</span><span class="grow">${i.message}</span>`;
    d.addEventListener('click', () => {
      editor.seek(i.time);
      editor.selected = new Set(editor.map.notes.filter((n) => n.time === i.time && (i.column === undefined || n.column === i.column)));
    });
    list.append(d);
  }
}
$('check-run').addEventListener('click', () => { renderCheck(); runModCheck(); });

let lastModReport: ModAuditReport | null = null;
function runModCheck() {
  const rep = auditChartMod(
    editor.map,
    audio.samples ? { pcm: audio.samples, rate: AudioPlayer.ANALYSIS_RATE } : null,
  );
  lastModReport = rep;
  const parts = [
    `Mod score ${rep.modScore.toFixed(1)}/100`,
    rep.syncScore !== null ? `Beat-sync ${rep.syncScore.toFixed(1)}/100` : 'open audio for ghost-note & missed-accent checks',
    `${rep.issues.length} item${rep.issues.length === 1 ? '' : 's'} (${rep.fixableCount} surgically fixable)`,
  ];
  $('mod-summary').textContent = parts.join(' · ');
  const fixAll = $('mod-fix-all');
  const safeCount = rep.issues.filter((i) => i.fix && i.fix.action !== 'add-note').length;
  fixAll.hidden = safeCount === 0;
  fixAll.textContent = `Fix safe issues (${safeCount})`;
  const box = $('mod-issues');
  box.replaceChildren();
  if (!rep.issues.length) {
    box.innerHTML = '<div class="muted">No modding or beat-sync issues found.</div>';
    renderSectionAudit();
    return;
  }
  for (const it of rep.issues.slice(0, 120)) {
    const row = document.createElement('div');
    row.className = `item mod-item ${it.severity}`;
    const t = document.createElement('span'); t.textContent = fmtTime(it.timeMs);
    const msg = document.createElement('span'); msg.className = 'grow'; msg.textContent = it.message;
    const sev = document.createElement('span'); sev.className = 'sev'; sev.innerHTML = icon(it.severity === 'suggestion' ? 'info' : 'alert', { cls: 'ic-inline' });
    row.append(sev, t, msg);
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      editor.seek(it.timeMs);
    });
    if (it.fix) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mod-fix-btn';
      btn.textContent = it.fix.action === 'add-note' ? '+ Add' : it.fix.action === 'delete-note' ? 'Delete' : 'Fix';
      btn.title = 'Apply surgical single-note edit (Ctrl+Z undoes)';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fixed = applySurgicalModFix(editor.map, it);
        editor.commit(fixed, `Mod fix (${it.kind}) at ${fmtTime(it.timeMs)}`);
        runModCheck();
      });
      row.append(btn);
    }
    box.append(row);
  }
  renderSectionAudit();
}
function renderSectionAudit() {
  const wrap = $('sec-audit-wrap');
  if (!wrap) return;
  if (!audio.samples) { wrap.hidden = true; return; }
  refreshEditorAudioIntel();
  if (!edAudioProfile) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const red = editor.map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const bpm = red ? 60000 / red.beatLength : 140;
  const audit = auditSectionContrast(editor.map, edAudioProfile.profile, { bpm, keys: getKeys(editor.map) });
  const c = audit.ceiling;
  $('sec-audit-summary').textContent = audit.contrastOk
    ? `${c.genre} · Natural ceiling ≤ ${c.recommendedMaxSr.toFixed(2)}★ (${c.recommendedMaxMsd.toFixed(1)} MSD) · Section contrast looks balanced.`
    : `${c.genre} · Natural ceiling ≤ ${c.recommendedMaxSr.toFixed(2)}★ (${c.recommendedMaxMsd.toFixed(1)} MSD) · ${audit.overmappedCount} over-stuffed section${audit.overmappedCount === 1 ? '' : 's'}${audit.flatContrast ? ' (flat Calm/Climax contrast)' : ''}.`;
  const trimBtn = $<HTMLButtonElement>('mod-trim-overmap');
  trimBtn.hidden = audit.contrastOk;
  const list = $('sec-audit-list');
  list.replaceChildren();
  for (const r of audit.rows) {
    const row = document.createElement('div');
    row.className = `item sec-audit-row ${r.overmapped ? 'warn' : ''}`;
    const t = document.createElement('span'); t.textContent = fmtTime(r.t0);
    const txt = document.createElement('span'); txt.className = 'grow';
    txt.textContent = `${r.label} · ${r.actualNps.toFixed(1)}/${r.maxNps.toFixed(1)} NPS · chord ${r.actualMaxChord}/${r.maxChordSize}`;
    const b = document.createElement('span');
    b.className = `sec-audit-badge ${r.overmapped ? 'over' : 'ok'}`;
    b.textContent = r.status === 'ok' ? 'OK' : r.status === 'flat-contrast' ? 'FLAT' : r.status === 'over-chord' ? 'CHORD' : 'OVER';
    row.append(t, txt, b);
    row.addEventListener('click', () => editor.seek(r.t0));
    list.append(row);
  }
}
$('mod-run').addEventListener('click', runModCheck);
$('mod-fix-all').addEventListener('click', () => {
  if (!lastModReport) return;
  const { map: fixed, applied } = applySafeModFixes(editor.map, lastModReport.issues);
  if (!applied) { status('No safe surgical fixes to apply.'); return; }
  editor.commit(fixed, `Applied ${applied} surgical mod fixes`);
  runModCheck();
});
$('mod-trim-overmap').addEventListener('click', () => {
  if (!audio.samples) return;
  refreshEditorAudioIntel();
  if (!edAudioProfile) return;
  const red = editor.map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const bpm = red ? 60000 / red.beatLength : 140;
  const res = enforceSectionCeilings(editor.map, edAudioProfile.profile, { bpm, keys: getKeys(editor.map), respectCeiling: true });
  if (!res.trimmedNotes) { status('Sections are already within their natural ceilings.'); return; }
  editor.commit(res.map, `Trimmed ${res.trimmedNotes} over-stuffed notes across sections`);
  renderCheck();
  runModCheck();
  status(`Anti-overmap trimmed ${res.trimmedNotes} notes (${res.trimmedChords} chord bloat, ${res.thinnedQuietRows} quiet filler) — Ctrl+Z undoes.`);
});

// ------------------------------------------------------------------ editor multi-directional audio intelligence
let edAudioProfile: { key: string; profile: AudioProfile; ceiling: SongCeilingProfile } | null = null;
function refreshEditorAudioIntel() {
  const box = $('ed-audio-intel');
  const empty = $('ed-audio-empty');
  if (!audio.samples) {
    box.hidden = true;
    empty.hidden = false;
    edAudioProfile = null;
    return;
  }
  const red = editor.map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const bpm = red ? Math.round((60000 / red.beatLength) * 10) / 10 : 140;
  const keys = getKeys(editor.map);
  const key = `${audioKey()}:${keys}:${bpm}`;
  if (!edAudioProfile || edAudioProfile.key !== key) {
    const profile = analyzeAudioProfile(audio.samples, AudioPlayer.ANALYSIS_RATE, {
      left: audio.stereo?.[0],
      right: audio.stereo?.[1],
      bpm: red ? 60000 / red.beatLength : undefined,
      offset: red ? red.time : undefined,
    });
    const ceiling = estimateSongCeiling(profile, bpm, keys);
    edAudioProfile = { key, profile, ceiling };
    renderAudioChips($('ed-audio-chips'), profile, ceiling);
    renderAudioSections($('ed-audio-secs'), profile, (ms) => editor.seek(ms), ceiling);
    const cv = $<HTMLCanvasElement>('ed-audio-canvas');
    bindAudioDashboardSeek(cv, () => audio.durationMs || profile.durationMs, (ms) => editor.seek(ms));
  }
  box.hidden = false;
  empty.hidden = true;
  drawAudioDashboard($<HTMLCanvasElement>('ed-audio-canvas'), edAudioProfile.profile, audio.now(), edAudioProfile.ceiling);
}
// Keep editor audio intelligence playhead synced smoothly while Sources panel is visible
setInterval(() => {
  if (!editor.active || !edAudioProfile) return;
  const sec = $('ed-audio-intel').closest('section');
  if (sec && !sec.hidden) {
    drawAudioDashboard($<HTMLCanvasElement>('ed-audio-canvas'), edAudioProfile.profile, audio.now(), edAudioProfile.ceiling);
  }
}, 120);

// ------------------------------------------------------------------ patterns panel

const ALL_TYPES = Object.keys(PATTERN_INFO) as PatternType[];
for (const t of ALL_TYPES) {
  $<HTMLSelectElement>('pat-type').add(new Option(PATTERN_INFO[t].name, t));
  $<HTMLSelectElement>('pat-filter').add(new Option(PATTERN_INFO[t].name, t));
}

let patternTimer = 0;
const BIG_MAP = 15000;
let bigMapNotified = false;
/** the map changed without a new analysis: drop the feel overlay rather than show numbers for an older map */
function staleFeel() {
  if (!editor.feel) return;
  editor.feel = null;
  $('feel-ed-score').textContent = 'out of date: press Analyse';
  $('feel-ed-score').style.color = '';
}
function schedulePatterns() {
  if (!$<HTMLInputElement>('pat-auto').checked) { staleFeel(); return; }
  // big maps: analysing on every edit would make editing stutter, so switch it off once
  if (editor.map.notes.length > BIG_MAP) {
    if (!bigMapNotified) {
      bigMapNotified = true;
      $<HTMLInputElement>('pat-auto').checked = false;
      status(`Large map (${editor.map.notes.length} notes): pattern analysis now runs only when you press Analyse.`);
    }
    staleFeel();
    return;
  }
  clearTimeout(patternTimer);
  patternTimer = window.setTimeout(runPatterns, 400);
}

function esc(s: string) { return s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`); }

function runPatterns() {
  const r = classifyPatterns(editor.map);
  editor.patterns = r;
  $('pat-summary').textContent = r.sections.length
    ? `${r.keys}K · ${r.sections.length} sections · ${summarize(r, 3)}`
    : 'No notes to analyse.';

  const slotName = { RC: 'Rice', LN: 'LN', HB: 'Hybrid', SV: 'SV' }[r.slot];
  $('pat-category').innerHTML = r.sections.length
    ? `${esc(r.category)}<span class="slot" title="tournament slot by rules">${slotName}</span>` : '';
  const tags = $('pat-tags');
  tags.innerHTML = r.suggestedTags.length ? '' : '<div class="muted">No tags fit strongly.</div>';
  for (const t of r.suggestedTags) {
    const d = document.createElement('div');
    d.className = 'tag';
    d.innerHTML = `<code>${esc(t.tag)}</code><span class="score">${t.score !== undefined ? t.score.toFixed(2) : ''}</span><span class="why">${esc(t.reason)}</span>`;
    tags.append(d);
  }

  const bars = $('pat-bars');
  bars.innerHTML = r.dominant.length ? barsSvg(r.dominant.map((t) => {
    const info = PATTERN_INFO[t];
    const pct = (r.byTime[t] ?? 0) * 100;
    return { label: info.name, value: pct, max: 100, color: info.color, display: `${pct.toFixed(1)}%`, title: `${info.description} — ${((r.byNotes[t] ?? 0) * 100).toFixed(1)}% of notes` };
  }), { width: 300, labelW: 104, valueW: 44, label: 'Pattern share of the chart' }) : '';
  $('pat-groups').innerHTML = Object.entries(r.byGroup)
    .sort((a, b) => b[1]! - a[1]!)
    .map(([g, v]) => `<span class="chip">${g} ${Math.round(v! * 100)}%</span>`).join('');

  renderPatternList();
  renderEditorFeel();
}

/** read-only Feel-Scoring of the whole map, shown in the Patterns panel and on the editor overview */
function renderEditorFeel() {
  const f = editor.map.notes.length ? feelSummary(editor.map, { maxHotspots: 12 }) : null;
  editor.feel = f;
  const score = $('feel-ed-score');
  if (!f) {
    editor.kinematics = null;
    score.textContent = '';
    $('feel-ed-strip').replaceChildren();
    $('feel-ed-subs').innerHTML = '';
    $('feel-ed-spots').replaceChildren();
    $('align-ed-row').textContent = 'Ranked / Tourney alignment';
    $('align-ed-dims').innerHTML = '';
    $('kin-ed-row').textContent = 'Hand kinematics & flow';
    $('kin-ed-spots').replaceChildren();
    return;
  }
  score.textContent = `${f.score.toFixed(1)} / 100 · ${f.band}`;
  score.style.color = feelColor(f.score);
  $('feel-ed-strip').replaceChildren(...f.windows.map((w) => {
    const s = document.createElement('span');
    s.style.background = feelColor(w.score);
    s.style.flex = String(Math.max(1, w.t1 - w.t0));
    s.title = `${fmtTime(w.t0)}–${fmtTime(w.t1)}: ${w.score.toFixed(0)}`;
    s.addEventListener('click', () => editor.seek(w.t0));
    return s;
  }));
  const ss = f.subScores;
  const subs = [['flow', ss.flow], ['jack comfort', ss.jackComfort], ['hand balance', ss.handBalance], ['LN independence', ss.lnIndependence], ['rhythm fit', ss.rhythmicCoherence], ['peak comfort', ss.peakComfort]] as const;
  $('feel-ed-subs').innerHTML = subs.map(([k, v]) => `<span class="chip ${v >= 55 ? 'ok' : 'warn'}">${icon(v >= 55 ? 'check' : 'alert', { cls: 'ic-inline' })}${k} ${v.toFixed(0)}</span>`).join('');
  const radar = document.getElementById('feel-ed-radar');
  if (radar) radar.innerHTML = radarSvg(subs.map(([k, v]) => ({ label: k.split(' ')[0].replace(/^./, (c) => c.toUpperCase()), value: v, title: `${k} ${v.toFixed(0)}` })), { max: 100, size: 190, label: 'Feel sub-scores (0–100)' });
  $('feel-ed-spots').replaceChildren(...f.hotspots.map((h) => {
    const b = document.createElement('button');
    const dot = document.createElement('i'); dot.style.background = feelColor(100 * (1 - Math.min(1, h.severity)));
    const t = document.createElement('b'); t.textContent = fmtTime(h.timeMs);
    const d = document.createElement('span'); d.textContent = `${HOTSPOT_LABEL[h.kind]} · ${h.detail}`;
    b.append(dot, t, d);
    b.title = 'Jump to this spot';
    b.addEventListener('click', () => editor.seek(h.timeMs));
    return b;
  }));
  const al = evaluateTourneyAlignment(editor.map);
  const ad = al.dimensions;
  $('align-ed-row').textContent = `Ranked / Tourney: ${al.alignmentScore.toFixed(1)} / 100 · ${al.band} (dist sim ${al.rankedSimilarity.toFixed(0)}%)`;
  $('align-ed-dims').innerHTML = ([['motif', ad.motifConsistency], ['readability', ad.visualReadability], ['contrast', ad.dynamicContrast], ['grammar', ad.patternGrammar]] as const)
    .map(([k, v]) => `<span class="chip">${k} ${v.toFixed(0)}</span>`).join('');
  const kin = al.kinematics, gf = kin.geometricFlows, rs = kin.regimeShare;
  editor.kinematics = kin;
  $('kin-ed-row').textContent = `Kinematics: ${kin.kinematicsScore.toFixed(1)} / 100 · ${Math.round(rs.chord * 100)}/${Math.round(rs.slur * 100)}/${Math.round(rs.split * 100)}% · L${gf.linearCount}/P${gf.parabolicCount}/G${gf.logarithmicCount}/∥${gf.parallelCount} · anchors ${kin.hiddenAnchors.length}`;
  $('kin-ed-spots').replaceChildren(...kin.strainSpots.slice(0, 12).map((s) => {
    const b = document.createElement('button');
    const dot = document.createElement('i');
    dot.style.background = s.kind === 'hidden-anchor' ? '#f59e0b' : '#ff5f7e';
    const t = document.createElement('b'); t.textContent = fmtTime(s.timeMs);
    const d = document.createElement('span'); d.textContent = s.detail;
    b.append(dot, t, d);
    b.title = 'Jump to spot and highlight on lanes';
    b.addEventListener('click', () => {
      if (!editor.showKinematics) {
        editor.showKinematics = true;
        $<HTMLInputElement>('kin-ed-show').checked = true;
      }
      editor.seek(s.timeMs);
    });
    return b;
  }));
}

function renderPatternList() {
  const r = editor.patterns;
  const list = $('pat-list');
  list.innerHTML = '';
  if (!r) return;
  const min = Number($<HTMLInputElement>('pat-min').value) || 1;
  const filter = $<HTMLSelectElement>('pat-filter').value;
  const shown = r.sections.filter((s) => s.rows >= min && (!filter || s.type === filter));
  for (const s of shown.slice(0, 400)) {
    const info = PATTERN_INFO[s.type];
    const d = document.createElement('div');
    d.className = 'item pat';
    d.style.borderLeftColor = info.color;
    const t = describeTags(s);
    const extra = t ? ` · ${t}` : '';
    d.innerHTML = `<span>${fmtTime(s.start)}</span><span class="grow">${esc(info.name)} <span class="muted">${esc(s.speed)} · ${s.notes} notes · ${s.nps.toFixed(1)} nps${extra}</span></span>`;
    d.title = info.description;
    d.addEventListener('click', () => {
      editor.seek(s.start);
      editor.selected = new Set(r.rows.slice(s.firstRow, s.lastRow + 1).flatMap((row) => row.notes));
      status(`Selected ${editor.selected.size} notes: ${info.name} ${fmtTime(s.start)}–${fmtTime(s.end)}`);
    });
    list.append(d);
  }
  if (!shown.length) list.innerHTML = '<div class="muted">No sections match.</div>';
}

$('pat-run').addEventListener('click', runPatterns);
$('pat-min').addEventListener('input', renderPatternList);
$('pat-filter').addEventListener('change', renderPatternList);
$<HTMLInputElement>('pat-lane').addEventListener('change', (e) => { editor.showPatterns = (e.target as HTMLInputElement).checked; });
$<HTMLInputElement>('feel-ed-show').addEventListener('change', (e) => { editor.showFeel = (e.target as HTMLInputElement).checked; });
$<HTMLInputElement>('kin-ed-show').addEventListener('change', (e) => { editor.showKinematics = (e.target as HTMLInputElement).checked; });
$('pat-select').addEventListener('click', () => {
  const r = editor.patterns ?? classifyPatterns(editor.map);
  const t = $<HTMLSelectElement>('pat-type').value as PatternType;
  editor.selected = new Set(notesOfType(r, t));
  status(`Selected ${editor.selected.size} notes in ${PATTERN_INFO[t].name} sections`);
});

// ------------------------------------------------------------------ help panel

$<HTMLInputElement>('layout').addEventListener('change', (e) => {
  const v = (e.target as HTMLInputElement).value.toLowerCase();
  if (v.length !== editor.keys) { status(`Layout needs exactly ${editor.keys} characters`); return; }
  editor.layout = v;
  status(`Live-mapping keys: ${v}`);
});
$('layout-reset').addEventListener('click', () => { editor.layout = defaultLayout(editor.keys); refreshUI(); });

// ------------------------------------------------------------------ refresh

const phrasesPanel = initPhrasesPanel({
  editor,
  getAnalysis,
  samples: () => (audio.samples ? { pcm: audio.samples, rate: AudioPlayer.ANALYSIS_RATE } : null),
  audioKey: () => audioKey(),
  status,
  fmtTime,
});

const sourcesPanel = initSourcesPanel({
  editor,
  samples: () => (audio.samples ? { pcm: audio.samples, rate: AudioPlayer.ANALYSIS_RATE } : null),
  decodeChannels: (bytes) => audio.decodeChannels(bytes),
  now: () => Math.round(audio.now()),
  durationMs: () => audio.durationMs,
  setRange: (lo, hi) => { editor.rangeA = Math.round(lo); editor.rangeB = Math.round(hi); renderRange(); },
  song: () => (audio.bytes ? { bytes: audio.bytes, name: audio.fileName || 'audio.mp3' } : null),
  listen: (bytes) => audio.listen(bytes),
  download: (name, data, type) => download(name, data, type),
  status,
  fmtTime,
});

const showTab = (tab: string) => { const b = document.querySelector<HTMLElement>(`#tabs button[data-tab="${tab}"]`); b?.click(); };
const compose = initCompose({
  editor, audio, getAnalysis, status, fmtTime,
  setRange: (lo, hi) => { editor.rangeA = Math.round(lo); editor.rangeB = Math.round(hi); renderRange(); },
  sources: sourcesPanel,
  showTab,
});
// ------------------------------------------------------------------ Analysis tab: the whole song analysis (read-only)
const analysisPanel = document.querySelector<HTMLElement>('section[data-panel="analysis"]')!;
const renderSongAnalysis = () => {
  if (analysisPanel.hidden || !editor.active) return;
  refreshEditorAudioIntel();
  const snap = compose.analysis.snapshot();
  const model = buildSongAnalysis({
    durationMs: audio.durationMs || edAudioProfile?.profile.durationMs || editor.lastNoteTime(),
    keys: getKeys(editor.map),
    timing: redLines(editor.map).map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })),
    profile: edAudioProfile?.profile ?? null,
    ceiling: edAudioProfile?.ceiling ?? null,
    structure: snap.sections,
    cues: snap.cues,
    onsets: snap.onsets,
    music: snap.music,
    annotations: sourcesPanel.parts(),
    notes: editor.map.notes,
  });
  $('an-body').innerHTML = songAnalysisHtml(model);
};
let analysisTimer = 0;
const scheduleSongAnalysis = () => { clearTimeout(analysisTimer); analysisTimer = window.setTimeout(renderSongAnalysis, 400); };
$('an-body').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-seek]');
  if (b) editor.seek(Number(b.dataset.seek));
});
$('an-run').addEventListener('click', async () => {
  if (!audio.samples) { $('an-status').textContent = 'Open the song\'s audio first.'; return; }
  const btn = $<HTMLButtonElement>('an-run');
  btn.disabled = true;
  const step = (t: string) => { $('an-status').textContent = t; };
  try {
    step('Song structure…');
    compose.analysis.findSections();
    renderSongAnalysis();
    step('Cues and drum breaks…');
    await compose.analysis.findCues();
    renderSongAnalysis();
    step('Onsets…');
    await compose.analysis.findSounds();
    renderSongAnalysis();
    step('Instruments…');
    await compose.analysis.findMusic();
    renderSongAnalysis();
    step('Done.');
  } catch (err) {
    step(`Stopped: ${(err as Error).message}`);
  } finally { btn.disabled = false; }
});
$$('#tabs button').forEach((b) => b.addEventListener('click', () => { if (b.dataset.tab === 'analysis') renderSongAnalysis(); }));
const prevOnChange = editor.onChange;
editor.onChange = () => { prevOnChange(); scheduleSongAnalysis(); };

const timingDesign = initTimingDesign({
  editor, audio, status, fmtTime,
  putFile: (name, bytes) => { oszFiles[name] = bytes; },
});

function refreshUI() {
  $$('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === editor.mode));
  $('live').classList.toggle('on', editor.live);
  $<HTMLSelectElement>('divisor').value = String(editor.divisor);
  renderZoom();
  $<HTMLInputElement>('layout').value = editor.layout;
  const k = getKeys(editor.map);
  $<HTMLInputElement>('am-keys').placeholder = String(k);
  if (!document.activeElement || document.activeElement.id !== 'am-keys') $<HTMLInputElement>('am-keys').value = String(k);
  if (document.activeElement?.closest('#meta-form, #diff-form') == null) renderSongForms();
  renderTiming();
  renderProposal();
  phrasesPanel.refresh();
  sourcesPanel.refresh();
  refreshEditorAudioIntel();
  compose.refresh();
  timingDesign.refresh();
  renderRange();
  if (!$('issues').closest('section')!.hidden) renderCheck();
}

refreshUI();
runPatterns();

// ------------------------------------------------------------------ views: Generate (studio), Editor, and Reference Library

const VIEW_KEY = 'maniamap.view';
type View = 'studio' | 'editor' | 'reference';
let refPanel: ReturnType<typeof initReferencePanel> | null = null;
function setView(v: View) {
  $('view-studio').hidden = v !== 'studio';
  $('view-editor').hidden = v !== 'editor';
  $('view-reference').hidden = v !== 'reference';
  editor.active = v === 'editor';
  $$('#appbar .viewtabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (v === 'reference' && refPanel) {
    refPanel.setKeys(getKeys(editor.map));
    refPanel.refresh();
  }
  try { localStorage.setItem(VIEW_KEY, v); } catch { /* storage unavailable */ }
}
$$('#appbar .viewtabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view as View)));

const studioApi = initStudio({
  audio,
  isVisible: () => !$('view-studio').hidden,
  openInEditor: (osu) => {
    const map = parseOsu(osu);
    oszFiles = {};
    currentOsuName = '';
    $<HTMLSelectElement>('diff-select').hidden = true;
    editor.load(map);
    editor.layout = defaultLayout(getKeys(map));
    setView('editor');
    refreshUI();
    status(`Opened the generated ${getKeys(map)}K chart (${map.notes.length} notes). Edit it by hand, then Export .osz.`);
  },
});

const applyReferenceToEditorSelection = (ref: PatternReference, adapt: AdaptOptions = {}) => {
  if (!editor.selected.size) {
    status('Select notes in Editor first to rearrange their lane flow.');
    return;
  }
  const selList = [...editor.selected];
  const arranged = applyArrangementToSelection(selList, ref, getKeys(editor.map), adapt);
  const next = cloneBeatmap(editor.map);
  const unselected = editor.map.notes.filter((n) => !editor.selected.has(n)).map((n) => ({ ...n }));
  next.notes = sortNotes([...unselected, ...arranged]);
  editor.commit(next, `rearranged selection with "${ref.name}"`);
  const placed = new Set(
    arranged
      .map((r) => next.notes.find((n) => n.time === r.time && n.column === r.column))
      .filter((x): x is NonNullable<typeof x> => !!x),
  );
  editor.selected = placed;
  setView('editor');
  refreshUI();
  status(`Rearranged ${arranged.length} selected note(s) using "${ref.name}" (exact rhythm timestamps preserved; Ctrl+Z to undo).`);
};

const insertReferenceInEditor = (ref: PatternReference, adapt: AdaptOptions = {}) => {
  const { next, inserted, startMs } = insertReferenceAtCursor(editor.map, ref, audio.now(), {
    ...adapt,
    divisor: editor.divisor,
  });
  editor.commit(next, `inserted "${ref.name}"`);
  editor.selected = new Set(
    inserted
      .map((r) => next.notes.find((n) => n.time === r.time && n.column === r.column))
      .filter((x): x is NonNullable<typeof x> => !!x),
  );
  setView('editor');
  editor.seek(startMs);
  refreshUI();
  status(`Inserted "${ref.name}" (${inserted.length} notes, ${getKeys(next)}K) at ${fmtTime(startMs)} (Ctrl+Z to undo).`);
};

refPanel = initReferencePanel({
  getEditorKeys: () => getKeys(editor.map),
  getEditorSelectionCount: () => editor.selected.size,
  onInsertInEditor: insertReferenceInEditor,
  onRearrangeSelection: applyReferenceToEditorSelection,
  onSaveSelectionFromEditor: async () => {
    if (!editor.selected.size) {
      status('Select 1–8 beats of notes in Editor first, then click Save selection.');
      return null;
    }
    const name = window.prompt('Name for this reference arrangement:', `${editor.map.metadata.get('Title') || 'Custom'} · ${getKeys(editor.map)}K`);
    if (name === null) return null;
    return extractReferenceFromNotes([...editor.selected], editor.map, { name: name.trim() || undefined });
  },
  onApplyToStudioSection: (ref) => {
    const ok = studioApi.applyPatternReference(ref);
    if (ok) setView('studio');
  },
  status,
});

// Editor Patterns tab -> Reference Library quick actions
$('ed-ref-open')?.addEventListener('click', () => setView('reference'));
$('ed-ref-save')?.addEventListener('click', async () => {
  if (!editor.selected.size) { status('Select 1–8 beats of notes in the editor first.'); return; }
  const name = window.prompt('Name for this reference arrangement:', `${editor.map.metadata.get('Title') || 'Custom'} · ${getKeys(editor.map)}K`);
  if (name === null) return;
  try {
    const ref = extractReferenceFromNotes([...editor.selected], editor.map, { name: name.trim() || undefined });
    await refPanel?.addUserRef(ref);
  } catch (err) {
    status(`Could not save reference: ${(err as Error).message}`);
  }
});
$('ed-ref-find')?.addEventListener('click', () => {
  const box = $('ed-ref-matches');
  if (!box || !refPanel) return;
  if (!editor.selected.size) {
    box.innerHTML = `<div class="muted small">Select at least 2 notes in the editor first to find matching canonical arrangements.</div>`;
    return;
  }
  const matches = findSimilarReferences([...editor.selected], editor.map, refPanel.getLibrary(), getKeys(editor.map), 4);
  if (!matches.length) {
    box.innerHTML = `<div class="muted small">No matches found.</div>`;
    return;
  }
  box.innerHTML = matches
    .map((m) => `
      <div class="ref-sim-row">
        <div class="ref-sim-info">
          <b>${m.ref.name}</b> <span class="mono small">${Math.round(m.score * 100)}%</span>
          <div class="muted small">${m.reason}</div>
        </div>
        <div class="ref-sim-btns">
          <button type="button" class="secondary tiny" data-sim-apply="${m.ref.id}">Apply flow</button>
          <button type="button" class="ghost tiny" data-sim-open="${m.ref.id}">Study</button>
        </div>
      </div>`)
    .join('');
});
$('ed-ref-matches')?.addEventListener('click', (e) => {
  const applyBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-sim-apply]');
  if (applyBtn?.dataset.simApply && refPanel) {
    const ref = refPanel.getLibrary().find((r) => r.id === applyBtn.dataset.simApply);
    if (ref) applyReferenceToEditorSelection(ref);
    return;
  }
  const openBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-sim-open]');
  if (openBtn?.dataset.simOpen && refPanel) {
    refPanel.openWithId(openBtn.dataset.simOpen);
    setView('reference');
  }
});

// Editor SV tab -> Section dynamics template driven by Audio Intelligence
$('sv-sec-apply')?.addEventListener('click', () => {
  const secs = edAudioProfile?.profile.sections;
  if (!secs?.length) {
    status('Open audio and let Audio Intelligence analyse sections first.');
    return;
  }
  const preset = ($<HTMLSelectElement>('sv-sec-preset')?.value || 'subtle-dynamics') as SectionSvPreset;
  const res = applySectionSvTemplate(editor.map, secs, preset);
  if (!res.added) { status('No sections available for SV template.'); return; }
  editor.commit(res.map, `SV section dynamics (${preset})`);
  refreshUI();
  status(`Applied "${preset}" SV curve (${res.added} green line(s) across ${secs.length} sections; Ctrl+Z to undo).`);
});

initArtSlot();

let startView: View = 'studio';
try {
  const saved = localStorage.getItem(VIEW_KEY);
  if (saved === 'editor' && restored) startView = 'editor';
  else if (saved === 'reference') startView = 'reference';
} catch { /* storage unavailable */ }
setView(
  location.hash === '#editor'
    ? 'editor'
    : location.hash === '#reference'
      ? 'reference'
      : location.hash === '#generate'
        ? 'studio'
        : startView,
);
