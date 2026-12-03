/**
 * Pattern Reference Library UI (`#view-reference`): an interactive osu!mania 1K–18K arrangement
 * handbook & local personal library. Uses pure SVG diagrams (`referencePatternSvg`, `handSplitSvg`)
 * and Web Audio synth audition (`RefAuditionPlayer`), and connects directly to Editor (insert at
 * cursor, rearrange selection keeping timestamps, save selection) and Studio Part-by-Part sections.
 */
import {
  BUILTIN_PATTERN_LIBRARY,
  MUSICAL_USES,
  PATTERN_CATEGORIES,
  adaptPatternToKeys,
  evaluatePatternMetrics,
  filterReferences,
  type AdaptOptions,
  type MusicalUse,
  type PatternCategory,
  type PatternReference,
  type ReferenceMatch,
} from '../analysis/patternlib';
import { icon, setPlayState } from './icons';
import { handSplitSvg, referencePatternSvg } from './svgviz';
import { RefAuditionPlayer } from './refaudition';
import {
  deleteUserRef,
  exportUserRefsJson,
  importChartFileToRef,
  importUserRefsJson,
  listUserRefs,
  saveUserRef,
} from './refstore';

export interface ReferencePanelOpts {
  getEditorKeys: () => number;
  getEditorSelectionCount: () => number;
  suggestFromEditorAudio: (library: readonly PatternReference[]) => ReferenceMatch[] | null;
  onInsertInEditor: (ref: PatternReference, adapt: AdaptOptions) => void;
  onRearrangeSelection: (ref: PatternReference, adapt: AdaptOptions) => void;
  onSaveSelectionFromEditor: () => Promise<PatternReference | null>;
  onApplyToStudioSection: (ref: PatternReference) => void;
  status: (msg: string) => void;
}

export interface ReferencePanelApi {
  refresh: () => void;
  openWithId: (id: string) => void;
  getLibrary: () => PatternReference[];
  suggestFromAudio: () => Promise<ReferenceMatch[] | null>;
  addUserRef: (ref: PatternReference) => Promise<void>;
  setKeys: (keys: number) => void;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

export function renderReferenceMatches(box: HTMLElement, matches: readonly ReferenceMatch[] | null, canApplyFlow: boolean) {
  if (!matches) {
    box.innerHTML = '<div class="muted small">Load audio in the editor first.</div>';
    return;
  }
  if (!matches.length) {
    box.innerHTML = '<div class="muted small">No matches found.</div>';
    return;
  }
  box.innerHTML = matches.map((m) => `
      <div class="ref-sim-row">
        <div class="ref-sim-info">
          <b>${esc(m.ref.name)}</b> <span class="mono small">${Math.round(m.score * 100)}%</span>
          <div class="muted small">${esc(m.reason)}</div>
        </div>
        <div class="ref-sim-btns">
          ${canApplyFlow ? `<button type="button" class="secondary tiny" data-sim-apply="${esc(m.ref.id)}">Apply flow</button>` : ''}
          <button type="button" class="ghost tiny" data-sim-open="${esc(m.ref.id)}">Study</button>
        </div>
      </div>`).join('');
}

export function initReferencePanel(opts: ReferencePanelOpts): ReferencePanelApi {
  const audition = new RefAuditionPlayer();
  let userRefs: PatternReference[] = [];
  let selectedId = BUILTIN_PATTERN_LIBRARY[0].id;
  let previewKeys = Math.max(1, Math.min(18, opts.getEditorKeys() || 4));
  let mirror = false;
  let shift = 0;
  let showFlow = true;
  let showAnti = true;
  let metronome = true;
  let auditionBpm = 165;
  let playheadBeat: number | null = null;

  let filterCat: PatternCategory | 'all' = 'all';
  let filterUse: MusicalUse | 'all' = 'all';
  let filterSource: 'all' | 'builtin' | 'user' = 'all';
  let filterText = '';

  const getLibrary = (): PatternReference[] => [...userRefs, ...BUILTIN_PATTERN_LIBRARY];
  const getSelected = (): PatternReference => {
    const lib = getLibrary();
    return lib.find((r) => r.id === selectedId) ?? lib[0];
  };

  const stopAudition = () => {
    audition.stop({
      onBeat: (b) => { playheadBeat = b; renderStageSvgOnly(); },
      onStop: () => {
        const btn = $('ref-play');
        if (btn) setPlayState(btn, false);
      },
    });
  };

  function renderFilters(): void {
    const catEl = $('ref-cats');
    if (catEl) {
      const items: Array<{ id: PatternCategory | 'all'; label: string }> = [
        { id: 'all', label: `All (${getLibrary().length})` },
        ...PATTERN_CATEGORIES.map((c) => ({
          id: c.id,
          label: `${c.short} (${getLibrary().filter((r) => r.category === c.id).length})`,
        })),
      ];
      catEl.innerHTML = items
        .map((c) => `<button type="button" class="pill-btn${filterCat === c.id ? ' on' : ''}" data-cat="${c.id}">${esc(c.label)}</button>`)
        .join('');
    }
    const useSel = $<HTMLSelectElement>('ref-use');
    if (useSel && !useSel.options.length) {
      useSel.innerHTML = `<option value="all">All musical roles</option>` +
        MUSICAL_USES.map((u) => `<option value="${u.id}">${esc(u.label)}</option>`).join('');
    }
    const keysSel = $<HTMLSelectElement>('ref-keys');
    if (keysSel) {
      if (!keysSel.options.length) {
        keysSel.innerHTML = Array.from({ length: 18 }, (_, i) => `<option value="${i + 1}">${i + 1}K${i + 1 > 10 ? ' (Co-op)' : ''}</option>`).join('');
      }
      keysSel.value = String(previewKeys);
    }
  }

  function renderGrid(): void {
    const grid = $('ref-grid');
    if (!grid) return;
    const list = filterReferences(getLibrary(), {
      category: filterCat,
      use: filterUse,
      source: filterSource,
      text: filterText,
    });
    const countEl = $('ref-count');
    if (countEl) countEl.textContent = `${list.length} / ${getLibrary().length} patterns`;

    if (!list.length) {
      grid.innerHTML = `<div class="ref-empty">${icon('info')} <span>No reference patterns match your current filters.</span></div>`;
      return;
    }
    if (!list.some((r) => r.id === selectedId)) selectedId = list[0].id;

    grid.innerHTML = list
      .map((r) => {
        const adapted = adaptPatternToKeys(r.notes, r.nativeKeys, previewKeys);
        const svg = referencePatternSvg(adapted, previewKeys, {
          width: 144,
          height: 112,
          beats: r.beats,
          showFlow: false,
          showBeatLabels: false,
          title: `${r.name} (${previewKeys}K)`,
        });
        const active = r.id === selectedId ? ' active' : '';
        const badges = [
          `<span class="ref-tag ref-cat-${r.category}">${esc(r.category)}</span>`,
          r.source === 'user' ? `<span class="ref-tag ref-tag-user">saved</span>` : '',
          r.antiPattern ? `<span class="ref-tag ref-tag-contrast">vs bad</span>` : '',
        ].join('');
        return `
          <button type="button" class="ref-card${active}" data-ref-id="${esc(r.id)}">
            <div class="ref-card-svg">${svg}</div>
            <div class="ref-card-meta">
              <div class="ref-card-title">${esc(r.name)}</div>
              <div class="ref-card-sub">${esc(r.aliases.slice(0, 2).join(' · '))}</div>
              <div class="ref-card-tags">${badges}<span class="ref-tag">${r.bpmRange[0]}–${r.bpmRange[1]} BPM</span></div>
            </div>
          </button>`;
      })
      .join('');
  }

  function renderStageSvgOnly(): void {
    const stageSvg = $('ref-stage-svg');
    if (!stageSvg) return;
    const ref = getSelected();
    const adaptedGood = adaptPatternToKeys(ref.notes, ref.nativeKeys, previewKeys, { mirror, shift });
    const hasAnti = !!ref.antiPattern && showAnti;
    const goodSvg = referencePatternSvg(adaptedGood, previewKeys, {
      width: hasAnti ? 228 : 276,
      height: 270,
      beats: ref.beats,
      showFlow,
      showBeatLabels: true,
      playheadBeat,
      title: `${ref.name} (${previewKeys}K)`,
    });

    if (hasAnti && ref.antiPattern) {
      const adaptedBad = adaptPatternToKeys(ref.antiPattern.notes, ref.nativeKeys, previewKeys, { mirror, shift });
      const badSvg = referencePatternSvg(adaptedBad, previewKeys, {
        width: 228,
        height: 270,
        beats: ref.beats,
        showFlow,
        showBeatLabels: true,
        badTone: true,
        title: `${ref.antiPattern.title} (${previewKeys}K)`,
      });
      stageSvg.innerHTML = `
        <div class="ref-compare-pair">
          <div class="ref-compare-col">
            <div class="ref-compare-head good">${icon('check')} Recommended (${previewKeys}K)</div>
            ${goodSvg}
          </div>
          <div class="ref-compare-col">
            <div class="ref-compare-head bad">${icon('alert')} ${esc(ref.antiPattern.title)}</div>
            ${badSvg}
          </div>
        </div>`;
    } else {
      stageSvg.innerHTML = goodSvg;
    }
  }

  function renderDetail(): void {
    const ref = getSelected();
    if (!ref) return;
    const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, previewKeys, { mirror, shift });
    const m = evaluatePatternMetrics(adapted, previewKeys, auditionBpm, ref.beats);

    const titleEl = $('ref-detail-title');
    if (titleEl) titleEl.textContent = ref.name;
    const aliasEl = $('ref-detail-aliases');
    if (aliasEl) {
      aliasEl.textContent = `${ref.aliases.join(' · ')} · native ${ref.nativeKeys}K → viewing ${previewKeys}K`;
    }
    const handsEl = $('ref-detail-hands');
    if (handsEl) handsEl.innerHTML = handSplitSvg(previewKeys, { width: 136, height: 22 });

    renderStageSvgOnly();

    const bpmInput = $<HTMLInputElement>('ref-bpm');
    if (bpmInput) bpmInput.value = String(auditionBpm);
    const bpmOut = $('ref-bpm-v');
    if (bpmOut) bpmOut.textContent = `${auditionBpm} BPM`;

    const antiBtn = $('ref-toggle-anti');
    if (antiBtn) {
      antiBtn.hidden = !ref.antiPattern;
      antiBtn.classList.toggle('on', showAnti);
    }
    const flowBtn = $('ref-toggle-flow');
    if (flowBtn) flowBtn.classList.toggle('on', showFlow);
    const mirrorBtn = $('ref-toggle-mirror');
    if (mirrorBtn) mirrorBtn.classList.toggle('on', mirror);
    const shiftBadge = $('ref-shift-v');
    if (shiftBadge) shiftBadge.textContent = shift === 0 ? '0' : `${shift > 0 ? '+' : ''}${shift}`;
    const delBtn = $('ref-delete');
    if (delBtn) delBtn.hidden = ref.source !== 'user';

    const selCount = opts.getEditorSelectionCount();
    const rearrBtn = $<HTMLButtonElement>('ref-apply-sel');
    if (rearrBtn) {
      rearrBtn.disabled = selCount === 0;
      rearrBtn.title = selCount > 0
        ? `Rearrange ${selCount} selected Editor notes using this pattern's lane flow (timestamps unchanged)`
        : 'Select notes in Editor first to rearrange their lane flow';
    }

    const metricsEl = $('ref-metrics');
    if (metricsEl) {
      const handLabel = previewKeys > 10 ? 'P1 / P2' : 'L / R';
      metricsEl.innerHTML = `
        <div class="ref-stat"><span>NPS @ ${auditionBpm}</span><b>${m.nps.toFixed(1)}</b></div>
        <div class="ref-stat"><span>Avg / Max Chord</span><b>${m.meanChord.toFixed(2)} / ${m.maxChord}</b></div>
        <div class="ref-stat"><span>LN Share</span><b>${Math.round(m.lnRatio * 100)}%</b></div>
        <div class="ref-stat"><span>${handLabel} Balance</span><b>${Math.round(m.leftShare * 100)} / ${Math.round(m.rightShare * 100)}%</b></div>
        <div class="ref-stat"><span>Min Lane Gap</span><b>${m.minSameLaneMs != null ? `${Math.round(m.minSameLaneMs)} ms` : 'none'}</b></div>
        <div class="ref-stat"><span>2K Flow / Strain</span><b>${Math.round(m.kinematics.flowScore)} / ${m.kinematics.asymmetricStrain.toFixed(2)}</b></div>`;
    }

    const guideEl = $('ref-guide');
    if (guideEl) {
      const useChips = ref.musicalUse.map((u) => `<span class="ref-chip">${esc(u)}</span>`).join('');
      const tagChips = ref.v32Tags.map((t) => `<span class="ref-chip mono">${esc(t)}</span>`).join('');
      const antiBox = ref.antiPattern
        ? `<div class="ref-guide-block ref-guide-warn">
            <div class="ref-guide-k">${icon('alert')} Why the bad version fails</div>
            <p>${esc(ref.antiPattern.flaw)}</p>
            <p class="ref-fix-note"><b>Fix:</b> ${esc(ref.antiPattern.fixNote)}</p>
          </div>`
        : '';
      guideEl.innerHTML = `
        <div class="ref-guide-block">
          <div class="ref-guide-k">${icon('music')} Musical context</div>
          <p>${esc(ref.summary)}</p>
          <p>${esc(ref.whyItWorks)}</p>
          <div class="ref-chips">${useChips} ${tagChips}</div>
        </div>
        <div class="ref-guide-block">
          <div class="ref-guide-k">${icon('hands')} Fingering &amp; hand mechanics</div>
          <p>${esc(ref.fingering)}</p>
        </div>
        <div class="ref-guide-block">
          <div class="ref-guide-k">${icon('shield')} Modding pitfalls</div>
          <p>${esc(ref.pitfalls)}</p>
        </div>
        ${antiBox}`;
    }
  }

  function renderAll(): void {
    renderFilters();
    renderGrid();
    renderDetail();
  }

  // Event wiring
  $('ref-cats')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-cat]');
    if (!b) return;
    filterCat = b.dataset.cat as PatternCategory | 'all';
    renderAll();
  });

  $<HTMLSelectElement>('ref-use')?.addEventListener('change', (e) => {
    filterUse = (e.target as HTMLSelectElement).value as MusicalUse | 'all';
    renderAll();
  });

  $<HTMLSelectElement>('ref-source')?.addEventListener('change', (e) => {
    filterSource = (e.target as HTMLSelectElement).value as 'all' | 'builtin' | 'user';
    renderAll();
  });

  $<HTMLInputElement>('ref-search')?.addEventListener('input', (e) => {
    filterText = (e.target as HTMLInputElement).value;
    renderGrid();
    renderDetail();
  });

  $<HTMLSelectElement>('ref-keys')?.addEventListener('change', (e) => {
    stopAudition();
    previewKeys = Math.max(1, Math.min(18, Number((e.target as HTMLSelectElement).value) || 4));
    shift = 0;
    renderAll();
  });

  $('ref-grid')?.addEventListener('click', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('[data-ref-id]');
    if (!card?.dataset.refId) return;
    stopAudition();
    selectedId = card.dataset.refId;
    const ref = getSelected();
    auditionBpm = Math.round((ref.bpmRange[0] + ref.bpmRange[1]) / 2);
    mirror = false;
    shift = 0;
    renderGrid();
    renderDetail();
  });

  $('ref-toggle-mirror')?.addEventListener('click', () => {
    mirror = !mirror;
    renderDetail();
  });
  $('ref-shift-left')?.addEventListener('click', () => {
    shift = ((shift - 1) % previewKeys + previewKeys) % previewKeys;
    renderDetail();
  });
  $('ref-shift-right')?.addEventListener('click', () => {
    shift = (shift + 1) % previewKeys;
    renderDetail();
  });
  $('ref-toggle-flow')?.addEventListener('click', () => {
    showFlow = !showFlow;
    renderDetail();
  });
  $('ref-toggle-anti')?.addEventListener('click', () => {
    showAnti = !showAnti;
    renderDetail();
  });
  $<HTMLInputElement>('ref-metro')?.addEventListener('change', (e) => {
    metronome = (e.target as HTMLInputElement).checked;
  });
  $<HTMLInputElement>('ref-bpm')?.addEventListener('input', (e) => {
    auditionBpm = Math.max(60, Math.min(300, Number((e.target as HTMLInputElement).value) || 160));
    renderDetail();
  });

  const playBtn = $('ref-play');
  if (playBtn) {
    setPlayState(playBtn, false);
    playBtn.addEventListener('click', () => {
      if (audition.isPlaying()) {
        stopAudition();
        return;
      }
      const ref = getSelected();
      const adapted = adaptPatternToKeys(ref.notes, ref.nativeKeys, previewKeys, { mirror, shift });
      setPlayState(playBtn, true);
      audition.play(
        adapted,
        previewKeys,
        auditionBpm,
        ref.beats,
        {
          onBeat: (b) => { playheadBeat = b; renderStageSvgOnly(); },
          onStop: () => setPlayState(playBtn, false),
        },
        metronome,
      );
    });
  }

  $('ref-insert-editor')?.addEventListener('click', () => {
    stopAudition();
    opts.onInsertInEditor(getSelected(), { mirror, shift });
  });

  $('ref-apply-sel')?.addEventListener('click', () => {
    stopAudition();
    opts.onRearrangeSelection(getSelected(), { mirror, shift });
  });

  $('ref-apply-studio')?.addEventListener('click', () => {
    stopAudition();
    opts.onApplyToStudioSection(getSelected());
  });

  $('ref-save-from-editor')?.addEventListener('click', async () => {
    try {
      const saved = await opts.onSaveSelectionFromEditor();
      if (!saved) return;
      await addUserRef(saved);
    } catch (err) {
      opts.status(`Could not save reference: ${(err as Error).message}`);
    }
  });

  $('ref-delete')?.addEventListener('click', async () => {
    const ref = getSelected();
    if (ref.source !== 'user') return;
    await deleteUserRef(ref.id);
    userRefs = userRefs.filter((r) => r.id !== ref.id);
    selectedId = getLibrary()[0].id;
    renderAll();
    opts.status(`Deleted personal reference "${ref.name}".`);
  });

  // Import local .osu / .osz chart into personal browser library
  const chartFileInput = $<HTMLInputElement>('ref-import-chart-file');
  $('ref-import-chart')?.addEventListener('click', () => chartFileInput?.click());
  chartFileInput?.addEventListener('change', async () => {
    const f = chartFileInput.files?.[0];
    chartFileInput.value = '';
    if (!f) return;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const saved = await importChartFileToRef(f.name, bytes);
      userRefs = [saved, ...userRefs.filter((r) => r.id !== saved.id)];
      selectedId = saved.id;
      previewKeys = saved.nativeKeys;
      renderAll();
      opts.status(`Imported "${saved.name}" (${saved.nativeKeys}K) into your local Reference Library.`);
    } catch (err) {
      opts.status(`Import failed: ${(err as Error).message}`);
    }
  });

  // Export / Import personal JSON library
  $('ref-export-json')?.addEventListener('click', () => {
    if (!userRefs.length) {
      opts.status('No personal saved references to export yet.');
      return;
    }
    const json = exportUserRefsJson(userRefs);
    const blob = new Blob([json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'maniamap-reference-library.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    opts.status(`Exported ${userRefs.length} personal reference pattern(s).`);
  });

  const jsonFileInput = $<HTMLInputElement>('ref-import-json-file');
  $('ref-import-json')?.addEventListener('click', () => jsonFileInput?.click());
  jsonFileInput?.addEventListener('change', async () => {
    const f = jsonFileInput.files?.[0];
    jsonFileInput.value = '';
    if (!f) return;
    try {
      const text = await f.text();
      const imported = await importUserRefsJson(text);
      userRefs = await listUserRefs();
      if (imported.length) selectedId = imported[0].id;
      renderAll();
      opts.status(`Imported ${imported.length} personal reference pattern(s).`);
    } catch (err) {
      opts.status(`JSON import failed: ${(err as Error).message}`);
    }
  });

  async function addUserRef(ref: PatternReference): Promise<void> {
    const saved = await saveUserRef(ref);
    userRefs = [saved, ...userRefs.filter((r) => r.id !== saved.id)];
    selectedId = saved.id;
    previewKeys = saved.nativeKeys;
    renderAll();
    opts.status(`Saved "${saved.name}" to your local Reference Library.`);
  }

  const userRefsReady = listUserRefs().then((rows) => {
    userRefs = rows;
    renderAll();
  });
  const suggestFromAudio = async () => {
    await userRefsReady;
    return opts.suggestFromEditorAudio(getLibrary());
  };
  const openWithId = (id: string) => {
    const ref = getLibrary().find((r) => r.id === id);
    if (ref) {
      stopAudition();
      selectedId = id;
      auditionBpm = Math.round((ref.bpmRange[0] + ref.bpmRange[1]) / 2);
      if (!filterReferences([ref], { category: filterCat, use: filterUse, source: filterSource, text: filterText }).length) {
        filterCat = filterUse = filterSource = 'all';
        filterText = '';
        const search = $<HTMLInputElement>('ref-search');
        if (search) search.value = '';
        const source = $<HTMLSelectElement>('ref-source');
        if (source) source.value = 'all';
        const scene = $<HTMLSelectElement>('ref-use');
        if (scene) scene.value = 'all';
      }
    }
    renderAll();
  };
  $('ref-suggest-audio')?.addEventListener('click', async () => {
    const box = $('ref-audio-matches');
    if (box) renderReferenceMatches(box, await suggestFromAudio(), false);
  });
  $('ref-audio-matches')?.addEventListener('click', (e) => {
    const button = (e.target as HTMLElement).closest<HTMLElement>('[data-sim-open]');
    if (button?.dataset.simOpen) openWithId(button.dataset.simOpen);
  });
  renderAll();

  return {
    refresh: () => renderDetail(),
    openWithId,
    getLibrary,
    suggestFromAudio,
    addUserRef,
    setKeys: (k: number) => {
      const nextK = Math.max(1, Math.min(18, Math.round(k)));
      if (nextK !== previewKeys) {
        previewKeys = nextK;
        shift = 0;
        renderAll();
      }
    },
  };
}
