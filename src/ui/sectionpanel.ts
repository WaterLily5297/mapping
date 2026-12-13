/**
 * Studio Part-by-Part (Section-by-Section) Controller.
 *
 * Lets the user split/merge/edit custom sections (seeded from the audio analysis sections + MusicCues.breaks),
 * choose specific patterns with a live 1K–18K visual key-pattern example preview, load a local
 * reference chart (.osu / .osz), configure strict constraints (Min/Max NPS, Min/Max Chord, LN %,
 * Allow Jacks), and regenerate any single section while keeping all other sections intact.
 */
import { unzipSync, strFromU8 } from 'fflate';
import {
  SECTION_PATTERNS, getSectionPattern, buildPatternExample, analyzeReferenceChart, settingsFromReference,
  planSections, splitSection, mergeWithNext, updateSectionRange, addManualSection, moveBoundary,
  fmtSectionTime, parseSectionTime, applyReferencePatternToSection,
  type SectionSpec, type SectionPatternId, type ReferenceChartProfile, type SectionActuals,
} from '../ai/sections';
import type { PatternReference } from '../analysis/patternlib';
import { resolveSection, STAGE_LABEL, type ParamIssue, type ResolvedSection } from '../ai/resolve';
import { patternPreviewSvg, handSplitSvg, sectionTimelineSvg, targetVsActualSvg, timeAtX, isCoop, type TargetRow } from './svgviz';
import { icon, setButtonIcon } from './icons';
import { rebirthToMsd } from '../analysis/msd';
import type { AudioProfile } from '../automap/audiofeatures';
import type { SongCeilingProfile } from '../automap/songceiling';
import { SIGNAL, COOL, BUILD } from './palette';

export interface SectionPanelDeps {
  getKeys: () => number;
  getStars: () => number;
  getBpm: () => number;
  getOffset: () => number;
  getDurationMs: () => number;
  getPlayheadMs: () => number;
  getAudioProfile: () => AudioProfile | null;
  getBreaks: () => readonly { t0: number; t1: number }[];
  getSongCeiling: () => SongCeilingProfile | null;
  isRespectCeiling: () => boolean;
  /** ± tolerance of the star target */
  getTolerance?: () => number;
  seek: (ms: number) => void;
  hasGeneratedChart: () => boolean;
  onRegenerateOne: (sectionId: string) => void;
  onChanged: () => void;
  toast: (msg: string, kind?: 'info' | 'warn') => void;
}

export interface SectionPanelApi {
  isPartMode: () => boolean;
  getSections: () => SectionSpec[];
  rebuildFromAudio: () => void;
  refreshPreview: () => void;
  updateGeneratedStats: (stats?: GeneratedSectionStat[]) => void;
  /** every section's resolved settings (what will actually be generated) and the issues found */
  resolved: () => ResolvedSection[];
  /** move the timeline's playhead (cheap; call every frame) */
  tick: (ms: number) => void;
  /** pin a Pattern Reference Library entry to the currently selected section (enabling Part mode) */
  applyPatternReference: (ref: PatternReference) => boolean;
}

export type GeneratedSectionStat = { id: string; notes: number; stars: number; target?: number; requested?: number } & Partial<SectionActuals>;

const MOOD_DOT: Record<SectionSpec['mood'], string> = {
  Calm: '#38bdf8',
  Groove: COOL,
  Build: BUILD,
  Climax: SIGNAL,
  Break: '#94a3b8',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** issues as a compact list: icon, message, what was done, where in the pipeline */
export function issuesHtml(issues: readonly ParamIssue[]): string {
  const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return issues.map((i) => `<div class="issue issue-${i.severity}">${icon(i.severity === 'warn' ? 'alert' : 'info')}<div><b>${esc(i.message)}</b> <span>${esc(i.resolution)}</span> <em class="stage stage-${i.stage}">${esc(STAGE_LABEL[i.stage])}</em></div></div>`).join('');
}

export function initSectionPanel(deps: SectionPanelDeps): SectionPanelApi {
  let partMode = false;
  let sections: SectionSpec[] = [];
  let selectedId: string | null = null;
  let loadedRef: ReferenceChartProfile | null = null;
  const generatedStats = new Map<string, GeneratedSectionStat>();
  let resolvedCache: { key: string; list: ResolvedSection[] } | null = null;
  const resolveAll = (): ResolvedSection[] => {
    const ceiling = deps.getSongCeiling();
    const key = JSON.stringify([sections, deps.getKeys(), deps.getStars(), deps.isRespectCeiling(), deps.getTolerance?.() ?? 0.1, ceiling?.recommendedMaxSr ?? null]);
    if (resolvedCache?.key === key) return resolvedCache.list;
    const list = sections.map((s) => resolveSection(s, {
      keys: deps.getKeys(), defaultStars: deps.getStars(), tolerance: deps.getTolerance?.() ?? 0.1,
      respectCeiling: deps.isRespectCeiling(), ceiling,
    }));
    resolvedCache = { key, list };
    return list;
  };
  const resolvedOf = (id: string) => resolveAll().find((r) => r.id === id);

  const panel = $('st-sections-panel');
  const modeWrap = $('st-gen-mode');
  const listEl = $('st-sec-list');
  const edEl = $('st-sec-editor');
  const patSel = $<HTMLSelectElement>('st-sec-pattern');
  const previewBox = $('st-sec-preview');
  const timelineEl = $('st-sec-timeline');

  // Populate pattern select once
  patSel.replaceChildren(...SECTION_PATTERNS.map((p) => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    return opt;
  }));

  const setMode = (isParts: boolean) => {
    partMode = isParts;
    modeWrap.querySelectorAll<HTMLElement>('button').forEach((b) => {
      b.classList.toggle('on', (b.dataset.mode === 'parts') === isParts);
    });
    panel.hidden = !isParts;
    if (isParts && !sections.length && deps.getDurationMs() > 0) rebuildFromAudio();
    renderAll();
    deps.onChanged();
  };

  modeWrap.querySelectorAll<HTMLElement>('button').forEach((b) => {
    b.addEventListener('click', () => setMode(b.dataset.mode === 'parts'));
  });

  const selected = (): SectionSpec | null =>
    sections.find((s) => s.id === selectedId) ?? sections[0] ?? null;

  const renderPreview = () => {
    const sec = selected();
    if (!sec) return;
    const preset = getSectionPattern(sec.pattern);
    $('st-sec-pat-desc').textContent = preset.summary;
    const K = deps.getKeys();
    previewBox.innerHTML = patternPreviewSvg(buildPatternExample(sec.pattern, K), K, { tMin: 200, tSpan: 3200, beatMs: 400, title: `${preset.label} in ${K}K` });
    $('st-sec-hands').innerHTML = `${handSplitSvg(K)}<span class="hint">${K}K · ${isCoop(K) ? '4-hand co-op (2 players)' : K === 1 ? 'one hand' : 'two hands'}</span>`;
  };

  const renderIssuesAndResult = (sec: SectionSpec) => {
    const rs = resolvedOf(sec.id);
    const box = $('st-sec-issues');
    const issues = rs?.issues ?? [];
    box.hidden = !issues.length;
    box.innerHTML = issues.length ? issuesHtml(issues) : '';
    const tva = $('st-sec-tva');
    const st = generatedStats.get(sec.id);
    if (!st || sec.isBreak || !rs) { tva.hidden = true; tva.innerHTML = ''; return; }
    const tol = deps.getTolerance?.() ?? 0.1;
    const c = rs.constraints ?? {};
    const rows: TargetRow[] = [
      { label: 'Stars', actual: st.stars, target: rs.stars, lo: rs.stars - Math.max(tol, 0.15), hi: rs.stars + Math.max(tol, 0.15), min: 0, max: Math.max(rs.stars, st.stars) * 1.3 + 0.5, unit: '★' },
    ];
    if (st.nps !== undefined) rows.push({ label: 'NPS', actual: st.nps, lo: c.minNps, hi: c.maxNps, min: 0, max: Math.max(st.nps, c.maxNps ?? 0, c.minNps ?? 0, 4) * 1.25, digits: 1 });
    if (st.lnShare !== undefined) rows.push({ label: 'LN %', actual: st.lnShare * 100, target: rs.lnRatio * 100, lo: Math.max(0, rs.lnRatio * 100 - 15), hi: Math.min(100, rs.lnRatio * 100 + 15), min: 0, max: 100, digits: 0, unit: '%' });
    if (st.maxChord !== undefined) rows.push({ label: 'Max chord', actual: st.maxChord, lo: c.minChord, hi: c.maxChord, min: 0, max: deps.getKeys(), digits: 0 });
    tva.hidden = false;
    tva.innerHTML = `<div class="tva-head">${icon('target')}Target vs result <span class="hint">${st.notes} notes</span></div>${targetVsActualSvg(rows, { width: 320 })}`;
  };

  $<HTMLInputElement>('st-sec-apply-reference-flow').addEventListener('change', (e) => {
    const sec = selected();
    if (!sec?.referencePatternId) return;
    sec.applyReferenceFlow = (e.target as HTMLInputElement).checked;
    deps.onChanged();
  });

  const renderEditor = () => {
    const sec = selected();
    edEl.hidden = !sec;
    if (!sec) return;
    selectedId = sec.id;
    $<HTMLInputElement>('st-sec-name').value = sec.name;
    $<HTMLInputElement>('st-sec-start').value = fmtSectionTime(sec.t0);
    $<HTMLInputElement>('st-sec-end').value = fmtSectionTime(sec.t1);
    $<HTMLInputElement>('st-sec-stars').value = sec.isBreak ? '0' : sec.stars.toFixed(2);
    $<HTMLInputElement>('st-sec-stars').disabled = sec.isBreak;
    $('st-sec-msd').textContent = sec.isBreak ? 'Rest (0 notes)' : `≈ ${rebirthToMsd(sec.stars).toFixed(1)} MSD`;
    patSel.value = sec.pattern;

    const c = sec.constraints ?? {};
    const isBr = sec.isBreak || sec.pattern === 'break';
    $('st-sec-flow-option').hidden = !sec.referencePatternId;
    $('st-sec-flow-label').textContent = sec.referencePatternName ? `Apply reference flow · ${sec.referencePatternName}` : 'Apply reference flow';
    const flow = $<HTMLInputElement>('st-sec-apply-reference-flow');
    flow.checked = sec.applyReferenceFlow === true;
    flow.disabled = isBr;
    $<HTMLInputElement>('st-sec-min-nps').value = c.minNps !== undefined ? String(c.minNps) : '';
    $<HTMLInputElement>('st-sec-max-nps').value = c.maxNps !== undefined ? String(c.maxNps) : '';
    $<HTMLInputElement>('st-sec-min-chord').value = c.minChord !== undefined ? String(c.minChord) : '';
    $<HTMLInputElement>('st-sec-max-chord').value = c.maxChord !== undefined ? String(c.maxChord) : '';
    $<HTMLInputElement>('st-sec-ln').value = c.lnRatio !== undefined ? String(Math.round(c.lnRatio * 100)) : '';
    $<HTMLInputElement>('st-sec-jacks').checked = c.allowJacks === true;
    $<HTMLInputElement>('st-sec-tags').value = (sec.tags ?? []).join(', ');
    for (const id of ['st-sec-min-nps', 'st-sec-max-nps', 'st-sec-min-chord', 'st-sec-max-chord', 'st-sec-ln', 'st-sec-jacks', 'st-sec-tags']) {
      $<HTMLInputElement>(id).disabled = isBr;
    }
    const regenBtn = $<HTMLButtonElement>('st-sec-regen-one');
    regenBtn.disabled = !deps.hasGeneratedChart();
    renderPreview();
    renderIssuesAndResult(sec);
  };

  // ------------------------------------------------------------ timeline (SVG)
  let playheadMs = 0;
  const renderTimeline = () => {
    const dur = deps.getDurationMs();
    if (!sections.length || !(dur > 0)) { timelineEl.innerHTML = ''; return; }
    const res = resolveAll();
    timelineEl.innerHTML = sectionTimelineSvg(sections.map((s, i) => ({
      id: s.id, t0: s.t0, t1: s.t1, mood: s.mood, isBreak: s.isBreak, label: s.name, stars: s.stars,
      issue: res[i]?.issues.some((x) => x.severity === 'warn') ? 'warn' : res[i]?.issues.length ? 'info' : undefined,
    })), dur, { width: Math.max(240, Math.round(timelineEl.clientWidth || 600)), height: 40, selectedId, playheadMs });
  };
  let drag: { index: number; svg: SVGSVGElement } | null = null;
  const svgX = (svg: SVGSVGElement, clientX: number) => {
    const r = svg.getBoundingClientRect();
    return ((clientX - r.left) / Math.max(1, r.width)) * svg.viewBox.baseVal.width;
  };
  timelineEl.addEventListener('pointerdown', (e) => {
    const h = (e.target as Element).closest('[data-boundary]');
    const svg = timelineEl.querySelector('svg');
    if (!h || !svg) return;
    drag = { index: Number(h.getAttribute('data-boundary')), svg };
    timelineEl.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  timelineEl.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const t = timeAtX(svgX(drag.svg, e.clientX), drag.svg.viewBox.baseVal.width, deps.getDurationMs());
    sections = moveBoundary(sections, drag.index, t);
    renderTimeline();
    drag.svg = timelineEl.querySelector('svg')!;
  });
  const endDrag = () => { if (drag) { drag = null; renderAll(); deps.onChanged(); } };
  timelineEl.addEventListener('pointerup', endDrag);
  timelineEl.addEventListener('pointercancel', endDrag);
  timelineEl.addEventListener('click', (e) => {
    const g = (e.target as Element).closest('[data-sec]');
    if (g) { selectedId = g.getAttribute('data-sec'); renderAll(); }
  });
  timelineEl.addEventListener('dblclick', (e) => {
    const svg = timelineEl.querySelector('svg');
    if (svg) deps.seek(timeAtX(svgX(svg, e.clientX), svg.viewBox.baseVal.width, deps.getDurationMs()));
  });
  timelineEl.addEventListener('keydown', (e) => {
    const h = (e.target as Element).closest('[data-boundary]');
    if (h && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const i = Number(h.getAttribute('data-boundary'));
      const beat = 60000 / Math.max(30, deps.getBpm() || 140);
      sections = moveBoundary(sections, i, sections[i].t1 + (e.key === 'ArrowLeft' ? -beat : beat));
      renderAll(); deps.onChanged();
      (timelineEl.querySelector(`[data-boundary="${i}"]`) as HTMLElement | null)?.focus();
      e.preventDefault();
      return;
    }
    const g = (e.target as Element).closest('[data-sec]');
    if (g && (e.key === 'Enter' || e.key === ' ')) { selectedId = g.getAttribute('data-sec'); renderAll(); e.preventDefault(); }
  });
  window.addEventListener('resize', () => { if (partMode) renderTimeline(); });

  const renderList = () => {
    listEl.replaceChildren();
    if (!sections.length) {
      listEl.innerHTML = '<div class="hint">Drop a song to plan sections from the audio analysis and detected breaks, or add custom ranges.</div>';
      return;
    }
    sections.forEach((sec, idx) => {
      const row = document.createElement('div');
      row.className = `sec-row${sec.id === selectedId ? ' on' : ''}${sec.isBreak ? ' is-break' : ''}`;
      const dot = document.createElement('i');
      dot.className = 'sec-dot';
      dot.style.background = MOOD_DOT[sec.mood];

      const info = document.createElement('div');
      info.className = 'sec-info';
      const top = document.createElement('div');
      top.className = 'sec-top';
      const title = document.createElement('strong');
      title.textContent = sec.name;
      const time = document.createElement('span');
      time.className = 'sec-time';
      time.textContent = `${fmtSectionTime(sec.t0)}–${fmtSectionTime(sec.t1)}`;
      top.append(title, time);

      const meta = document.createElement('div');
      meta.className = 'sec-meta';
      const pat = getSectionPattern(sec.pattern);
      const c = sec.constraints ?? {};
      const stat = generatedStats.get(sec.id);
      const rs = resolvedOf(sec.id);
      const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      const star = icon('star', { cls: 'star-ic' });
      const bits = [
        sec.isBreak ? 'Break (0 notes)' : `${star}${sec.stars.toFixed(1)}${rs && Math.abs(rs.stars - sec.stars) >= 0.05 ? ` ${icon('arrow-right', { cls: 'ic-inline' })}${rs.stars.toFixed(1)}` : ''} · ${esc(pat.shortLabel)}`,
        c.minNps !== undefined || c.maxNps !== undefined ? `NPS ${c.minNps ?? '–'}..${c.maxNps ?? '–'}` : '',
        c.maxChord !== undefined ? `C≤${c.maxChord}` : '',
        stat ? `<span class="sec-got">${icon('check', { cls: 'ic-inline' })}${stat.notes}n ${star}${stat.stars.toFixed(1)}</span>` : '',
      ].filter(Boolean);
      meta.innerHTML = bits.join(' · ');
      info.append(top, meta);
      if (rs?.issues.length) {
        const warn = rs.issues.some((x) => x.severity === 'warn');
        const badge = document.createElement('span');
        badge.className = `sec-issue-badge ${warn ? 'warn' : 'info'}`;
        badge.innerHTML = `${icon(warn ? 'alert' : 'info')}${rs.issues.length}`;
        badge.title = rs.issues.map((x) => `${x.message} ${x.resolution}`).join('\n');
        top.append(badge);
      }

      const actions = document.createElement('div');
      actions.className = 'sec-acts';
      const playBtn = document.createElement('button');
      playBtn.type = 'button'; playBtn.className = 'ghost tiny icon-btn'; playBtn.title = 'Seek to section start'; setButtonIcon(playBtn, 'seek');
      playBtn.addEventListener('click', (e) => { e.stopPropagation(); deps.seek(sec.t0); });

      const splitBtn = document.createElement('button');
      splitBtn.type = 'button'; splitBtn.className = 'ghost tiny'; splitBtn.title = 'Split this section in half'; setButtonIcon(splitBtn, 'split', { label: 'Split' });
      splitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sections = splitSection(sections, sec.id, Math.round((sec.t0 + sec.t1) / 2));
        renderAll();
      });
      actions.append(playBtn, splitBtn);

      if (idx < sections.length - 1) {
        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button'; mergeBtn.className = 'ghost tiny'; mergeBtn.title = 'Merge with next section'; setButtonIcon(mergeBtn, 'merge', { label: 'Merge' });
        mergeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          sections = mergeWithNext(sections, sec.id);
          if (!sections.some((x) => x.id === selectedId)) selectedId = sections[0]?.id ?? null;
          renderAll();
        });
        actions.append(mergeBtn);
      }

      if (deps.hasGeneratedChart()) {
        const regBtn = document.createElement('button');
        regBtn.type = 'button'; regBtn.className = 'ghost tiny icon-btn'; regBtn.title = 'Regenerate ONLY this section and stitch into the current chart'; setButtonIcon(regBtn, 'refresh');
        regBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectedId = sec.id;
          renderAll();
          deps.onRegenerateOne(sec.id);
        });
        actions.append(regBtn);
      }

      row.append(dot, info, actions);
      row.addEventListener('click', () => {
        selectedId = sec.id;
        renderAll();
      });
      listEl.append(row);
    });
  };

  const renderAll = () => {
    if (!sections.some((s) => s.id === selectedId)) selectedId = sections[0]?.id ?? null;
    renderList();
    renderEditor();
    renderTimeline();
  };

  const rebuildFromAudio = () => {
    const dur = deps.getDurationMs();
    if (!(dur > 0)) return;
    sections = planSections({
      durationMs: dur,
      bpm: deps.getBpm() || 140,
      offset: deps.getOffset() || 0,
      keys: deps.getKeys(),
      baseStars: deps.getStars(),
      audioProfile: deps.getAudioProfile(),
      breaks: deps.getBreaks(),
      ceiling: deps.getSongCeiling(),
      respectCeiling: deps.isRespectCeiling(),
    });
    generatedStats.clear();
    selectedId = sections[0]?.id ?? null;
    renderAll();
  };

  // Toolbar buttons
  $('st-sec-auto').addEventListener('click', () => {
    rebuildFromAudio();
    deps.toast(`Planned ${sections.length} sections from the audio analysis and ${deps.getBreaks().length} detected breaks.`);
  });
  $('st-sec-split-now').addEventListener('click', () => {
    const now = deps.getPlayheadMs();
    const target = sections.find((s) => now > s.t0 + 1000 && now < s.t1 - 1000);
    if (!target) { deps.toast('Move the playhead inside a section (at least 1s from its edges) to split there.', 'warn'); return; }
    sections = splitSection(sections, target.id, now);
    renderAll();
    deps.toast(`Split "${target.name}" at ${fmtSectionTime(now)}.`);
  });
  $('st-sec-add-range').addEventListener('click', () => {
    const dur = deps.getDurationMs();
    if (!(dur > 0)) return;
    const t0 = Math.max(0, Math.min(dur - 4000, Math.round(deps.getPlayheadMs())));
    const t1 = Math.min(dur, t0 + 12000);
    sections = addManualSection(sections, t0, t1, { stars: deps.getStars(), pattern: 'auto' });
    selectedId = sections.find((s) => s.t0 === t0 && s.t1 === t1)?.id ?? sections[sections.length - 1]?.id ?? null;
    renderAll();
  });

  // Per-section editor bindings
  const commitSec = (fn: (s: SectionSpec) => void) => {
    const sec = selected();
    if (!sec) return;
    fn(sec);
    renderAll();
    deps.onChanged();
  };
  $('st-sec-name').addEventListener('change', () => commitSec((s) => { s.name = $<HTMLInputElement>('st-sec-name').value.trim() || s.name; }));
  const onRangeEdit = () => {
    const sec = selected();
    if (!sec) return;
    const t0 = parseSectionTime($<HTMLInputElement>('st-sec-start').value);
    const t1 = parseSectionTime($<HTMLInputElement>('st-sec-end').value);
    if (t0 === null || t1 === null || t1 <= t0 + 400) { deps.toast('Use valid m:ss start/end times (end > start).', 'warn'); renderEditor(); return; }
    sections = updateSectionRange(sections, sec.id, t0, t1, deps.getDurationMs() || t1);
    renderAll();
  };
  $('st-sec-start').addEventListener('change', onRangeEdit);
  $('st-sec-end').addEventListener('change', onRangeEdit);
  $('st-sec-stars').addEventListener('change', () => commitSec((s) => {
    const v = Number($<HTMLInputElement>('st-sec-stars').value);
    if (Number.isFinite(v) && v >= 0.5 && v <= 12.5) s.stars = +v.toFixed(2);
  }));
  patSel.addEventListener('change', () => commitSec((s) => {
    const pat = patSel.value as SectionPatternId;
    s.pattern = pat;
    s.isBreak = pat === 'break';
    s.mood = s.isBreak ? 'Break' : (s.mood === 'Break' ? 'Groove' : s.mood);
    const p = getSectionPattern(pat);
    if (s.isBreak) {
      s.stars = 0;
      s.constraints = { maxNps: 0, maxChord: 1 };
    } else {
      if (s.stars < 0.5) s.stars = deps.getStars();
      s.constraints = {
        ...(s.constraints ?? {}),
        maxNps: s.constraints?.maxNps === 0 ? undefined : s.constraints?.maxNps,
        lnRatio: p.defaultLnRatio,
      };
    }
  }));

  const optNum = (id: string, lo: number, hi: number): number | undefined => {
    const raw = $<HTMLInputElement>(id).value.trim();
    if (!raw) return undefined;
    const v = Number(raw);
    return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined;
  };
  for (const id of ['st-sec-min-nps', 'st-sec-max-nps', 'st-sec-min-chord', 'st-sec-max-chord', 'st-sec-ln', 'st-sec-jacks']) {
    $(id).addEventListener('change', () => commitSec((s) => {
      const lnPct = optNum('st-sec-ln', 0, 100);
      s.constraints = {
        minNps: optNum('st-sec-min-nps', 0.5, 45),
        maxNps: optNum('st-sec-max-nps', 0.5, 55),
        minChord: optNum('st-sec-min-chord', 1, deps.getKeys()),
        maxChord: optNum('st-sec-max-chord', 1, deps.getKeys()),
        lnRatio: lnPct !== undefined ? +(lnPct / 100).toFixed(2) : undefined,
        allowJacks: $<HTMLInputElement>('st-sec-jacks').checked,
      };
    }));
  }
  $('st-sec-tags').addEventListener('change', () => commitSec((s) => {
    const list = $<HTMLInputElement>('st-sec-tags').value.split(',').map((x) => x.trim()).filter(Boolean);
    s.tags = list.length ? list : undefined;
  }));
  $('st-sec-regen-one').addEventListener('click', () => {
    const sec = selected();
    if (sec) deps.onRegenerateOne(sec.id);
  });

  // Reference chart loader (.osu / .osz) — purely local in-browser
  $<HTMLInputElement>('st-sec-ref-file').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      let osuText = '';
      if (file.name.toLowerCase().endsWith('.osz')) {
        const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
        const k = Object.keys(files).find((n) => n.toLowerCase().endsWith('.osu'));
        if (!k) throw new Error('No .osu file found inside this .osz');
        osuText = strFromU8(files[k]);
      } else {
        osuText = await file.text();
      }
      loadedRef = analyzeReferenceChart(osuText);
      $('st-sec-ref-info').textContent = `${loadedRef.label} · ${loadedRef.msd.toFixed(1)} MSD (${loadedRef.dominantSkillset}) · NPS ${loadedRef.minActiveNps}–${loadedRef.peakNps} · LN ${Math.round(loadedRef.lnRatio * 100)}% · C≤${loadedRef.maxChord}`;
      $('st-sec-ref-bar').hidden = false;
      deps.toast(`Loaded reference chart: ${loadedRef.label}`);
    } catch (err) {
      deps.toast(`Could not read reference chart: ${(err as Error).message}`, 'warn');
    }
    (e.target as HTMLInputElement).value = '';
  });

  const applyRef = (targets: SectionSpec[]) => {
    if (!loadedRef) return;
    const derived = settingsFromReference(loadedRef, deps.getKeys());
    for (const s of targets) {
      if (s.isBreak) continue;
      s.stars = derived.stars;
      s.pattern = derived.pattern;
      s.tags = derived.tags.length ? [...derived.tags] : undefined;
      s.constraints = { ...derived.constraints };
      s.reference = loadedRef;
    }
    renderAll();
    deps.toast(`Applied reference profile (${loadedRef.suggestedPreset}, ★${derived.stars}) to ${targets.length} section${targets.length === 1 ? '' : 's'}.`);
  };
  $('st-sec-ref-apply-one').addEventListener('click', () => { const s = selected(); if (s) applyRef([s]); });
  $('st-sec-ref-apply-all').addEventListener('click', () => applyRef(sections.filter((s) => !s.isBreak)));

  return {
    isPartMode: () => partMode,
    getSections: () => sections.map((s) => ({ ...s, constraints: s.constraints ? { ...s.constraints } : undefined })),
    rebuildFromAudio,
    refreshPreview: () => { renderAll(); },
    updateGeneratedStats: (stats) => {
      if (stats) for (const st of stats) generatedStats.set(st.id, { ...st });
      renderAll();
    },
    resolved: () => resolveAll(),
    tick: (ms) => {
      if (!partMode || Math.abs(ms - playheadMs) < 30) return;
      playheadMs = ms;
      const line = timelineEl.querySelector('.tl-playhead');
      const svg = timelineEl.querySelector('svg');
      const dur = deps.getDurationMs();
      if (line && svg && dur > 0) {
        const x = ((Math.max(0, Math.min(dur, ms)) / dur) * svg.viewBox.baseVal.width).toFixed(1);
        line.setAttribute('x1', x); line.setAttribute('x2', x);
      } else if (svg) renderTimeline();
    },
    applyPatternReference: (ref) => {
      if (!partMode) setMode(true);
      if (!sections.length && deps.getDurationMs() > 0) rebuildFromAudio();
      const idx = sections.findIndex((s) => s.id === selectedId);
      const targetIdx = idx >= 0 ? idx : sections.findIndex((s) => !s.isBreak);
      if (targetIdx < 0) {
        deps.toast('Import a song first to pin a reference pattern to a section.', 'warn');
        return false;
      }
      sections[targetIdx] = applyReferencePatternToSection(sections[targetIdx], ref);
      selectedId = sections[targetIdx].id;
      renderAll();
      deps.onChanged();
      deps.toast(`Applied reference "${ref.name}" (${sections[targetIdx].pattern}) to "${sections[targetIdx].name}".`);
      return true;
    },
  };
}
