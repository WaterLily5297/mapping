/**
 * The Generate screen: song -> keys / target stars / style -> chart, with a live preview,
 * a report (difficulty graph, pattern mix, clean check) and mapset export.
 * Heavy work (analysis, generation, reports) runs in a worker.
 */
import type { AdvancedReport } from '../ai/advancedrun';
import type { PostprocessStepTrace } from '../ai/postprocess';
import { isNeutral, normalizeAdvanced, NEUTRAL_ADVANCED, type AiAdvancedSettings } from '../ai/advanced';
import { keyBasis } from './keybasis';
import { zipSync, unzipSync, strFromU8, strToU8 } from 'fflate';
import { parseOsu, createBeatmap, writeOsu, osuFileName, sortNotes, makeNote, type Note, type TimingPoint } from '../core/beatmap';
import { STYLES, placeColumns, type Style, type PlannedRow } from '../automap/patternize';
import type { StyleChoice } from '../automap/generate';
import { STEREO_WIDTH_AUTO } from '../automap/analysis';
import { referenceMappers, mapperName } from '../ai/mappers';
import { MANIA_DESCRIPTORS } from '../ai/descriptors';
import { MIX_SHAPES, SHAPE_INFO, type MixShape, type ShapeMix } from '../analysis/shapes';
import type { PatternReference } from '../analysis/patternlib';
import { rankedShapeDefault, normalizeMix, mixToAiTags } from './shapemix';
import { layoutsFor, type KeyLayout } from '../automap/generate';
import { SHAPE_MODEL } from '../automap/shapemodel';
import { defaultLora, aiDefaultsFor } from '../ai/defaults';
import { rng } from '../core/rng';
import { rebirthToOfficial } from '../tools/difficultyfit';
import { lnConvert } from '../tools/lnconvert';
import type { AudioPlayer } from './audio';
import { drawPlayfield } from './playfield';
import { starColor, starTextColor, starGradient, tierName } from './stars';
import type { Report, GenRequest, WorkerIn } from './worker';
import type { PartInput } from '../automap/musicmap';
import { INSTRUMENT_PARTS, instrumentName } from '../automap/instrumentparts';
import { separateSong, separationStatus } from './separationclient';
import { feelColor, HOTSPOT_LABEL } from '../analysis/feelsummary';
import { rebirthToMsd, msdToRebirth, type DifficultyScale } from '../analysis/msd';
import type { AudioProfile } from '../automap/audiofeatures';
import { estimateSongCeiling, type SongCeilingProfile } from '../automap/songceiling';
import { bindAudioDashboardSeek, drawAudioDashboard, renderAudioChips, renderAudioSections } from './audiopanel';
import { initSectionPanel, issuesHtml, type SectionPanelApi } from './sectionpanel';
import { resolveGenerationParams, type ParamIssue } from '../ai/resolve';
import { difficultyCurveSvg, radarSvg, barsSvg, targetVsActualSvg, handSplitSvg, emptyStateSvg, type TargetRow } from './svgviz';
import { setPlayState, starBadgeHtml, icon, setStarText } from './icons';
import { decorateStageChips } from './paramui';
import type { SectionSpec, SeamFixReport } from '../ai/sections';

export interface StudioDeps {
  audio: AudioPlayer;
  /** open a generated chart in the editor (switches view) */
  openInEditor: (osu: string) => void;
  /** whether the Generate view is visible */
  isVisible: () => boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const API_HEADERS = { 'x-maniamap': '1', 'content-type': 'application/json' };
const SKILL_COLORS: Record<string, string> = {
  Stream: '#4fc0ff', Jumpstream: '#7c8cff', Handstream: '#b46cff', Chordstream: '#ff6cd2', Jackspeed: '#ff9a5c',
  Chordjack: '#ff5c6c', Technical: '#4fffd5', LN: '#ffd25a', Slow: '#6b7489',
};
/** every key count the generator supports, 1K to 18K */
const KEY_CHIPS = Array.from({ length: 18 }, (_, i) => i + 1);

interface Result {
  report: Report; req: GenRequest; reached: boolean; notes: Note[]; engine: string; ai: boolean;
  /** asked-for style tags and whether the chart shows them */ tagCheck?: { tag: string; matched: boolean }[];
  /** AI Advanced Settings: what they did */ advanced?: AdvancedReport;
  /** settings that contradicted each other and how they were resolved */ issues?: ParamIssue[];
  /** the star fit was limited to keep most of the model's chart */ fitPartial?: boolean;
  /** step-by-step AI post-process audit */ postTrace?: PostprocessStepTrace[];
}

type Engine = 'builtin' | 'ai' | 'mug' | 'sound';

export function initStudio(deps: StudioDeps) {
  const { audio } = deps;
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  let nextId = 1;
  const pending = new Map<number, (v: any) => void>();
  worker.onmessage = (e) => { const p = pending.get(e.data.id); if (p) { pending.delete(e.data.id); p(e.data); } };
  const call = <R = any>(msg: Omit<WorkerIn, 'id'> & Record<string, unknown>, transfer: Transferable[] = []): Promise<R> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, (d) => (d.ok ? resolve(d) : reject(new Error(d.error))));
      worker.postMessage({ ...msg, id }, transfer);
    });

  const state = {
    keys: 4, stars: 3.5, style: 'auto' as StyleChoice, engine: 'builtin' as Engine,
    tempo: null as { bpm: number; offset: number } | null,
    songName: '', analysed: false,
    result: null as Result | null,
    mapset: [] as Result[],
    seed: 7,
    /** red lines from a dropped .osz; used instead of the detected BPM */
    timing: null as TimingPoint[] | null,
    /** state.timing came from tempo-change detection, not from an .osz */
    timingDetected: false,
    /** how panned the song's onsets are (0 = mono); decides 'auto' sound direction */
    stereoWidth: 0,
  };
  const renderDirectionHint = () => {
    const w = state.stereoWidth, sel = $<HTMLSelectElement>('st-direction').value;
    $('st-direction-hint').textContent = !w ? 'This song is mono: notes follow pitch.'
      : sel === 'auto' ? (w >= STEREO_WIDTH_AUTO ? `Panned mix (width ${w.toFixed(2)}): notes follow the stereo position.` : `Mostly centred mix (width ${w.toFixed(2)}): notes follow pitch. Pick "Stereo position" to follow the panning anyway.`)
      : '';
  };

  // ------------------------------------------------------------ toast + busy
  let toastTimer = 0;
  const toast = (msg: string, kind: 'info' | 'warn' = 'info') => {
    const t = $('st-toast');
    setStarText(t, msg);
    t.className = `toast ${kind}`;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { t.hidden = true; }, 4200);
  };
  const busy = (on: boolean, text = 'Generating…', sub = '') => {
    $('st-busy').hidden = !on;
    const cta = $<HTMLButtonElement>('st-generate');
    cta.classList.toggle('working', on);
    cta.querySelector('span')!.textContent = on ? text : 'Generate';
    if (on) cta.disabled = true; else cta.disabled = !state.analysed;
    $('st-busy-text').textContent = text;
    setStarText($('st-busy-sub'), sub);
  };

  // ------------------------------------------------------------ keys
  const keyBox = $('st-keys');
  for (const k of KEY_CHIPS) {
    const b = document.createElement('button');
    b.className = 'keychip';
    b.textContent = `${k}K`;
    b.dataset.k = String(k);
    b.addEventListener('click', () => { state.keys = k; renderKeys(); renderStyles(); refreshSongCeiling(); sectionPanel?.refreshPreview(); });
    keyBox.append(b);
  }
  const renderKeys = () => {
    keyBox.querySelectorAll<HTMLElement>('.keychip').forEach((b) => b.classList.toggle('on', Number(b.dataset.k) === state.keys));
    $('st-keys-hint').textContent = `${state.keys} column${state.keys === 1 ? '' : 's'}`;
    $('st-keys-basis').textContent = keyBasis(state.keys);
  };

  // ------------------------------------------------------------ stars
  const slider = $<HTMLInputElement>('st-stars');
  slider.style.setProperty('--track', starGradient(0.5, 12.5));
  const tiers = $('st-tiers');
  for (const [name, s] of [['Easy', 1.5], ['Normal', 2.3], ['Hard', 3.3], ['Insane', 4.6], ['Expert', 5.9], ['Expert+', 7.2]] as const) {
    const b = document.createElement('button');
    b.textContent = name;
    b.dataset.s = s.toFixed(1);
    b.style.setProperty('--c', starColor(s));
    b.addEventListener('click', () => { slider.value = String(s); renderStars(); });
    tiers.append(b);
  }
  const badge = (el: HTMLElement, s: number) => {
    el.innerHTML = starBadgeHtml(s);
    el.style.background = starColor(s);
    el.style.color = starTextColor(s);
  };
  let audioProfile: AudioProfile | null = null;
  let songCeiling: SongCeilingProfile | null = null;
  let songBreaks: { t0: number; t1: number }[] = [];
  let sectionPanel!: SectionPanelApi;
  let diffScale: DifficultyScale = 'xxy';
  const diffScaleSel = $<HTMLSelectElement>('st-diff-scale');
  const diffExact = $<HTMLInputElement>('st-diff-exact');
  const diffTolSel = $<HTMLSelectElement>('st-diff-tol');
  const allowOvermapEl = $<HTMLInputElement>('st-allow-overmap');
  const isRespectCeiling = () => !(allowOvermapEl?.checked);
  const renderCeilingBar = () => {
    const bar = $('st-ceiling-bar');
    if (!bar) return;
    if (!songCeiling) { bar.hidden = true; return; }
    bar.hidden = false;
    const allowOver = !isRespectCeiling();
    const over = state.stars - songCeiling.recommendedMaxSr;
    const isOver = over > 0.25 && !allowOver;
    bar.classList.toggle('warn', isOver);
    setStarText($('st-ceiling-text'), allowOver
      ? `Overmapping ON — ignoring ${songCeiling.genre} ceiling (≤ ${songCeiling.recommendedMaxSr.toFixed(2)}★)`
      : isOver
        ? `Above ${songCeiling.genre} ceiling (+${over.toFixed(2)}★) — ≤ ${songCeiling.recommendedMaxSr.toFixed(2)}★ (${songCeiling.recommendedMaxMsd.toFixed(1)} MSD)`
        : `${songCeiling.genre} · Natural ceiling ≤ ${songCeiling.recommendedMaxSr.toFixed(2)}★ (${songCeiling.recommendedMaxMsd.toFixed(1)} MSD)`);
    setStarText($('st-ceiling-sub'), allowOver
      ? `Unrestricted density & chords enabled to push toward ★ ${state.stars.toFixed(2)}.`
      : `${songCeiling.recommendedStyle} · ${songCeiling.arcSummary}`);
  };
  allowOvermapEl?.addEventListener('change', renderCeilingBar);
  const refreshSongCeiling = () => {
    if (!audioProfile) { songCeiling = null; renderCeilingBar(); return; }
    songCeiling = estimateSongCeiling(audioProfile, state.tempo?.bpm || 140, state.keys);
    renderAudioChips($('st-audio-chips'), audioProfile, songCeiling);
    renderAudioSections($('st-audio-secs'), audioProfile, (ms) => audio.seek(ms), songCeiling);
    drawAudioDashboard($<HTMLCanvasElement>('st-audio-canvas'), audioProfile, audio.now(), songCeiling);
    renderCeilingBar();
  };
  const renderStars = () => {
    state.stars = Number(slider.value);
    const msdVal = rebirthToMsd(state.stars);
    badge($('st-star-badge'), state.stars);
    slider.style.setProperty('--thumb', starColor(state.stars));
    if (document.activeElement !== diffExact) {
      diffExact.value = diffScale === 'msd' ? msdVal.toFixed(2) : state.stars.toFixed(2);
    }
    const tolSr = Number(diffTolSel.value) || 0.1;
    const tolLabel = diffScale === 'msd' ? `±${(tolSr * 4.6).toFixed(1)} MSD` : `±${tolSr.toFixed(2)}★`;
    setStarText($('st-stars-hint'), `${tierName(state.stars)} · XXY SR ${state.stars.toFixed(2)} (${tolLabel}) · ≈ ${rebirthToOfficial(state.stars).toFixed(1)}★ osu! · ≈ ${msdVal.toFixed(1)} MSD`);
    tiers.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.textContent === tierName(state.stars)));
    renderCeilingBar();
  };
  $('st-fit-ceiling').addEventListener('click', () => {
    if (!songCeiling) return;
    const snapped = Math.max(0.5, Math.min(12.5, Math.round(songCeiling.recommendedMaxSr * 20) / 20));
    slider.value = String(snapped);
    renderStars();
    updateCta();
    toast(`Fitted difficulty to ${songCeiling.genre} natural ceiling (★ ${snapped.toFixed(2)} / ${songCeiling.recommendedMaxMsd.toFixed(1)} MSD).`);
  });
  slider.addEventListener('input', renderStars);
  diffScaleSel.addEventListener('change', () => {
    diffScale = diffScaleSel.value === 'msd' ? 'msd' : 'xxy';
    diffExact.min = diffScale === 'msd' ? '2.5' : '0.5';
    diffExact.max = diffScale === 'msd' ? '60' : '12.5';
    diffExact.step = diffScale === 'msd' ? '0.25' : '0.05';
    renderStars();
  });
  diffExact.addEventListener('change', () => {
    const v = Number(diffExact.value);
    if (!Number.isFinite(v) || v <= 0) return;
    const sr = diffScale === 'msd' ? msdToRebirth(v) : v;
    slider.value = String(Math.max(0.5, Math.min(12.5, Math.round(sr * 20) / 20)));
    renderStars();
    updateCta();
  });
  diffTolSel.addEventListener('change', renderStars);

  // ------------------------------------------------------------ styles (cards with a live mini pattern)
  const styleBox = $('st-styles');
  const styleCanvases = new Map<StyleChoice, { canvas: HTMLCanvasElement; notes: Note[]; keys: number }>();
  const styleLabel = (k: StyleChoice) => (k === 'auto' ? 'Auto' : STYLES[k].label);
  for (const key of ['auto', ...Object.keys(STYLES)] as StyleChoice[]) {
    const def = key === 'auto'
      ? { label: 'Auto', description: 'Learned from ranked maps: picks a style per section' }
      : STYLES[key];
    const b = document.createElement('button');
    b.className = 'stylecard';
    b.dataset.style = key;
    const c = document.createElement('canvas');
    const label = document.createElement('div');
    label.className = 'sc-label';
    label.innerHTML = `<b></b><span></span>`;
    label.querySelector('b')!.textContent = def.label;
    label.querySelector('span')!.textContent = def.description;
    b.append(c, label);
    b.addEventListener('click', () => { state.style = key; renderStyles(); });
    styleBox.append(b);
    styleCanvases.set(key, { canvas: c, notes: [], keys: 0 });
  }
  const sampleNotes = (choice: StyleChoice, K: number): Note[] => {
    if (choice === 'auto') {
      // a medley: stream -> jumpstream -> chordjack -> balanced, as the auto style would switch
      const parts = (['stream', 'jumpstream', 'chordjack', 'balanced'] as Style[]).map((st, i) =>
        sampleNotes(st, K).filter((n) => n.time >= 1000 + i * 1600 && n.time < 1000 + (i + 1) * 1600));
      return sortNotes(parts.flat());
    }
    const style = choice;
    const beat = 400;
    const def = STYLES[style];
    const sizes: number[] = [];
    for (let i = 0; i < 64; i++) {
      const on = i % 4 === 0, half = i % 2 === 0;
      let s = 1;
      if (style === 'chordjack') s = on ? 3 : half ? 2 : (i % 4 === 3 ? 0 : 2);
      else if (style === 'jumpstream') s = on ? 2 : half && i % 8 === 6 ? 2 : 1;
      else if (style === 'tech') s = i % 8 < 4 ? (half ? 2 : 1) : 1;
      else if (style === 'stream') s = 1;
      else if (style === 'ln') s = half ? 1 : 0;
      else s = on ? 2 : (i % 16 > 11 ? 0 : 1);
      sizes.push(Math.max(0, Math.min(K, s)));
    }
    const rows: PlannedRow[] = [];
    sizes.forEach((s, i) => { if (s) rows.push({ t: 1000 + i * beat / 4, size: s, centroid: 0.5 + 0.35 * Math.sin(i / 5), beatFrac: (i % 4) / 4, beatIndex: Math.floor(i / 4) }); });
    const cols = placeColumns(rows, { keys: K, beatLen: beat, style: def, pitchFollow: 0.3, rand: rng(K * 31 + style.length) });
    const m = createBeatmap({ keys: K, bpm: 150, offset: 1000 });
    m.notes = sortNotes(rows.flatMap((r, i) => cols[i].map((c) => makeNote(r.t, c))));
    if (def.ln) m.notes = lnConvert(m, { preset: 'full', seed: 3 }).notes;
    return m.notes;
  };
  const renderStyles = () => {
    styleBox.querySelectorAll<HTMLElement>('.stylecard').forEach((b) => b.classList.toggle('on', b.dataset.style === state.style));
    const K = Math.min(state.keys, 10);
    for (const [key, v] of styleCanvases) if (v.keys !== K) { v.notes = sampleNotes(key, K); v.keys = K; }
  };

  // ------------------------------------------------------------ advanced
  for (const id of ['st-ln', 'st-pitch']) {
    const i = $<HTMLInputElement>(id);
    const o = i.nextElementSibling as HTMLOutputElement;
    i.addEventListener('input', () => { o.value = Number(i.value).toFixed(2); });
  }
  // ------------------------------------------------------------ AI Advanced Settings (src/ai/advanced.ts)
  const ADV_KEY = 'maniamap.studio.aiadvanced.v1';
  const advRanges: [string, (s: AiAdvancedSettings) => number, (s: AiAdvancedSettings, v: number) => void, number][] = [
    ['st-adv-drums', (x) => x.instruments.drums, (x, v) => { x.instruments.drums = v; }, 1],
    ['st-adv-bass', (x) => x.instruments.bass, (x, v) => { x.instruments.bass = v; }, 1],
    ['st-adv-vocals', (x) => x.instruments.vocals, (x, v) => { x.instruments.vocals = v; }, 1],
    ['st-adv-melody', (x) => x.instruments.melody, (x, v) => { x.instruments.melody = v; }, 1],
    ['st-adv-onset', (x) => x.onsetPrecision, (x, v) => { x.onsetPrecision = v; }, 2],
    ['st-adv-timbre', (x) => x.timbreSensitivity, (x, v) => { x.timbreSensitivity = v; }, 2],
    ['st-adv-melodyf', (x) => x.melodyFollow, (x, v) => { x.melodyFollow = v; }, 2],
    ['st-adv-dir', (x) => x.soundDirection, (x, v) => { x.soundDirection = v; }, 2],
    ['st-adv-breaks', (x) => x.breakFollow, (x, v) => { x.breakFollow = v; }, 2],
    ['st-adv-chord', (x) => x.keystroke.chordWeight, (x, v) => { x.keystroke.chordWeight = v; }, 2],
    ['st-adv-jack', (x) => x.keystroke.jackTolerance, (x, v) => { x.keystroke.jackTolerance = v; }, 2],
    ['st-adv-hands', (x) => x.keystroke.handBalance, (x, v) => { x.keystroke.handBalance = v; }, 2],
    ['st-adv-expr', (x) => x.expressiveness, (x, v) => { x.expressiveness = v; }, 2],
  ];
  const advModel: [string, keyof AiAdvancedSettings['model']][] = [['st-adv-temp', 'temperature'], ['st-adv-topp', 'topP'], ['st-adv-cfg', 'cfgScale'], ['st-adv-tsb', 'timeshiftBias']];
  /** the panel's settings (patterns: the style card, pattern mix and style tags of this request, when forced) */
  const readAdvanced = (): AiAdvancedSettings => {
    const x = normalizeAdvanced(NEUTRAL_ADVANCED);
    for (const [id, , set] of advRanges) set(x, Number($<HTMLInputElement>(id).value));
    for (const [id, k] of advModel) { const v = $<HTMLInputElement>(id).value.trim(); if (v !== '') (x.model as Record<string, number>)[k] = Number(v); }
    if ($<HTMLInputElement>('st-adv-sections').checked) x.model.sectionWise = true;
    if ($<HTMLInputElement>('st-adv-force').checked) x.patterns = { force: true };
    return normalizeAdvanced(x);
  };
  const showAdvanced = (x: AiAdvancedSettings) => {
    for (const [id, get, , d] of advRanges) { const i = $<HTMLInputElement>(id); i.value = String(get(x)); (i.nextElementSibling as HTMLOutputElement).value = get(x).toFixed(d); }
    for (const [id, k] of advModel) $<HTMLInputElement>(id).value = x.model[k] !== undefined ? String(x.model[k]) : '';
    $<HTMLInputElement>('st-adv-sections').checked = !!x.model.sectionWise;
    $<HTMLInputElement>('st-adv-force').checked = x.patterns.force;
  };
  const advSummary = () => {
    const x = readAdvanced(), n = NEUTRAL_ADVANCED;
    const changed = advRanges.filter(([, get]) => get(x) !== get(n)).length + advModel.filter(([, k]) => x.model[k] !== undefined).length + (x.model.sectionWise ? 1 : 0) + (x.patterns.force ? 1 : 0);
    $('st-ai-adv-sum').textContent = isNeutral(x) ? 'neutral' : `${changed} changed`;
    try { localStorage.setItem(ADV_KEY, JSON.stringify(x)); } catch { /* storage unavailable */ }
  };
  try { const saved = localStorage.getItem(ADV_KEY); if (saved) showAdvanced(normalizeAdvanced(JSON.parse(saved))); } catch { /* storage unavailable */ }
  for (const [id, , , d] of advRanges) {
    const i = $<HTMLInputElement>(id);
    i.addEventListener('input', () => { (i.nextElementSibling as HTMLOutputElement).value = Number(i.value).toFixed(d); advSummary(); });
  }
  for (const id of [...advModel.map(([i]) => i), 'st-adv-sections', 'st-adv-force']) $(id).addEventListener('change', advSummary);
  $('st-adv-reset').addEventListener('click', () => { showAdvanced(normalizeAdvanced(NEUTRAL_ADVANCED)); advSummary(); });
  advSummary();
  // ------------------------------------------------------------ engine: the AI model when installed
  let aiReady = false;
  let mugReady = false;
  let preferredEngine: Engine | null = null;
  let installedLoras: string[] = [];
  let aiProblem = 'checking…';
  /** started by "maniamap editor" (the local server answers): setup and AI jobs are possible */
  let serverOk = true;
  const setEngine = (e: Engine) => {
    state.engine = e;
    if (e === 'mug' && state.keys !== 4) { state.keys = 4; renderKeys(); renderStyles(); toast('MuG Diffusion maps 4K only: switched to 4K.'); }
    document.querySelectorAll<HTMLElement>('#st-engine button').forEach((x) => x.classList.toggle('on', x.dataset.engine === e));
    document.querySelectorAll<HTMLElement>('.ai-only').forEach((x) => { x.hidden = e !== 'ai'; });
    const hint = $('st-engine-hint');
    hint.classList.toggle('warn', e === 'builtin');
    hint.textContent = e === 'ai'
      ? 'Mapperatorinator V32, the osu!mania model trained on ranked maps (OliBomby, MIT). On a CPU a 1-minute song takes a few minutes. Disclose AI use when you share a map.'
      : e === 'sound'
      ? 'Sound-driven: every note is a sound of the song, at its own time to the millisecond (no beat grid), in a lane that follows the sound: up in pitch or brightness moves right, down moves left, the same sound stays. Holds last as long as the sound does. Made for unusual music: odd meters, free rhythm, noise. Not trained on any chart.'
      : e === 'mug'
      ? 'MuG Diffusion (Keytoyze): a diffusion model for osu!mania 4K, steered by stars, style (stream / jumpstream / chordjack / tech) and LN amount. Its weights and the charts it makes are non-commercial; charts keep its AIMode tag.'
      : aiReady
        ? 'Quick rules: instant drafts from onset detection and pattern rules. Much lower quality than the AI model.'
        : 'Quick rules only: the AI mapper is not set up yet, so maps are drafts. Set it up below for real-quality charts.';
    $('st-engine-state').textContent = aiReady ? 'AI model installed' : 'AI model not installed';
    $('st-setup').hidden = aiReady || !serverOk;
    renderMappers();
    updateCta();
  };
  document.querySelectorAll<HTMLElement>('#st-engine button').forEach((b) => b.addEventListener('click', () => {
    const e = b.dataset.engine as Engine;
    if (e === 'ai' && !aiReady) { toast(`The AI model is not available: ${aiProblem}`, 'warn'); return; }
    setEngine(e);
  }));
  // MuG Diffusion is 4K only: picking other keys while it is selected goes back to the AI / rules
  keyBox.addEventListener('click', () => { if (state.engine === 'mug' && state.keys !== 4) setEngine(aiReady ? 'ai' : 'builtin'); });
  const mapperSel = $<HTMLSelectElement>('st-mapper');
  const renderMappers = () => {
    const keep = mapperSel.value;
    const list = referenceMappers(state.keys, rebirthToOfficial(state.stars), [], 12);
    mapperSel.innerHTML = `<option value="auto">Auto: ${list[0] ? `${list[0].name} (best ranked fit for ${state.keys}K ★${state.stars.toFixed(1)})` : 'no known mapper for these keys/stars'}</option><option value="">None</option>`
      + list.map((m) => `<option value="${m.id}">${m.name} · ${Object.entries(m.byKeys).map(([k, v]) => `${k}K ${v.min.toFixed(1)}–${v.max.toFixed(1)}★`).join(', ')}</option>`).join('');
    mapperSel.value = [...mapperSel.options].some((o) => o.value === keep) ? keep : 'auto';
  };
  const chosenMapper = (): number | undefined => {
    if (mapperSel.value === '') return undefined;
    if (mapperSel.value === 'auto') return referenceMappers(state.keys, rebirthToOfficial(state.stars))[0]?.id;
    return Number(mapperSel.value);
  };
  slider.addEventListener('input', () => renderMappers());
  // per-key defaults (model + reference mapper) until the player picks something by hand
  let touchedModel = false, touchedMapper = false;
  $('st-model').addEventListener('change', () => { touchedModel = true; });

  // ------------------------------------------------------------ AI style tags (the model's descriptors, as in Mapperatorinator)
  const TAGS_KEY = 'maniamap.studio.tags.v1';
  const tagState = new Map<string, 'want' | 'avoid'>();
  try {
    for (const [t, v] of Object.entries(JSON.parse(localStorage.getItem(TAGS_KEY) ?? '{}') as Record<string, string>)) {
      if ((v === 'want' || v === 'avoid') && MANIA_DESCRIPTORS.some((d) => d.tag === t)) tagState.set(t, v);
    }
  } catch { /* storage unavailable */ }
  const tagsOf = (v: 'want' | 'avoid') => [...tagState].filter(([, x]) => x === v).map(([t]) => t);
  const tagSummary = () => {
    const w = tagsOf('want').length, a = tagsOf('avoid').length;
    $('st-tags-sum').textContent = w || a ? [w ? `${w} asked` : '', a ? `${a} avoided` : ''].filter(Boolean).join(', ') : 'none';
  };
  const saveTags = () => { try { localStorage.setItem(TAGS_KEY, JSON.stringify(Object.fromEntries(tagState))); } catch { /* storage unavailable */ } tagSummary(); };
  const GROUP_NAMES: Record<string, string> = { Rice: 'Rice patterns', Skillset: 'Skillsets', Streams: 'Streams', Tech: 'Tech', LN: 'Long-note patterns', Hybrid: 'Hybrid', SV: 'Scroll speed (SV)', Expression: 'Expression', Other: 'Other' };
  {
    const host = $('st-tags');
    for (const g of [...new Set(MANIA_DESCRIPTORS.map((d) => d.group))]) {
      const box = document.createElement('div');
      box.className = 'tag-group';
      const label = document.createElement('b');
      label.textContent = GROUP_NAMES[g] ?? g;
      const chips = document.createElement('div');
      chips.className = 'tag-chips';
      for (const d of MANIA_DESCRIPTORS.filter((x) => x.group === g)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tag-chip';
        b.textContent = d.tag.split('/')[1];
        b.title = `${d.tag}: ${d.about}`;
        const show = () => { const st = tagState.get(d.tag) ?? 'off'; b.dataset.state = st; b.setAttribute('aria-label', `${d.tag}, ${st === 'want' ? 'asked for' : st === 'avoid' ? 'avoided' : 'off'}`); };
        b.addEventListener('click', () => {
          const st = tagState.get(d.tag);
          if (!st) tagState.set(d.tag, 'want'); else if (st === 'want') tagState.set(d.tag, 'avoid'); else tagState.delete(d.tag);
          show(); saveTags();
        });
        show();
        chips.append(b);
      }
      box.append(label, chips);
      host.append(box);
    }
    $('st-tags-clear').addEventListener('click', () => {
      tagState.clear();
      host.querySelectorAll<HTMLElement>('.tag-chip').forEach((b) => { b.dataset.state = 'off'; });
      saveTags();
    });
    tagSummary();
  }

  // ------------------------------------------------------------ pattern mix (shapes; Quick rules follows it, the AI gets the closest tags)
  const MIX_KEY = 'maniamap.studio.mix.v1';
  const mixState: { on: boolean; pristine: boolean; values: Record<MixShape, number> } = { on: false, pristine: true, values: Object.fromEntries(MIX_SHAPES.map((k) => [k, 0])) as Record<MixShape, number> };
  try {
    const saved = JSON.parse(localStorage.getItem(MIX_KEY) ?? 'null');
    if (saved && typeof saved === 'object') {
      mixState.on = !!saved.on; mixState.pristine = saved.pristine !== false;
      for (const k of MIX_SHAPES) if (Number.isFinite(saved.values?.[k])) mixState.values[k] = Math.max(0, Math.min(60, Number(saved.values[k])));
    }
  } catch { /* storage unavailable */ }
  const saveMix = () => { try { localStorage.setItem(MIX_KEY, JSON.stringify(mixState)); } catch { /* storage unavailable */ } };
  const mixRows = new Map<MixShape, { input: HTMLInputElement; out: HTMLOutputElement; tick: HTMLElement }>();
  {
    const host = $('st-mix');
    for (const k of MIX_SHAPES) {
      const row = document.createElement('label');
      row.className = 'mix-row';
      row.title = SHAPE_INFO[k].about;
      const name = document.createElement('span');
      name.textContent = SHAPE_INFO[k].name;
      const track = document.createElement('span');
      track.className = 'mix-track';
      const input = document.createElement('input');
      input.type = 'range'; input.min = '0'; input.max = '60'; input.step = '1'; input.id = `st-mix-${k}`;
      input.setAttribute('aria-label', `${SHAPE_INFO[k].name} share`);
      const tick = document.createElement('i');
      tick.className = 'mix-tick';
      track.append(input, tick);
      const out = document.createElement('output');
      input.addEventListener('input', () => { mixState.values[k] = Number(input.value); mixState.pristine = false; renderMix(); saveMix(); });
      row.append(name, track, out);
      host.append(row);
      mixRows.set(k, { input, out, tick });
    }
  }
  const mixDefault = () => rankedShapeDefault(state.keys, state.stars);
  const resetMix = () => {
    const d = mixDefault();
    if (d) for (const k of MIX_SHAPES) mixState.values[k] = Math.round(d.mix[k] * 100);
    mixState.pristine = true;
  };
  const renderMix = () => {
    const d = mixDefault();
    if (mixState.pristine) resetMix();
    const share = normalizeMix(mixState.values);
    for (const k of MIX_SHAPES) {
      const r = mixRows.get(k)!;
      r.input.value = String(mixState.values[k]);
      r.out.textContent = `${Math.round(share[k] * 100)}%`;
      // ranked charts' share, as a mark on the track
      r.tick.style.left = `${Math.min(100, ((d?.mix[k] ?? 0) * 100 / 60) * 100)}%`;
      r.tick.hidden = !d;
    }
    $<HTMLInputElement>('st-mix-on').checked = mixState.on;
    $('st-mix-src').textContent = d
      ? `Marks: ranked ${d.fromKeys}K charts at ${d.range}${d.transferred ? ` (no ranked ${state.keys}K charts were measured; the nearest key count is shown)` : ''}. ${mixState.pristine ? 'Following the key count and stars.' : 'Edited.'}`
      : '';
    $('st-mix-sum').textContent = mixState.on ? (mixState.pristine ? `on · ranked ${state.keys}K mix` : 'on · custom') : 'off';
    const ai = state.engine === 'ai' && mixState.on && d ? mixToAiTags(mixState.values, d.mix, state.keys) : null;
    $('st-mix-ai').textContent = state.engine === 'ai'
      ? (ai && (ai.want.length || ai.avoid.length) ? `AI: sent as tags (${[...ai.want.map((t) => `+${t.split('/')[1]}`), ...ai.avoid.map((t) => `−${t.split('/')[1]}`)].join(', ')}); the AI follows them loosely` : 'AI: follows a mix only loosely, through style tags')
      : 'Quick rules makes the chart, measures its shapes and corrects until they match';
  };
  $<HTMLInputElement>('st-mix-on').addEventListener('change', (e) => { mixState.on = (e.target as HTMLInputElement).checked; renderMix(); saveMix(); });
  // section by section: only with a trained shape model
  $('st-mix-music-row').hidden = !SHAPE_MODEL;
  try { $<HTMLInputElement>('st-mix-music').checked = localStorage.getItem('maniamap.studio.mixmusic.v1') === '1'; } catch { /* storage unavailable */ }
  $<HTMLInputElement>('st-mix-music').addEventListener('change', (e) => { try { localStorage.setItem('maniamap.studio.mixmusic.v1', (e.target as HTMLInputElement).checked ? '1' : '0'); } catch { /* storage unavailable */ } });
  $('st-mix-reset').addEventListener('click', () => { resetMix(); renderMix(); saveMix(); });
  $('st-mix-wrap').addEventListener('toggle', renderMix);
  keyBox.addEventListener('click', () => renderMix());
  $('st-engine').addEventListener('click', () => setTimeout(renderMix, 0));
  slider.addEventListener('input', () => { if (mixState.pristine) renderMix(); });
  renderMix();
  // ------------------------------------------------------------ key layout (per key count)
  const LAYOUT_LABEL: Record<KeyLayout, string> = {
    standard: 'Standard', 'middle-left': 'Middle column: left hand', 'middle-right': 'Middle column: right hand',
    scratch: 'N+1: scratch lane in column 1', coop: 'Co-op: one half per player',
  };
  const LAYOUT_HINT: Record<KeyLayout, string> = {
    standard: '',
    'middle-left': 'The middle column counts as the left hand when hands are balanced and chords are split.',
    'middle-right': 'The middle column counts as the right hand when hands are balanced and chords are split.',
    scratch: 'Column 1 gets sparse notes on strong low hits (kicks, bass), a beat or more apart; the other 7 columns are a 7K chart. Saved with SpecialStyle 1.',
    coop: 'Two charts side by side, one per player, each at the chosen stars. osu!lazer shows 12K and up as two stages.',
  };
  const layoutSel = $<HTMLSelectElement>('st-layout');
  const renderLayout = () => {
    const opts = layoutsFor(state.keys);
    const cur = (layoutSel.value || 'standard') as KeyLayout;
    layoutSel.replaceChildren(...opts.map((l) => new Option(LAYOUT_LABEL[l], l)));
    layoutSel.value = opts.includes(cur) ? cur : 'standard';
    $('st-layout-hint').textContent = LAYOUT_HINT[layoutSel.value as KeyLayout] + (state.engine !== 'builtin' && layoutSel.value !== 'standard' ? ' (Quick rules only: the AI ignores it.)' : '');
  };
  layoutSel.addEventListener('change', renderLayout);
  keyBox.addEventListener('click', () => renderLayout());
  $('st-engine').addEventListener('click', () => setTimeout(renderLayout, 0));
  renderLayout();

  const mixForRequest = (): Partial<ShapeMix> | undefined => {
    if (!mixState.on) return undefined;
    if (mixState.pristine) resetMix();
    return normalizeMix(mixState.values);
  };
  mapperSel.addEventListener('change', () => { touchedMapper = true; });
  $('st-direction').addEventListener('change', () => renderDirectionHint());
  const applyKeyDefaults = () => {
    const d = aiDefaultsFor(state.keys);
    if (!touchedModel) $<HTMLSelectElement>('st-model').value = d.model;
    renderMappers();
    if (!touchedMapper) mapperSel.value = d.mapper === 'auto' ? 'auto' : '';
  };
  keyBox.addEventListener('click', applyKeyDefaults);
  void (async () => {
    try {
      const s = await (await fetch('api/ai/status', { headers: API_HEADERS })).json();
      aiReady = !!s.available;
      aiProblem = s.problem ?? '';
      mugReady = !!s.mug?.available;
      installedLoras = (s.loras ?? []).map((l: { name: string }) => l.name);
      (document.querySelector('#st-engine button[data-engine="mug"]') as HTMLElement).hidden = !mugReady;
      if (s.version) $('app-version').textContent = `maniamap ${s.version} · osu!mania 1K–18K · runs on your computer`;
      $('app-quit').hidden = false;
    } catch {
      aiReady = false;
      serverOk = false;
      aiProblem = 'the app was not started with "maniamap editor"';
    }
    if (!aiReady && serverOk) void renderSetupBlockers();
    applyKeyDefaults();
    setEngine(preferredEngine === 'mug' && mugReady && state.keys === 4 ? 'mug'
      : preferredEngine === 'builtin' ? 'builtin' : aiReady ? 'ai' : 'builtin');
  })();

  // ------------------------------------------------------------ quit (stops the local server)
  $('app-quit').addEventListener('click', async () => {
    const busyNow = !$('st-busy').hidden || !$('st-setup-progress').hidden && !$('st-setup-spin').hidden;
    if (busyNow && !confirm('maniamap is still working. Quit anyway? The current job stops.')) return;
    try { await fetch('api/quit', { method: 'POST', headers: API_HEADERS }); } catch { /* already gone */ }
    // an overlay (the page's own render loops keep their elements)
    const cover = document.createElement('div');
    cover.style.cssText = 'position:fixed;inset:0;z-index:99999;display:grid;place-items:center;font:15px system-ui;color:#ccc;background:#0e0e14;text-align:center;padding:16px';
    cover.innerHTML = '<div><div style="font-size:20px;color:#fff;margin-bottom:8px">maniamap has stopped.</div>You can close this tab. Start it again from your applications menu or with <code>maniamap editor</code>.</div>';
    document.body.appendChild(cover);
  });

  // ------------------------------------------------------------ AI setup from the app
  interface DoctorCheck { id: string; label: string; state: string; detail: string; fix?: string }
  async function renderSetupBlockers() {
    try {
      const d = await (await fetch('api/doctor', { headers: API_HEADERS })).json() as { checks: DoctorCheck[]; setup?: { id: string; state: string } | null };
      // the setup needs git, and the AI reads audio with ffmpeg: these need the system's package manager
      const blockers = d.checks.filter((c) => (c.id === 'git' || c.id === 'ffmpeg' || c.id === 'disk') && c.state !== 'ok');
      $('st-setup-blockers').innerHTML = blockers.map((c) => `<li>${c.label}: ${c.detail}${c.fix ? ` — in a terminal: <code>${c.fix}</code>` : ''}</li>`).join('');
      $<HTMLButtonElement>('st-setup-go').disabled = blockers.some((c) => c.id !== 'disk' && c.state === 'missing');
      if (d.setup?.state === 'running') followSetup(d.setup.id);
    } catch { /* not served by maniamap editor */ }
  }
  let setupTimer = 0, lastLogLength = -1, lastLogAt = Date.now();
  const followSetup = (id: string) => {
    $('st-setup-progress').hidden = false;
    $('st-setup-cancel').hidden = false;
    $<HTMLButtonElement>('st-setup-go').disabled = true;
    clearInterval(setupTimer);
    const tick = async () => {
      try {
        const j = await (await fetch(`api/setup/${id}`, { headers: API_HEADERS })).json() as { state: string; seconds: number; log: string[] };
        const pre = $('st-setup-log');
        pre.textContent = j.log.slice(-14).join('\n');
        pre.scrollTop = pre.scrollHeight;
        const last = [...j.log].reverse().find((l) => l.startsWith('==>'))?.replace(/^==>\s*/, '') ?? 'working';
        const mins = `${Math.floor(j.seconds / 60)}:${String(j.seconds % 60).padStart(2, '0')}`;
        // big downloads (PyTorch, the model) print nothing for a while: say it is still going
        if (j.log.length !== lastLogLength) { lastLogLength = j.log.length; lastLogAt = Date.now(); }
        const quiet = Date.now() - lastLogAt > 20000 ? ' · still working: large downloads show no progress here, this is normal' : '';
        $('st-setup-state').textContent = j.state === 'running' ? `${last} (${mins})${quiet}`
          : j.state === 'done' ? 'Done.'
          : j.state === 'cancelled' ? 'Cancelled. Set up the AI again to continue where it stopped (finished downloads are kept).'
          : 'The setup stopped. The log above says why; "maniamap doctor" in a terminal lists what is missing. Running it again continues where it stopped.';
        $('st-setup-spin').hidden = j.state !== 'running';
        if (j.state === 'running') return;
        clearInterval(setupTimer);
        $('st-setup-cancel').hidden = true;
        $<HTMLButtonElement>('st-setup-go').disabled = false;
        if (j.state === 'done') {
          const s = await (await fetch('api/ai/status', { headers: API_HEADERS })).json();
          aiReady = !!s.available;
          aiProblem = s.problem ?? '';
          installedLoras = (s.loras ?? []).map((l: { name: string }) => l.name);
          if (aiReady) { setEngine('ai'); toast('The AI mapper is ready. Generate again for a real-quality chart.'); }
        }
      } catch { /* keep polling */ }
    };
    void tick();
    setupTimer = window.setInterval(tick, 1500);
  };
  $('st-setup-go').addEventListener('click', async () => {
    const r = await fetch('api/setup', { method: 'POST', headers: { ...API_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ what: 'ai', cpu: $<HTMLInputElement>('st-setup-cpu').checked }) });
    const j = await r.json();
    if (j.id) followSetup(j.id); else toast(j.error ?? 'could not start the setup', 'warn');
  });
  $('st-setup-cancel').addEventListener('click', async () => {
    if (!confirm('Stop the AI setup? You can start it again later; it continues where it stopped.')) return;
    const id = (await (await fetch('api/doctor', { headers: API_HEADERS })).json()).setup?.id;
    if (id) await fetch(`api/setup/${id}/cancel`, { method: 'POST', headers: API_HEADERS });
  });

  // ------------------------------------------------------------ song loading
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    let bytes = new Uint8Array(await f.arrayBuffer());
    let name = f.name;
    let title = '', artist = '';
    let timing: TimingPoint[] | null = null;
    if (name.toLowerCase().endsWith('.osz')) {
      const files = unzipSync(bytes);
      const osu = Object.keys(files).find((n) => n.toLowerCase().endsWith('.osu'));
      const text = osu ? strFromU8(files[osu]) : '';
      const audioName = /AudioFilename\s*:\s*(.+)/.exec(text)?.[1]?.trim() ?? '';
      const key = Object.keys(files).find((n) => n.toLowerCase() === audioName.toLowerCase())
        ?? Object.keys(files).find((n) => /\.(mp3|ogg|wav|opus|flac)$/i.test(n));
      if (!key) { toast('No audio found in this .osz', 'warn'); return; }
      bytes = files[key];
      name = key;
      try {
        const reds = parseOsu(text).timingPoints.filter((p) => p.uninherited && p.beatLength > 0);
        if (reds.length) timing = reds;
      } catch { /* not a parsable map: detect the tempo instead */ }
      title = /^Title\s*:(.*)$/m.exec(text)?.[1]?.trim() ?? '';
      artist = /^Artist\s*:(.*)$/m.exec(text)?.[1]?.trim() ?? '';
    }
    if (!title) {
      const base = f.name.replace(/\.[^.]+$/, '');
      const m = /^(.+?)\s+-\s+(.+)$/.exec(base);
      artist = m ? m[1] : '';
      title = m ? m[2] : base;
    }
    $<HTMLInputElement>('st-title').value = title;
    $<HTMLInputElement>('st-artist').value = artist;
    $('st-drop').hidden = true;
    $('st-song').hidden = false;
    $('st-analysing').hidden = false;
    state.analysed = false;
    state.songName = name;
    updateCta();
    busy(false);
    try {
      await audio.load(bytes, name);
      if (!audio.samples) throw new Error('your browser could not decode this audio file');
      $('st-dur').textContent = fmt(audio.durationMs);
      const r = await call<{ bpm: number; offset: number; confidence: number; stereoWidth: number; timing: TimingPoint[] | null; audioProfile?: AudioProfile; breaks?: { t0: number; t1: number }[] }>({
        type: 'analyze', samples: audio.samples.slice(), rate: 22050,
        ...(audio.stereo ? { left: audio.stereo[0].slice(), right: audio.stereo[1].slice() } : {}),
      });
      state.stereoWidth = r.stereoWidth ?? 0;
      audioProfile = r.audioProfile ?? null;
      songBreaks = r.breaks ?? [];
      const aiCard = $('st-audio-intel');
      if (aiCard) aiCard.hidden = !audioProfile;
      // an .osz brings its own timing; otherwise detected tempo changes, if any
      const detected = !timing && r.timing && r.timing.length > 1 ? r.timing : null;
      state.timing = timing ?? detected;
      state.timingDetected = !!detected;
      const t0 = state.timing;
      const bpm = t0 ? Math.round((60000 / t0[0].beatLength) * 100) / 100 : r.bpm;
      const offset = t0 ? t0[0].time : r.offset;
      state.tempo = { bpm, offset };
      $<HTMLInputElement>('st-bpm').value = String(bpm);
      $<HTMLInputElement>('st-offset').value = String(Math.round(offset));
      if (audioProfile) {
        const ac = $<HTMLCanvasElement>('st-audio-canvas');
        bindAudioDashboardSeek(ac, () => audio.durationMs || audioProfile!.durationMs, (ms) => audio.seek(ms));
        refreshSongCeiling();
      }
      sectionPanel?.rebuildFromAudio();
      renderDirectionHint();
      renderTimingNote();
      state.analysed = true;
      toast(timing ? `Using the timing from the .osz (${timing.length} red line${timing.length === 1 ? '' : 's'}).`
        : detected ? `Detected ${detected.length} tempo sections, starting at ${bpm} BPM.` : `Detected ${r.bpm} BPM. Use ×2 / ÷2 if it feels half or double.`);
    } catch (e) {
      toast(`Could not read the song: ${(e as Error).message}`, 'warn');
    }
    $('st-analysing').hidden = true;
    updateCta();
  };
  $<HTMLInputElement>('st-file').addEventListener('change', (e) => void onFile((e.target as HTMLInputElement).files?.[0]));
  $<HTMLInputElement>('st-file2').addEventListener('change', (e) => void onFile((e.target as HTMLInputElement).files?.[0]));
  const drop = $('st-drop');
  for (const el of [document.body]) {
    el.addEventListener('dragover', (e) => { if (!deps.isVisible()) return; e.preventDefault(); drop.classList.add('over'); document.body.classList.add('dragging'); });
    el.addEventListener('dragleave', (e) => { if (e.relatedTarget === null) { drop.classList.remove('over'); document.body.classList.remove('dragging'); } });
    el.addEventListener('drop', (e) => {
      if (!deps.isVisible()) return;
      e.preventDefault();
      drop.classList.remove('over');
      document.body.classList.remove('dragging');
      void onFile(e.dataTransfer?.files?.[0]);
    });
  }
  const renderTimingNote = () => {
    const el = $('st-timing-note');
    el.hidden = !state.timing || state.timing.length < 2;
    if (state.timing) el.textContent = state.timingDetected
      ? `${state.timing.length} tempo sections detected (${state.timing.map((p) => Math.round(60000 / p.beatLength)).join(' → ')} BPM). Editing the BPM uses one constant tempo.`
      : `${state.timing.length} red lines from the .osz (tempo changes kept)`;
  };
  const tempoInput = () => {
    const bpm = Number($<HTMLInputElement>('st-bpm').value), off = Number($<HTMLInputElement>('st-offset').value);
    if (bpm > 20 && bpm < 1000) state.tempo = { bpm, offset: off || 0 };
    state.timing = null; // edited by hand: one constant BPM
    renderTimingNote();
    refreshSongCeiling();
  };
  $('st-bpm').addEventListener('change', tempoInput);
  $('st-offset').addEventListener('change', tempoInput);
  const scaleBpm = (f: number) => {
    if (!state.tempo) return;
    const bpm = Math.round(state.tempo.bpm * f * 100) / 100;
    if (bpm < 30 || bpm > 600) return;
    $<HTMLInputElement>('st-bpm').value = String(bpm);
    tempoInput();
  };
  $('st-bpm-x2').addEventListener('click', () => scaleBpm(2));
  $('st-bpm-half').addEventListener('click', () => scaleBpm(0.5));

  /** the settings as the resolver sees them: what will actually be generated, and what contradicts */
  const currentIssues = (): ParamIssue[] => {
    const adv = readAdvanced();
    const isAi = state.engine === 'ai' || state.engine === 'mug';
    const parts = sectionPanel?.isPartMode() ? sectionPanel.getSections() : [];
    const music = !!SHAPE_MODEL && mixState.on && $<HTMLInputElement>('st-mix-music').checked;
    return resolveGenerationParams({
      engine: state.engine === 'mug' ? 'mug' : isAi ? 'ai' : state.engine === 'sound' ? 'sound' : 'builtin',
      keys: state.keys, stars: state.stars, tolerance: Number(diffTolSel.value) || 0.1, respectCeiling: isRespectCeiling(), ceiling: songCeiling,
      style: state.style, lnRatio: Number($<HTMLInputElement>('st-ln').value),
      tags: isAi ? tagsOf('want') : [], avoid: isAi ? tagsOf('avoid') : [],
      shapeMix: mixState.on && !(music && mixState.pristine) ? (mixForRequest() as Record<string, number> | undefined) : undefined,
      forcePatterns: isAi && adv.patterns.force, advanced: isAi ? adv : null, sections: parts,
    }).issues;
  };
  const renderParamIssues = () => {
    const box = $('st-param-issues');
    if (!box) return;
    const issues = currentIssues();
    box.hidden = !issues.length;
    box.innerHTML = issues.length ? `<div class="issues-head">${icon(issues.some((i) => i.severity === 'warn') ? 'alert' : 'info')}${issues.length} setting${issues.length === 1 ? '' : 's'} adjusted before generating</div>${issuesHtml(issues)}` : '';
  };
  const updateCta = () => {
    const ok = state.analysed;
    $<HTMLButtonElement>('st-generate').disabled = !ok;
    setStarText($('st-cta-hint'), !state.songName ? 'Drop a song to start' : !ok ? 'Analysing the song…' : `${state.keys}K · ★ ${state.stars.toFixed(2)} · ${styleLabel(state.style)}`);
    $('st-keys-hands').innerHTML = handSplitSvg(state.keys, { width: 150, height: 20 });
    try { renderParamIssues(); } catch { /* the panel is informative only */ }
  };
  decorateStageChips($('view-studio'));
  {
    const empty = $('art-empty');
    const deco = empty?.querySelector('svg.sp');
    if (deco) { const wrap = document.createElement('div'); wrap.className = 'empty-illus'; wrap.innerHTML = emptyStateSvg(); deco.replaceWith(wrap); }
  }
  for (const id of ['st-diff-tol', 'st-allow-overmap', 'st-ln', 'st-mix-on', 'st-adv-force', 'st-adv-cfg', 'st-adv-temp', 'st-adv-tsb', 'st-adv-jack']) $(id)?.addEventListener('change', updateCta);
  $('st-tags')?.addEventListener('click', () => setTimeout(updateCta, 0));
  $('st-engine')?.addEventListener('click', () => setTimeout(updateCta, 0));
  for (const id of ['st-stars']) $(id).addEventListener('input', updateCta);
  keyBox.addEventListener('click', updateCta);
  styleBox.addEventListener('click', updateCta);

  // ------------------------------------------------------------ playback
  const togglePlay = () => { if (audio.loaded) void audio.toggle(); };
  $('st-play').addEventListener('click', togglePlay);
  $('r-play').addEventListener('click', togglePlay);
  window.addEventListener('keydown', (e) => {
    if (!deps.isVisible()) return;
    const tag = (e.target as HTMLElement).tagName;
    if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'TEXTAREA') { e.preventDefault(); togglePlay(); }
  });
  const seekFromCanvas = (c: Element, e: MouseEvent, startMs = 0, endMs = audio.durationMs) => {
    const r = c.getBoundingClientRect();
    audio.seek(startMs + ((e.clientX - r.left) / r.width) * (endMs - startMs));
  };
  $<HTMLCanvasElement>('st-wave').addEventListener('click', (e) => seekFromCanvas($<HTMLCanvasElement>('st-wave'), e));
  $('r-graph').addEventListener('click', (e) => seekFromCanvas($('r-graph'), e));
  $('r-graph').addEventListener('pointermove', (e) => {
    const rep = state.result?.report;
    if (!rep?.curve.length) return;
    const r = $('r-graph').getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    const i = Math.min(rep.curve.length - 1, Math.round(f * (rep.curve.length - 1)));
    const max = Math.max(...rep.curve, 1e-6);
    $('r-graph-readout').textContent = `${fmt(f * audio.durationMs)} · local ${((rep.curve[i] / max) * rep.stars).toFixed(2)} (relative to ★${rep.stars.toFixed(2)})`;
    moveCurveCursor(f * audio.durationMs);
  });
  $('r-graph').addEventListener('pointerleave', () => { $('r-graph-readout').textContent = ''; });

  // read-only Feel-Scoring of the finished chart (the report computes it after generation; nothing here edits notes)
  const renderFeelCard = (rep: Report) => {
    const f = rep.feel;
    const card = $('r-feel-card');
    card.hidden = !f || !rep.notes;
    if (card.hidden) return;
    $('r-feel-sub').innerHTML = `<span class="feel-badge" style="color:${feelColor(f.score)}">${f.score.toFixed(1)} / 100</span> · ${f.band}`;
    const strip = $('r-feel-strip');
    strip.replaceChildren(...f.windows.map((w) => {
      const s = document.createElement('span');
      s.style.background = feelColor(w.score);
      s.style.flex = String(Math.max(1, w.t1 - w.t0));
      s.title = `${fmt(w.t0)}–${fmt(w.t1)}: ${w.score.toFixed(0)}`;
      s.addEventListener('click', () => audio.seek(w.t0));
      return s;
    }));
    const ss = f.subScores;
    $('r-feel-radar').innerHTML = radarSvg([
      { label: 'Flow', value: ss.flow }, { label: 'Jacks', value: ss.jackComfort, title: `Jack comfort ${ss.jackComfort.toFixed(0)}` },
      { label: 'Hands', value: ss.handBalance, title: `Hand balance ${ss.handBalance.toFixed(0)}` }, { label: 'LN', value: ss.lnIndependence, title: `LN independence ${ss.lnIndependence.toFixed(0)}` },
      { label: 'Rhythm', value: ss.rhythmicCoherence, title: `Rhythm fit ${ss.rhythmicCoherence.toFixed(0)}` }, { label: 'Peak', value: ss.peakComfort, title: `Peak comfort ${ss.peakComfort.toFixed(0)}` },
    ], { max: 100, size: 200, label: 'Feel sub-scores (0–100)' });
    const cell = (label: string, v: number) => `<div class="check ${v >= 55 ? 'ok' : 'warn'}">${icon(v >= 55 ? 'check' : 'alert')}<span>${label}</span><b>${v.toFixed(0)}</b></div>`;
    $('r-feel').innerHTML = [
      cell('Flow', ss.flow), cell('Jack comfort', ss.jackComfort), cell('Hand balance', ss.handBalance),
      cell('LN independence', ss.lnIndependence), cell('Rhythm fit', ss.rhythmicCoherence), cell('Peak comfort', ss.peakComfort),
    ].join('');
    $('r-feel-spots').replaceChildren(...f.hotspots.slice(0, 5).map((h) => {
      const b = document.createElement('button');
      const dot = document.createElement('i'); dot.style.background = feelColor(100 * (1 - Math.min(1, h.severity)));
      const t = document.createElement('b'); t.textContent = fmt(h.timeMs);
      const d = document.createElement('span'); d.textContent = `${HOTSPOT_LABEL[h.kind]} · ${h.detail}`;
      b.append(dot, t, d);
      b.title = 'Jump to this spot';
      b.addEventListener('click', () => audio.seek(h.timeMs));
      return b;
    }));
    const al = rep.alignment;
    const alignCard = $('r-align-card');
    if (alignCard) alignCard.hidden = !al;
    if (al) {
      $('r-align-sub').textContent = `Ranked / Tourney: ${al.alignmentScore.toFixed(1)} / 100 · ${al.band} · Kinematics ${al.kinematicsScore.toFixed(1)}`;
      const ad = al.dimensions;
      $('r-align').innerHTML = [
        cell('Motif', ad.motifConsistency),
        cell('Readability', ad.visualReadability),
        cell('Contrast', ad.dynamicContrast),
        cell('Grammar', ad.patternGrammar),
        cell('Ranked sim', al.rankedSimilarity),
        cell('Kinematics', al.kinematicsScore),
      ].join('');
      const rs = al.regimeShare, fl = al.flows;
      $('r-kin-line').textContent = `Hand regimes chord/slur/split ${Math.round(rs.chord * 100)}/${Math.round(rs.slur * 100)}/${Math.round(rs.split * 100)}% · 2K cyclic flows L${fl.linearCount}/P${fl.parabolicCount}/G${fl.logarithmicCount}/∥${fl.parallelCount} · hidden anchors ${al.hiddenAnchorCount}`;
    }
  };

  // ------------------------------------------------------------ generate
  const versionName = (stars: number) => `${tierName(stars)} ${state.keys}K${state.style !== 'balanced' && state.style !== 'auto' ? ` ${STYLES[state.style].label}` : ''}`;
  const request = (stars = state.stars, seed = state.seed): GenRequest => {
    const title = $<HTMLInputElement>('st-title').value.trim() || 'Untitled';
    const artist = $<HTMLInputElement>('st-artist').value.trim() || 'Unknown';
    return {
      keys: state.keys, stars, tolerance: Number(diffTolSel.value) || 0.1, style: state.style, bpm: state.tempo!.bpm, offset: state.tempo!.offset, seed, timing: state.timing ?? undefined,
      lnRatio: Number($<HTMLInputElement>('st-ln').value), pitchFollow: Number($<HTMLInputElement>('st-pitch').value),
      energyChords: $<HTMLInputElement>('st-energy').checked,
      respectCeiling: isRespectCeiling(),
      // music decides and the sliders untouched: the song's own predicted mix is the target, not the key count's average
      ...(() => {
        const music = !!SHAPE_MODEL && mixState.on && $<HTMLInputElement>('st-mix-music').checked;
        return { shapeMix: music && mixState.pristine ? undefined : mixForRequest(), autoShapes: music ? true : undefined };
      })(),
      layout: layoutSel.value && layoutSel.value !== 'standard' ? (layoutSel.value as KeyLayout) : undefined,
      direction: $<HTMLSelectElement>('st-direction').value as GenRequest['direction'],
      metadata: { title, artist, creator: $<HTMLInputElement>('st-creator').value.trim() || 'maniamap', version: versionName(stars), audioFilename: state.songName },
    };
  };

  let soundPartsSong: Uint8Array | null = null;
  const findSoundParts = async () => {
    const bytes = audio.bytes;
    if (!bytes || bytes === soundPartsSong || !(await separationStatus())?.available) return;
    if (audio.bytes !== bytes) throw new Error('The song changed during generation.');
    const { files } = await separateSong({ bytes, name: state.songName }, 'instruments', () => {}, (j) => {
      busy(true, 'Separating instruments…', `${Math.round(j.progress * 100)}% · ${j.seconds}s`);
    });
    busy(true, 'Analysing instrument stems…');
    const parts: PartInput[] = [];
    for (const name of INSTRUMENT_PARTS) parts.push({ instrument: instrumentName(name), pcm: await audio.decodeMono(files[name]), rate: 22050, source: 'separated' });
    if (audio.bytes !== bytes) throw new Error('The song changed during instrument analysis.');
    await call({ type: 'sound-parts', parts });
    soundPartsSong = bytes;
  };

  const generate = async (req: GenRequest, partOpts?: { sections: SectionSpec[]; onlySectionId?: string; baseOsu?: string }): Promise<Result> => {
    if (partOpts) {
      if (state.engine === 'ai') return generateAi(req, partOpts);
      const eng: 'builtin' | 'sound' = state.engine === 'sound' ? 'sound' : 'builtin';
      const r = await call<{ report: Report; reached: boolean; seamFixes?: SeamFixReport; issues?: ParamIssue[]; sectionSummary?: { id: string; notes: number; stars: number }[] }>({
        type: 'generate-sections', engine: eng, req, sections: partOpts.sections, onlySectionId: partOpts.onlySectionId, baseOsu: partOpts.baseOsu,
      });
      sectionPanel.updateGeneratedStats(r.sectionSummary);
      const sf = r.seamFixes;
      const seamNote = sf && (sf.lnsTrimmed || sf.seamJacksMoved || sf.notesSnapped) ? ` · seams cleaned (${sf.lnsTrimmed} LNs, ${sf.seamJacksMoved} jacks${sf.notesSnapped ? `, ${sf.notesSnapped} snapped` : ''})` : '';
      return {
        issues: r.issues,
        report: r.report, req, reached: r.reached, notes: parseOsu(r.report.osu).notes,
        engine: `${eng === 'sound' ? 'Sound-driven' : 'Quick rules'} · ${partOpts.onlySectionId ? '1 section regenerated' : `${partOpts.sections.length} sections stitched`}${seamNote}`,
        ai: false,
      };
    }
    if (state.engine === 'ai' || state.engine === 'mug') return generateAi(req);
    if (state.engine === 'sound') {
      await findSoundParts();
      const r = await call<{ report: Report; reached: boolean; sound: { attacks: number; chosen: number; directionKept: number; directionSteps: number; instruments?: boolean } }>({ type: 'sound', keys: req.keys, stars: req.stars, holds: req.lnRatio !== undefined ? Math.min(1, req.lnRatio * 2) : 0.5, respectCeiling: req.respectCeiling, timing: req.timing, metadata: req.metadata });
      const dirPct = r.sound.directionSteps ? Math.round((r.sound.directionKept / r.sound.directionSteps) * 100) : 100;
      return { report: r.report, req, reached: r.reached, notes: parseOsu(r.report.osu).notes, engine: `Sound-driven${r.sound.instruments ? ' from instruments' : ''} · ${r.sound.chosen} of ${r.sound.attacks} sounds · direction kept ${dirPct}%`, ai: false };
    }
    const r = await call<{ report: Report; reached: boolean }>({ type: 'generate', req });
    return { report: r.report, req, reached: r.reached, notes: parseOsu(r.report.osu).notes, engine: 'Quick rules (not the AI model)', ai: false };
  };

  /** the AI Advanced Settings for this request: forced patterns take the style card, mix and tags */
  const advancedFor = (req: GenRequest, tags: string[]): AiAdvancedSettings | undefined => {
    const x = readAdvanced();
    if (x.patterns.force) x.patterns = { force: true, ...(req.style !== 'auto' ? { style: req.style as AiAdvancedSettings['patterns']['style'] } : {}), ...(req.shapeMix ? { mix: req.shapeMix } : {}), tags };
    return isNeutral(x) ? undefined : x;
  };

  const generateAi = async (req: GenRequest, partOpts?: { sections: SectionSpec[]; onlySectionId?: string; baseOsu?: string }): Promise<Result> => {
    const mug = state.engine === 'mug';
    // a reference mapper conditions the model strongly on that mapper's own style: Auto picks one by
    // keys and stars only, so when you asked for a style (card, tags, mix, forced patterns) Auto
    // leaves it out instead of letting another mapper's style override yours
    const styleAsked = req.style !== 'auto' && req.style !== 'balanced' || tagsOf('want').length > 0 || !!req.shapeMix || readAdvanced().patterns.force;
    const autoMapperSkipped = !mug && !partOpts && mapperSel.value === 'auto' && styleAsked;
    const mapperId = mug || autoMapperSkipped ? undefined : chosenMapper();
    const t0 = performance.now();
    const tmap = createBeatmap({ keys: req.keys, bpm: req.bpm, offset: req.offset, audioFilename: state.songName });
    if (req.timing?.length) tmap.timingPoints = req.timing.map((p) => ({ ...p }));
    const timing = writeOsu(tmap);
    const styleTags = { stream: ['skillset/streams'], jumpstream: ['style/jumpstream'], chordjack: ['style/chordjack'], tech: ['skillset/tech'], ln: ['style/LN mixed'], balanced: [] as string[], auto: [] as string[] }[req.style];
    // the style card's tag plus the ones asked for in Style tags; avoided tags go to the model as negative descriptors
    // a pattern mix, when on, adds its closest tags (the AI has no shape controls of its own)
    const d0 = rankedShapeDefault(req.keys, req.stars);
    const mixTags = req.shapeMix && d0 ? mixToAiTags(req.shapeMix, d0.mix, req.keys) : { want: [], avoid: [] };
    let tags = [...new Set([...styleTags, ...tagsOf('want'), ...mixTags.want])];
    // style/dump asks for notes on nearly every sound: sent as asked (your tags win), with a warning
    const dumpPastCeiling = req.respectCeiling && tags.includes('style/dump');
    // Only send explicit user/mix avoid tags (never force negative-only CFG=1.5 on default V32 runs)
    const avoid = [...new Set([...tagsOf('avoid'), ...mixTags.avoid])].filter((t) => !tags.includes(t));
    const r = await fetch('api/ai/jobs', {
      method: 'POST', headers: API_HEADERS,
      body: JSON.stringify({
        audioBase64: toBase64(audio.bytes!), audioName: state.songName, keys: req.keys, stars: req.stars, tolerance: req.tolerance, fit: true,
        // hold-note ratio the model is asked for: rice maps are mostly 0-10% LN
        ln: req.style === 'ln' || tags.some((t) => /LN|hybrid/.test(t)) ? 0.5 : 0.05, sv: tags.some((t) => t.startsWith('sliders/')) ? 0.5 : 0, tags, avoid, seed: req.seed, mapperId,
        model: $<HTMLSelectElement>('st-model').value,
        // best of N: the model runs N times and the server keeps the chart with the best quality score
        candidates: mug ? 1 : Number($<HTMLSelectElement>('st-candidates').value) || 1,
        // the best setup for these keys (per-key defaults), e.g. a 7K LoRA when it is installed
        lora: mug ? undefined : 'default',
        ...(mug ? { engine: 'mug', style: req.style, bpm: req.bpm, offset: req.offset, steps: 50 } : {}),
        device: 'auto', timingOsu: timing, title: req.metadata.title, artist: req.metadata.artist,
        bpm: req.bpm, respectCeiling: req.respectCeiling, audioProfile: audioProfile ?? undefined,
        ...(mug ? {} : { advanced: advancedFor(req, tags) }),
        ...(partOpts ? { sections: partOpts.sections, onlySectionId: partOpts.onlySectionId, baseOsu: partOpts.baseOsu } : {}),
      }),
    }).catch(() => null);
    if (!r) throw new Error('the AI engine needs the local server: start the app with "maniamap editor"');
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    for (;;) {
      await new Promise((res) => setTimeout(res, 1500));
      const s = await (await fetch(`api/ai/jobs/${j.id}`, { headers: API_HEADERS })).json();
      if (s.state === 'running') { busy(true, mug ? 'MuG Diffusion is charting…' : partOpts ? 'AI is mapping sections…' : 'AI is mapping…', `${s.seconds}s · ${(s.log ?? []).slice(-1)[0] ?? ''}`.slice(0, 120)); continue; }
      if (s.state !== 'done') throw new Error(`AI ${s.state}: ${(s.error ?? '').split('\n')[0]}`);
      const m = parseOsu(s.osu);
      m.metadata.set('Version', req.metadata.version ?? 'AI');
      m.metadata.set('Creator', req.metadata.creator ?? 'maniamap');
      const rep = await call<{ report: Report }>({ type: 'report', osu: writeOsu(m) });
      const secs = Math.round((performance.now() - t0) / 1000);
      const lora = mug ? undefined : defaultLora(req.keys, installedLoras);
      if (partOpts && Array.isArray(s.sectionSummary)) sectionPanel.updateGeneratedStats(s.sectionSummary);
      const sf = s.seamFixes as SeamFixReport | undefined;
      const partLabel = partOpts ? ` · ${partOpts.onlySectionId ? '1 section regenerated' : `${partOpts.sections.length} sections stitched`}${sf && (sf.lnsTrimmed || sf.seamJacksMoved) ? ` (${sf.lnsTrimmed} LNs, ${sf.seamJacksMoved} seam jacks fixed)` : ''}` : '';
      const engine = mug ? `AI · MuG Diffusion v1 (4K, non-commercial) · ${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s` : `AI · Mapperatorinator ${$<HTMLSelectElement>('st-model').value === 'v32-mini' ? 'V32-mini' : 'V32'} mania model${lora ? ` + LoRA ${lora}` : ''}${mapperId ? ` · style of ${mapperName(mapperId)}` : ''}${s.candidates ? ` · best of ${s.candidates.scores.length}` : ''}${partLabel} · ${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s`;
      const tagCheck = Array.isArray(s.styleCheck) ? (s.styleCheck as { tag: string; matched: boolean }[]).map((c) => ({ tag: c.tag.trim(), matched: !!c.matched })) : undefined;
      if (dumpPastCeiling) toast('style/dump was sent as you asked: it puts notes on nearly every sound, past the song ceiling.', 'warn');
      if (autoMapperSkipped) toast('No reference mapper this time: you asked for a style, and Auto picks a mapper by keys and stars only (their style would override yours). Pick one by hand to use it.', 'info');
      return { report: rep.report, req, reached: Math.abs(rep.report.stars - req.stars) <= 0.15, notes: m.notes, engine, ai: true, tagCheck, advanced: s.advanced, issues: Array.isArray(s.issues) ? s.issues as ParamIssue[] : undefined, fitPartial: !!s.fitPartial, postTrace: Array.isArray(s.postTrace) ? s.postTrace as PostprocessStepTrace[] : undefined };
    }
  };

  /** what the AI Advanced Settings did: scores before/after, edits, forced patterns, breaks */
  const renderAdvanced = (a?: AdvancedReport) => {
    const box = $('r-adv');
    box.hidden = !a;
    if (!a) return;
    const fmtT = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, '0')}`;
    const on = (Object.keys(a.after.parts) as (keyof typeof a.after.parts)[]).filter((k) => a.after.weights[k] > 0);
    const lines: string[] = [];
    lines.push(` · score ${a.before.total.toFixed(1)} → ${a.after.total.toFixed(1)} · ${on.map((k) => `${k} ${a.before.parts[k].toFixed(0)}→${a.after.parts[k].toFixed(0)}`).join(' · ')}`);
    if (a.model.length) lines.push(`Model: ${a.model.join('; ')}`);
    const g = a.cues.groups;
    lines.push(`Heard ${a.cues.count} sounds (estimated: drums ${g.drums}, bass ${g.bass}, vocals ${g.vocals}, melody ${g.melody})${a.cues.stereo ? '' : ', mono'} · ${a.cues.breaks.length} breaks${a.cues.breaks.length ? ` (${a.cues.breaks.slice(0, 6).map((b) => fmtT(b.t0)).join(', ')}${a.cues.breaks.length > 6 ? '…' : ''})` : ''}`);
    if (a.patterns) lines.push(`Forced ${a.patterns.style} patterns on ${a.patterns.rows} rows (${a.patterns.notesBefore} → ${a.patterns.notesAfter} notes${a.patterns.stars ? `, ★ ${a.patterns.stars.before.toFixed(2)} → ${a.patterns.stars.after.toFixed(2)}` : ''}${a.patterns.keptChords ? ', chord sizes kept to stay near your stars' : ''})${a.patterns.tags.length ? ' · ' + a.patterns.tags.map((t) => `${t.tag} ${t.after ? 'in the chart' : t.shapes ? `judged on rhythm, which forcing keeps from the AI (its shapes: ${Math.round(t.shapes.before * 100)}% → ${Math.round(t.shapes.after * 100)}% of rows)` : 'still not clear'}`).join(', ') : ''}`);
    const done = Object.entries(a.refine).filter(([k, v]) => k !== 'rejected' && v).map(([k, v]) => `${k} ${v}`);
    if (done.length) lines.push(`Edits: ${done.join(', ')}`);
    for (const r of a.refine.rejected) lines.push(`Kept as generated (would be harder to play): ${r}`);
    if (a.sections) lines.push(`Sections from candidates: ${a.sections.map((x) => x.candidate + 1).join(' ')}`);
    box.replaceChildren(...lines.map((l, i) => {
      const div = document.createElement('div');
      if (i === 0) { const head = document.createElement('b'); head.textContent = 'Advanced Settings'; div.append(head, l); } else div.textContent = l;
      return div;
    }));
  };

  const run = async (seed = state.seed, onlySectionId?: string) => {
    if (!state.analysed || !state.tempo) return;
    const isParts = sectionPanel.isPartMode() || !!onlySectionId;
    const secs = isParts ? sectionPanel.getSections() : [];
    const label = onlySectionId
      ? `Regenerating 1 section…`
      : isParts
        ? `Generating ${secs.length} sections…`
        : state.engine === 'ai' || state.engine === 'mug' ? 'Starting the AI…' : 'Generating…';
    busy(true, label, `${state.keys}K · ★ ${state.stars.toFixed(2)} · ${isParts ? `${secs.length} parts` : styleLabel(state.style)}`);
    const t0 = performance.now();
    try {
      const partOpts = isParts && secs.length
        ? { sections: secs, onlySectionId, baseOsu: onlySectionId ? state.result?.report.osu : undefined }
        : undefined;
      const res = await generate(request(state.stars, seed), partOpts);
      state.result = res;
      showResult(res);
      sectionPanel.refreshPreview();
      if (window.innerWidth < 900) $('st-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
      const miss = !partOpts && !res.reached && res.report.stars < state.stars - 0.15
        ? ` This song tops out around ★ ${res.report.stars.toFixed(1)} in ${state.keys}K without dirty jacks — try Chordjack, more keys, or a higher BPM.`
        : '';
      toast(`${onlySectionId ? 'Section regenerated and stitched' : 'Generated'} in ${((performance.now() - t0) / 1000).toFixed(1)}s.${miss}`, miss ? 'warn' : 'info');
    } catch (e) {
      toast(`Generation failed: ${(e as Error).message}`, 'warn');
    }
    busy(false);
  };
  sectionPanel = initSectionPanel({
    getKeys: () => state.keys,
    getStars: () => state.stars,
    getBpm: () => state.tempo?.bpm ?? 140,
    getOffset: () => state.tempo?.offset ?? 0,
    getDurationMs: () => audio.durationMs || audioProfile?.durationMs || 0,
    getPlayheadMs: () => audio.now(),
    getAudioProfile: () => audioProfile,
    getBreaks: () => songBreaks,
    getSongCeiling: () => songCeiling,
    isRespectCeiling: () => isRespectCeiling(),
    seek: (ms) => audio.seek(ms),
    hasGeneratedChart: () => !!state.result?.report.osu,
    onRegenerateOne: (secId) => { void run(Math.floor(Math.random() * 1e6), secId); },
    onChanged: () => updateCta(),
    getTolerance: () => Number(diffTolSel.value) || 0.1,
    toast,
  });
  $('st-generate').addEventListener('click', () => void run());
  $('r-again').addEventListener('click', () => { state.seed = Math.floor(Math.random() * 1e6); $<HTMLInputElement>('st-seed').value = String(state.seed); void run(state.seed); });
  $('st-seed').addEventListener('change', () => { state.seed = Number($<HTMLInputElement>('st-seed').value) || 1; });

  // ------------------------------------------------------------ result
  const showResult = (res: Result) => {
    const rep = res.report;
    $('st-empty').hidden = true;
    $('st-result').hidden = false;
    badge($('r-star'), rep.stars);
    $('r-version').textContent = `${res.req.metadata.version}`;
    const eng = $('r-engine');
    eng.textContent = res.engine;
    eng.className = `r-engine ${res.ai ? 'ai' : 'rules'}`;
    renderAdvanced(res.advanced);
    const msdInfo = rep.msd ? ` · ${rep.msd.overall.toFixed(1)} MSD (${rep.msd.dominant} ${rep.msd.skillsets[rep.msd.dominant].toFixed(1)})` : '';
    setStarText($('r-sub'), `${res.req.metadata.artist} — ${res.req.metadata.title} · XXY ${rep.stars.toFixed(2)}★ (≈ ${rep.osuStars.toFixed(2)}★ osu!${msdInfo})`
      + (rep.stages ? ` · co-op: player 1 ${rep.stages[0].stars.toFixed(2)}★, player 2 ${rep.stages[1].stars.toFixed(2)}★ (${rep.stages[0].keys}K each; the rating above is both together)` : '')
      + (rep.layout === 'scratch' ? ' · N+1 (scratch lane in column 1)' : ''));
    const stat = (v: string, l: string) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
    $('r-stats').innerHTML = [
      stat(String(rep.notes), 'notes'), stat(rep.nps.toFixed(1), 'avg NPS'), stat(String(rep.peakNps), 'peak NPS'),
      stat(fmt(rep.lengthMs), 'length'), stat(`${Math.round((rep.lns / Math.max(1, rep.notes)) * 100)}%`, 'long notes'), stat(String(Math.round(res.req.bpm)), 'BPM'),
    ].join('');
    $('r-category').textContent = rep.category;
    const mix = Object.entries(rep.mix).filter(([, v]) => v > 0.01).sort((a, b) => b[1] - a[1]);
    const total = mix.reduce((s, [, v]) => s + v, 0) || 1;
    $('r-mix').innerHTML = `<div class="mix-bar">${mix.map(([k, v]) => `<span style="flex:${v};background:${SKILL_COLORS[k] ?? '#888'}" title="${k} ${Math.round((v / total) * 100)}%"></span>`).join('')}</div>`
      + `<div class="mix-legend">${mix.map(([k, v]) => `<span><i style="background:${SKILL_COLORS[k] ?? '#888'}"></i>${k}<b>${Math.round((v / total) * 100)}%</b></span>`).join('')}</div>`;
    // every pattern type, precisely named (the groups above are their sums)
    const pats = $('r-patterns');
    pats.replaceChildren(...rep.patterns.map((p) => {
      const row = document.createElement('div');
      row.className = 'pat-row';
      row.title = p.description;
      const name = document.createElement('span');
      name.className = 'pat-name';
      const sw = document.createElement('i');
      sw.style.background = p.color;
      name.append(sw, document.createTextNode(p.name));
      const share = document.createElement('span');
      share.className = 'pat-share';
      share.textContent = `${Math.round(p.time * 100)}%`;
      const meta = document.createElement('span');
      meta.className = 'pat-meta';
      const len = p.longestMs < 10000 ? `${(p.longestMs / 1000).toFixed(1)} s` : fmt(p.longestMs);
      meta.textContent = [p.group !== p.name ? `${p.group} group` : '', p.speed, `${p.sections} ${p.sections === 1 ? 'section' : 'sections'}`, `longest ${len}`, `peak ${p.peakNps.toFixed(1)} nps`, `${Math.round(p.noteShare * 100)}% of notes`, ...p.details].filter(Boolean).join(' · ');
      row.append(name, share, meta);
      return row;
    }));
    // shapes: how the notes move, against the asked-for mix when there was one
    {
      const sh = rep.shapes;
      const target = res.req.shapeMix ? normalizeMix(res.req.shapeMix) : null;
      $('r-shapes-sub').textContent = target ? `target vs this chart (distance ${Math.round(MIX_SHAPES.reduce((acc, k) => acc + Math.abs(sh.mix[k] - target[k]), 0) * 50)}%)` : '';
      const order = [...MIX_SHAPES].sort((a, b) => Math.max(sh.mix[b], target?.[b] ?? 0) - Math.max(sh.mix[a], target?.[a] ?? 0));
      $('r-shapes').replaceChildren(...order.filter((k) => sh.mix[k] >= 0.005 || (target?.[k] ?? 0) >= 0.005).map((k) => {
        const row = document.createElement('div');
        row.className = 'shape-row';
        row.title = SHAPE_INFO[k].about;
        const name = document.createElement('span');
        name.textContent = SHAPE_INFO[k].name;
        const bar = document.createElement('span');
        bar.className = 'shape-bar';
        const fill = document.createElement('i');
        fill.style.width = `${Math.min(100, sh.mix[k] * 200)}%`;
        bar.append(fill);
        if (target) { const t = document.createElement('b'); t.className = 'shape-target'; t.style.left = `${Math.min(100, target[k] * 200)}%`; t.title = `target ${Math.round(target[k] * 100)}%`; bar.append(t); }
        const val = document.createElement('span');
        val.className = 'shape-val';
        val.textContent = target ? `${Math.round(sh.mix[k] * 100)}% / ${Math.round(target[k] * 100)}%` : `${Math.round(sh.mix[k] * 100)}%`;
        row.append(name, bar, val);
        return row;
      }));
      const pc = (v: number) => `${Math.round(v * 100)}%`;
      const dm = sh.dims;
      const cells: [string, string, string][] = [
        ['Lane movement', pc(dm.movement), 'Mean distance between consecutive rows, as a share of the lane range'],
        ['Direction changes', pc(dm.turns), 'Share of moves that turn back'],
        ['Both hands', pc(dm.twoHands), 'Rows with notes under both hands'],
        ['Hand alternation', pc(dm.handAlternation), 'One-hand rows that switch hands from the row before'],
        ['Adjacent chords', pc(dm.adjacentChords), 'Chords whose columns sit next to each other'],
        ['Symmetric chords', pc(dm.symmetricChords), 'Chords that are their own mirror image'],
        ['Jacks', pc(dm.jacks), 'Rows that repeat a column of the row before'],
        ['Column balance', pc(dm.columnBalance), '100% = every column used equally'],
        ['Repeated shapes', pc(dm.repeatedShapes), 'Rows whose shape appeared in the 16 rows before'],
        ['Grace notes', pc(dm.graces), 'Rows within 1/16 beat of another'],
        ['Notes per row', dm.notesPerRow.toFixed(2), 'Mean chord size'],
        ['Snaps', Object.entries(dm.snaps).filter(([, v]) => v >= 0.02).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${pc(v)}`).join(' · '), 'Share of rows per snap'],
      ];
      $('r-dims').replaceChildren(...cells.map(([l, v, about]) => {
        const c = document.createElement('div');
        c.className = 'dim';
        c.title = about;
        const b = document.createElement('b'); b.textContent = v;
        const span = document.createElement('span'); span.textContent = l;
        c.append(b, span);
        return c;
      }));
    }
    // asked-for style tags: does the chart show them? (the AI's own reading of the tags varies)
    if (res.tagCheck?.length) {
      const box = document.createElement('div');
      box.className = 'pat-tags';
      const head = document.createElement('b');
      head.textContent = 'Asked-for style tags';
      box.append(head);
      for (const c of res.tagCheck) {
        const line = document.createElement('div');
        line.className = `pat-tag ${c.matched ? 'ok' : 'miss'}`;
        line.textContent = `${c.tag} · ${c.matched ? 'found in the chart' : 'not clearly found: try Best of 2-3 or another seed'}`;
        box.append(line);
      }
      pats.append(box);
    }
    if (res.postTrace?.length) {
      const box = document.createElement('div');
      box.className = 'pat-tags post-trace';
      const head = document.createElement('b');
      head.textContent = 'AI post-process trace';
      box.append(head);
      for (const step of res.postTrace) {
        const line = document.createElement('div');
        line.className = `pat-tag trace-${step.status}`;
        line.textContent = `${step.step} [${step.status}] · ${step.detail}`;
        box.append(line);
      }
      pats.append(box);
    }
    const d = rep.dirt;
    const check = (ok: boolean, label: string, value: string) => `<div class="check ${ok ? 'ok' : 'warn'}">${icon(ok ? 'check' : 'alert')}<span>${label}</span><b>${value}</b></div>`;
    $('r-clean').innerHTML = [
      check(d.fastJacks < 1 || res.req.style === 'chordjack' || res.req.style === 'auto', 'Fast jacks',
        d.fastJacks < 1 ? 'none' : res.req.style === 'chordjack' || res.req.style === 'auto' ? 'chordjack (intended)' : `${d.fastJacks.toFixed(0)}/1k`),
      check(d.handImbalance < 0.15, 'Hand balance', d.handImbalance < 0.15 ? 'even' : `${Math.round(d.handImbalance * 100)}% off`),
      check(d.tightReleases < 1, 'LN releases', d.tightReleases < 1 ? 'clean' : `${d.tightReleases.toFixed(0)} tight`),
      check(Math.abs(rep.stars - res.req.stars) <= 0.15, 'Star target', `${rep.stars.toFixed(2)} / ${res.req.stars.toFixed(2)}`),
    ].join('');
    renderFeelCard(rep);
    renderTargets(res);
    drawGraph();
    // pattern timeline under the graph (same time axis as the curve)
    const tl = $('r-timeline');
    tl.innerHTML = '';
    const t0 = rep.timeline[0]?.start ?? 0;
    const t1 = Math.max(t0 + 1, ...rep.timeline.map((x) => x.end));
    for (const sec of rep.timeline) {
      const seg = document.createElement('span');
      seg.style.left = `${((sec.start - t0) / (t1 - t0)) * 100}%`;
      seg.style.width = `${Math.max(0.3, ((sec.end - sec.start) / (t1 - t0)) * 100)}%`;
      seg.style.background = sec.color ?? SKILL_COLORS[sec.group] ?? '#888';
      seg.title = `${sec.name} · ${fmt(sec.start)}–${fmt(sec.end)}`;
      tl.append(seg);
    }
  };

  const drawGraph = () => {
    const box = $('r-graph');
    const res = state.result;
    if (!res) return;
    const rep = res.report;
    const secs = sectionPanel?.isPartMode() ? sectionPanel.getSections() : [];
    box.innerHTML = difficultyCurveSvg(rep.curve, {
      width: Math.max(240, Math.round(box.clientWidth || 640)), height: 130, durationMs: Math.max(rep.lengthMs, audio.durationMs || 0), stars: rep.stars,
      target: { stars: res.req.stars, tolerance: res.req.tolerance ?? 0.1 },
      sections: secs.map((x) => ({ t0: x.t0, t1: x.t1, isBreak: x.isBreak, label: x.name })),
    });
  };
  const moveCurveCursor = (ms: number) => {
    const svg = $('r-graph').querySelector('svg');
    const g = svg?.querySelector('.cv-hover');
    if (!svg || !g) return;
    const dur = Math.max(1, state.result?.report.lengthMs ?? 1, audio.durationMs || 0);
    const x = ((Math.max(0, Math.min(dur, ms)) / dur) * svg.viewBox.baseVal.width).toFixed(1);
    const ln = g.querySelector('line')!;
    ln.setAttribute('x1', x); ln.setAttribute('x2', x);
    g.setAttribute('visibility', 'visible');
  };
  window.addEventListener('resize', drawGraph);

  /** what was asked for against what came out, plus the resolver's notes; and the MSD skillsets */
  const renderTargets = (res: Result) => {
    const rep = res.report;
    const tol = res.req.tolerance ?? 0.1;
    const msdTarget = rebirthToMsd(res.req.stars);
    const lnShare = rep.notes ? rep.lns / rep.notes : 0;
    const rows: TargetRow[] = [
      { label: 'Stars', actual: rep.stars, target: res.req.stars, lo: res.req.stars - tol, hi: res.req.stars + tol, min: 0, max: Math.max(rep.stars, res.req.stars) * 1.3 + 0.5, unit: '★' },
    ];
    if (rep.msd) rows.push({ label: 'MSD', actual: rep.msd.overall, target: msdTarget, lo: msdTarget - tol * 4.6, hi: msdTarget + tol * 4.6, min: 0, max: Math.max(rep.msd.overall, msdTarget) * 1.3 + 2, digits: 1 });
    if (res.req.lnRatio !== undefined && !res.ai) rows.push({ label: 'LN %', actual: lnShare * 100, target: res.req.lnRatio * 100, min: 0, max: 100, digits: 0, unit: '%' });
    else rows.push({ label: 'LN %', actual: lnShare * 100, min: 0, max: 100, digits: 0, unit: '%' });
    rows.push({ label: 'Peak NPS', actual: rep.peakNps, min: 0, max: Math.max(8, rep.peakNps * 1.3), digits: 0 });
    $('r-targets').innerHTML = targetVsActualSvg(rows, { width: 340 });
    $('r-targets-sub').textContent = Math.abs(rep.stars - res.req.stars) <= tol ? `within ±${tol}` : `${rep.stars > res.req.stars ? '+' : ''}${(rep.stars - res.req.stars).toFixed(2)}★ from the target${res.fitPartial ? ' (star fit limited to keep the AI\'s rhythm)' : ''}`;
    const issues = res.issues ?? [];
    const ib = $('r-issues');
    ib.hidden = !issues.length;
    ib.innerHTML = issues.length ? `<div class="issues-head">${icon('alert')}Resolved ${issues.length} setting conflict${issues.length === 1 ? '' : 's'}</div>${issuesHtml(issues)}` : '';
    const card = $('r-msd-card');
    card.hidden = !rep.msd;
    if (rep.msd) {
      const sk = rep.msd.skillsets as unknown as Record<string, number>;
      const names: [string, string][] = [['stream', 'Stream'], ['jumpstream', 'JS'], ['handstream', 'HS'], ['stamina', 'Stamina'], ['jackspeed', 'Jack'], ['chordjack', 'CJ'], ['technical', 'Tech']];
      const axes = names.filter(([k]) => sk[k] !== undefined).map(([k, l]) => ({ label: l, value: sk[k], target: msdTarget, title: `${l} ${sk[k].toFixed(1)} MSD (target overall ${msdTarget.toFixed(1)})` }));
      const max = Math.max(msdTarget, ...axes.map((a) => a.value)) * 1.15 + 1;
      $('r-msd-radar').innerHTML = radarSvg(axes, { max, size: 210, label: 'MSD skillsets against the target' });
      $('r-msd-bars').innerHTML = barsSvg(axes.map((a) => ({ label: a.label, value: a.value, max, target: msdTarget, display: a.value.toFixed(1), tone: a.label === names.find(([k]) => k === rep.msd!.dominant)?.[1] ? 'ok' : undefined })), { width: 200, labelW: 58, valueW: 34, label: 'MSD per skillset' });
      $('r-msd-sub').textContent = `${rep.msd.overall.toFixed(1)} overall · ${rep.msd.dominant} leads · ring = target ${msdTarget.toFixed(1)}`;
    }
  };

  // ------------------------------------------------------------ export + editor
  const oszName = () => `${$<HTMLInputElement>('st-artist').value || 'Unknown'} - ${$<HTMLInputElement>('st-title').value || 'Untitled'}`.replace(/[\\/:*?"<>|]/g, '');
  const download = (name: string, data: Uint8Array) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  const packOsz = (results: Result[]) => {
    const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
    for (const r of results) files[osuFileName(parseOsu(r.report.osu))] = strToU8(r.report.osu);
    if (audio.bytes) files[state.songName] = [audio.bytes, { level: 0 }];
    return zipSync(files, { level: 6 });
  };
  $('r-download').addEventListener('click', () => {
    if (!state.result) return;
    download(`${oszName()} [${state.result.req.metadata.version}].osz`, packOsz([state.result]));
    toast('Downloaded. Double-click the .osz (or drag it into osu!) to import it.');
  });
  $('r-editor').addEventListener('click', () => { if (state.result) deps.openInEditor(state.result.report.osu); });

  // ------------------------------------------------------------ mapset
  const renderMapset = () => {
    const box = $('ms-list');
    $<HTMLButtonElement>('ms-download').disabled = !state.mapset.length;
    if (!state.mapset.length) { box.innerHTML = '<div class="hint">Add difficulties here to export them together.</div>'; return; }
    box.innerHTML = '';
    state.mapset.sort((a, b) => a.report.stars - b.report.stars).forEach((r, i) => {
      const row = document.createElement('div');
      row.className = 'ms-item';
      row.innerHTML = `<span class="star-badge"></span><b></b><span class="hint"></span><button class="icon" title="Remove"><svg><use href="#i-x"/></svg></button>`;
      badge(row.querySelector('.star-badge') as HTMLElement, r.report.stars);
      row.querySelector('b')!.textContent = r.req.metadata.version ?? '';
      row.querySelector('.hint')!.textContent = `${r.report.notes} notes · ${r.report.keys}K`;
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) { state.mapset.splice(i, 1); renderMapset(); return; }
        state.result = r;
        showResult(r);
      });
      box.append(row);
    });
  };
  const uniqueVersions = () => {
    const seen = new Map<string, number>();
    for (const r of state.mapset) {
      const v = r.req.metadata.version ?? 'Diff';
      const n = (seen.get(v) ?? 0) + 1;
      seen.set(v, n);
      if (n > 1) {
        const m = parseOsu(r.report.osu);
        m.metadata.set('Version', `${v} ${n}`);
        r.req.metadata.version = `${v} ${n}`;
        r.report.osu = writeOsu(m);
      }
    }
  };
  $('ms-add').addEventListener('click', () => {
    if (!state.result || state.mapset.includes(state.result)) return;
    state.mapset.push(state.result);
    uniqueVersions();
    renderMapset();
  });
  $('ms-spread').addEventListener('click', async () => {
    if (!state.analysed || !state.tempo) return;
    if (state.engine === 'ai') toast('Generating every difficulty with the AI model: on a CPU this takes several minutes each.');
    const top = state.result?.req.stars ?? state.stars;
    const targets = [1.6, 2.4, 3.3, 4.4, 5.5, 6.6, 7.8, 9.0, 10.3, 11.6].filter((s) => s < top - 0.5).slice(-4).concat([top]);
    const engine = state.engine;
    try {
      for (const [i, s] of targets.entries()) {
        if (state.mapset.some((r) => Math.abs(r.req.stars - s) < 0.05 && r.req.keys === state.keys && r.req.style === state.style)) continue;
        busy(true, `Generating the spread (${i + 1}/${targets.length})`, `${tierName(s)} · ★ ${s.toFixed(2)}`);
        const res = await generate(request(s, state.seed + i));
        state.mapset.push(res);
        uniqueVersions();
        renderMapset();
      }
      toast(`Mapset has ${state.mapset.length} difficulties.`);
    } catch (e) {
      toast(`Spread failed: ${(e as Error).message}`, 'warn');
    }
    state.engine = engine;
    busy(false);
  });
  $('ms-download').addEventListener('click', () => {
    if (!state.mapset.length) return;
    download(`${oszName()}.osz`, packOsz(state.mapset));
    toast(`Downloaded ${state.mapset.length} difficulties in one .osz.`);
  });

  // ------------------------------------------------------------ animation loop
  const t0 = performance.now();
  // drawing costs CPU the AI needs (and laptop battery): nothing while a chart is generated,
  // decorative previews at 20 fps, the waveform and result preview only while playing or after a change
  let lastPlaying: boolean | null = null, lastDeco = 0, lastIdle = 0;
  let lastPreview = { result: null as Result | null, now: -1, speed: '' };
  let lastSectionTick = 0;
  const idleSection = (t: number) => { if (t - lastSectionTick < 250) return false; lastSectionTick = t; return true; };
  const frame = () => {
    requestAnimationFrame(frame);
    if (!deps.isVisible() || !$('st-busy').hidden) return;
    const tNow = performance.now();
    const playing = audio.playing;
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      setPlayState($('st-play'), playing);
      setPlayState($('r-play'), playing);
    }
    if (playing || idleSection(tNow)) sectionPanel.tick(audio.now());
    if (playing && state.result && !$('st-result').hidden) moveCurveCursor(audio.now());
    if (tNow - lastDeco >= 50) {
      lastDeco = tNow;
      for (const [, v] of styleCanvases) {
        const span = 64 * 100;
        drawPlayfield(v.canvas, { notes: v.notes, keys: v.keys, time: 1000 + ((tNow - t0) * 0.5) % span, speed: 0.12, laneWidth: 11, receptors: false });
      }
    }
    const idleTick = tNow - lastIdle >= 250;
    if (idleTick) lastIdle = tNow;
    if (!$('st-song').hidden && (playing || idleTick)) {
      drawWave();
      if (audioProfile && !$('st-audio-intel').hidden) {
        drawAudioDashboard($<HTMLCanvasElement>('st-audio-canvas'), audioProfile, audio.now(), songCeiling ?? undefined);
      }
    }
    if (state.result && !$('st-result').hidden) {
      const now = audio.now(), speed = $<HTMLInputElement>('r-speed').value;
      if (playing || now !== lastPreview.now || speed !== lastPreview.speed || state.result !== lastPreview.result) {
        lastPreview = { result: state.result, now, speed };
        drawPlayfield($<HTMLCanvasElement>('r-preview'), { notes: state.result.notes, keys: state.result.report.keys, time: now, speed: 0.9 * Number(speed), laneWidth: 58 });
        $('r-time').textContent = `${fmt(now)} / ${fmt(audio.durationMs)}`;
      }
    }
  };
  requestAnimationFrame(frame);

  const wave = $<HTMLCanvasElement>('st-wave');
  const drawWave = () => {
    const env = audio.envelope;
    const dpr = window.devicePixelRatio || 1;
    const W = wave.clientWidth, H = wave.clientHeight;
    if (wave.width !== W * dpr || wave.height !== H * dpr) { wave.width = W * dpr; wave.height = H * dpr; }
    const ctx = wave.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!env || !audio.durationMs) return;
    const bars = Math.floor(W / 3);
    const per = env.length / bars;
    const played = audio.now() / audio.durationMs;
    // colours from the stylesheet, so the strip follows the theme
    const css = getComputedStyle(wave);
    const played_ = css.getPropertyValue('--wave-played').trim() || '#d33460';
    const rest = css.getPropertyValue('--wave-rest').trim() || 'rgba(0,0,0,0.18)';
    const head = css.getPropertyValue('--wave-head').trim() || '#3a2238';
    const grad = played_;
    for (let i = 0; i < bars; i++) {
      let m = 0;
      for (let j = Math.floor(i * per); j < Math.floor((i + 1) * per); j++) m = Math.max(m, env[j] ?? 0);
      const h = Math.max(2, m * (H - 4));
      ctx.fillStyle = i / bars <= played ? grad : rest;
      ctx.fillRect(i * 3, (H - h) / 2, 2, h);
    }
    ctx.fillStyle = head;
    ctx.fillRect(Math.round(played * W), 0, 1.5, H);
  };

  // remember the player's usual settings (keys, stars, style, engine) in this browser
  const PREFS = 'maniamap.studio.v1';
  try {
    const p = JSON.parse(localStorage.getItem(PREFS) ?? '{}');
    if (KEY_CHIPS.includes(p.keys)) state.keys = p.keys;
    if (p.stars >= 0.5 && p.stars <= 12.5) slider.value = String(p.stars);
    if (typeof p.style === 'string' && (p.style === 'auto' || p.style in STYLES)) state.style = p.style;
    if (p.engine === 'builtin' || p.engine === 'ai' || p.engine === 'mug') preferredEngine = p.engine;
  } catch { /* storage unavailable */ }
  const savePrefs = () => {
    try { localStorage.setItem(PREFS, JSON.stringify({ keys: state.keys, stars: state.stars, style: state.style, engine: state.engine })); } catch { /* storage unavailable */ }
  };
  keyBox.addEventListener('click', savePrefs);
  slider.addEventListener('change', savePrefs);
  styleBox.addEventListener('click', savePrefs);
  document.querySelectorAll('#st-engine button').forEach((b) => b.addEventListener('click', () => setTimeout(savePrefs)));

  renderKeys();
  renderStars();
  renderStyles();
  renderMapset();
  updateCta();

  return {
    applyPatternReference: (ref: PatternReference) => sectionPanel.applyPatternReference(ref),
  };
}

function fmt(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}
