/**
 * Studio Part-by-Part (Section-by-Section) Controller.
 *
 * Lets the user split/merge/edit custom sections (seeded from Audio Intelligence + MusicCues.breaks),
 * choose specific patterns with a live 1K–18K visual key-pattern example preview, load a local
 * reference chart (.osu / .osz), configure strict constraints (Min/Max NPS, Min/Max Chord, LN %,
 * Allow Jacks), and regenerate any single section while keeping all other sections intact.
 */
import { unzipSync, strFromU8 } from 'fflate';
import {
  SECTION_PATTERNS, getSectionPattern, buildPatternExample, analyzeReferenceChart, settingsFromReference,
  planSections, splitSection, mergeWithNext, updateSectionRange, addManualSection,
  fmtSectionTime, parseSectionTime,
  type SectionSpec, type SectionPatternId, type ReferenceChartProfile,
} from '../ai/sections';
import { rebirthToMsd } from '../analysis/msd';
import type { AudioProfile } from '../automap/audiofeatures';
import type { SongCeilingProfile } from '../automap/songceiling';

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
  updateGeneratedStats: (stats?: { id: string; notes: number; stars: number }[]) => void;
}

const MOOD_DOT: Record<SectionSpec['mood'], string> = {
  Calm: '#38bdf8',
  Groove: '#818cf8',
  Build: '#f59e0b',
  Climax: '#ff5fa8',
  Break: '#94a3b8',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Draw a crisp miniature 1K–18K playfield example of a pattern onto a HiDPI canvas. */
function drawPatternPreview(canvas: HTMLCanvasElement, pattern: SectionPatternId, keys: number) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 152;
  const H = canvas.clientHeight || 110;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0e1118';
  ctx.fillRect(0, 0, W, H);

  const K = Math.max(1, Math.min(18, Math.round(keys)));
  const padX = 6;
  const playW = W - padX * 2;
  const colW = playW / K;
  const notes = buildPatternExample(pattern, K);

  // Lane dividers & subtle 4-hand coop center divider for 11K..18K
  for (let c = 0; c <= K; c++) {
    const x = padX + c * colW;
    ctx.strokeStyle = K > 10 && c === Math.floor(K / 2) ? 'rgba(255, 95, 168, 0.55)' : 'rgba(255,255,255,0.08)';
    ctx.lineWidth = K > 10 && c === Math.floor(K / 2) ? 1.5 : 1;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  // Beat grid lines
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  ctx.lineWidth = 1;
  for (let b = 1; b <= 4; b++) {
    const y = H - (b / 4.5) * (H - 14) - 8;
    ctx.beginPath(); ctx.moveTo(padX, y); ctx.lineTo(W - padX, y); ctx.stroke();
  }

  if (!notes.length) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
    ctx.font = '600 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('BREAK / REST (0 notes)', W / 2, H / 2 + 3);
    return;
  }

  const tMin = 200;
  const tSpan = 3200; // 8 beats at 150 BPM
  const yOf = (t: number) => H - 10 - ((t - tMin) / tSpan) * (H - 18);
  const noteColor = (col: number) => {
    if (K % 2 === 1 && col === Math.floor(K / 2)) return '#fbbf24';
    const local = K > 10 ? col % Math.floor(K / 2) : col;
    return local % 2 === 0 ? '#60a5fa' : '#f472b6';
  };

  // Draw LN bodies first
  for (const n of notes) {
    if (n.endTime === undefined) continue;
    const x = padX + n.column * colW + Math.max(1, colW * 0.14);
    const w = Math.max(2, colW - Math.max(2, colW * 0.28));
    const y0 = yOf(n.time);
    const y1 = yOf(n.endTime);
    ctx.fillStyle = 'rgba(203, 213, 225, 0.35)';
    ctx.fillRect(x, Math.min(y0, y1), w, Math.max(2, Math.abs(y0 - y1)));
  }
  // Draw note heads
  const headH = Math.max(3, Math.min(5.5, colW * 0.32));
  for (const n of notes) {
    const x = padX + n.column * colW + Math.max(1, colW * 0.08);
    const w = Math.max(2.5, colW - Math.max(2, colW * 0.16));
    const y = yOf(n.time);
    ctx.fillStyle = noteColor(n.column);
    ctx.fillRect(x, y - headH / 2, w, headH);
  }
  // Judgement line
  ctx.fillStyle = 'rgba(255, 95, 168, 0.7)';
  ctx.fillRect(padX, H - 7, playW, 2);
}

export function initSectionPanel(deps: SectionPanelDeps): SectionPanelApi {
  let partMode = false;
  let sections: SectionSpec[] = [];
  let selectedId: string | null = null;
  let loadedRef: ReferenceChartProfile | null = null;
  const generatedStats = new Map<string, { notes: number; stars: number }>();

  const panel = $('st-sections-panel');
  const modeWrap = $('st-gen-mode');
  const listEl = $('st-sec-list');
  const edEl = $('st-sec-editor');
  const patSel = $<HTMLSelectElement>('st-sec-pattern');
  const previewCanvas = $<HTMLCanvasElement>('st-sec-preview');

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
    drawPatternPreview(previewCanvas, sec.pattern, deps.getKeys());
  };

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
  };

  const renderList = () => {
    listEl.replaceChildren();
    if (!sections.length) {
      listEl.innerHTML = '<div class="hint">Drop a song to auto-plan sections from Audio Intelligence &amp; detected breaks, or add custom ranges.</div>';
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
      const bits = [
        sec.isBreak ? 'Break (0 notes)' : `★${sec.stars.toFixed(1)} · ${pat.shortLabel}`,
        c.minNps !== undefined || c.maxNps !== undefined ? `NPS ${c.minNps ?? '–'}..${c.maxNps ?? '–'}` : '',
        c.maxChord !== undefined ? `C≤${c.maxChord}` : '',
        stat ? `→ ${stat.notes}n (${stat.stars.toFixed(1)}★)` : '',
      ].filter(Boolean);
      meta.textContent = bits.join(' · ');
      info.append(top, meta);

      const actions = document.createElement('div');
      actions.className = 'sec-acts';
      const playBtn = document.createElement('button');
      playBtn.type = 'button'; playBtn.className = 'ghost tiny'; playBtn.textContent = '▶'; playBtn.title = 'Seek to section start';
      playBtn.addEventListener('click', (e) => { e.stopPropagation(); deps.seek(sec.t0); });

      const splitBtn = document.createElement('button');
      splitBtn.type = 'button'; splitBtn.className = 'ghost tiny'; splitBtn.textContent = 'Split'; splitBtn.title = 'Split this section in half';
      splitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sections = splitSection(sections, sec.id, Math.round((sec.t0 + sec.t1) / 2));
        renderAll();
      });
      actions.append(playBtn, splitBtn);

      if (idx < sections.length - 1) {
        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button'; mergeBtn.className = 'ghost tiny'; mergeBtn.textContent = 'Merge↓'; mergeBtn.title = 'Merge with next section';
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
        regBtn.type = 'button'; regBtn.className = 'ghost tiny'; regBtn.textContent = '↻'; regBtn.title = 'Regenerate ONLY this section and stitch into the current chart';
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
    deps.toast(`Planned ${sections.length} sections from Audio Intelligence & ${deps.getBreaks().length} detected breaks.`);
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
      if (stats) for (const st of stats) generatedStats.set(st.id, { notes: st.notes, stars: st.stars });
      renderAll();
    },
  };
}
