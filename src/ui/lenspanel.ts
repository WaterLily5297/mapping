/**
 * Lens tab of the Editor (auv1 PHASE_R §6.3) and the range regeneration flow (§6.2).
 *
 * The working lens is a copy of the picked one; nothing is saved until "Save" (built-ins stay
 * read-only). The target tension curve belongs to the song: it is stored by audio SHA-256 in
 * IndexedDB and edited on the waveform column (`Editor.tensionTarget`). Regeneration sends the
 * working lens, the curve and the chart around the range to `/api/auv1/*` and shows the
 * candidates as outlines in the Editor.
 */
import { BUILTIN_PATTERN_LIBRARY, type PatternReference } from '../analysis/patternlib';
import { barRangeMs, barStarts, encodeEvents, int32ToBase64, nearestBar, refProblem, type Auv1Done, type Auv1Ref, type Auv1RedLine } from '../ai/auv1';
import { makeNote } from '../core/beatmap';
import { redLines } from '../core/timing';
import type { AudioPlayer } from './audio';
import { auv1Status, cancelRequest, generate, prepareSong, regenerate } from './auv1client';
import type { Editor, TensionPoint } from './editor';
import {
  deleteLens,
  deleteTensionCurve,
  exportLens,
  importLens,
  listLenses,
  loadTensionCurve,
  retargetTensionCurve,
  saveLens,
  saveTensionCurve,
  writeLens,
  writeTensionCurve,
  LensFormatError,
  TENSION_FORMAT,
  type ChartLens,
  type LensEntry,
  type LensPattern,
  type TensionCurveFile,
} from './lensstore';
import { listUserRefs } from './refstore';

interface Deps {
  editor: Editor;
  audio: AudioPlayer;
  status: (msg: string) => void;
  renderRange: () => void;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clone = <T>(x: T): T => structuredClone(x);

export function initLensPanel({ editor, audio, status, renderRange }: Deps) {
  let entries: LensEntry[] = [];
  let pickedId = 'builtin:balanced';
  let working: ChartLens | null = null;
  let userRefs: PatternReference[] = [];
  let song: { bytes: Uint8Array; sha: string; prepared: string | null } | null = null;
  let running: { abort: AbortController; request: string | null } | null = null;
  /** the reference chart picked for this session (never stored in the lens) */
  let refChart: { name: string; text: string } | null = null;

  const msg = (text: string, warn = false) => {
    const p = $('lens-msg');
    p.hidden = !text;
    p.textContent = text;
    p.classList.toggle('warn', warn);
  };
  const report = (err: unknown) => {
    const text = err instanceof LensFormatError ? `Not a valid lens: ${err.message}` : (err as Error).message;
    msg(text, true);
  };

  // ---------------------------------------------------------------- availability

  async function refreshStatus() {
    const s = await auv1Status();
    $('lens-avail').textContent = s.available ? `auv1 ready (${s.device}${s.model_revision ? `, ${s.model_revision}` : ''})` : (s.problem ?? 'auv1 is not available');
    $<HTMLButtonElement>('lens-run').disabled = !s.available;
  }

  // ---------------------------------------------------------------- lens list and editing

  async function refreshList(selectId = pickedId) {
    entries = await listLenses();
    const sel = $<HTMLSelectElement>('lens-pick');
    sel.innerHTML = '';
    for (const e of entries) {
      const o = document.createElement('option');
      o.value = e.id;
      o.textContent = e.builtin ? e.lens.name : `${e.lens.name} (saved)`;
      sel.append(o);
    }
    pick(entries.some((e) => e.id === selectId) ? selectId : entries[0].id);
  }

  function pick(id: string) {
    const e = entries.find((x) => x.id === id);
    if (!e) return;
    pickedId = id;
    working = clone(e.lens);
    $<HTMLSelectElement>('lens-pick').value = id;
    $<HTMLButtonElement>('lens-delete').disabled = e.builtin;
    msg(e.warnings.join(' '), e.warnings.length > 0);
    render();
  }

  const sliders: [string, (l: ChartLens) => number, (l: ChartLens, v: number) => void][] = [
    ['lens-ref-strength', (l) => l.reference.strength, (l, v) => { l.reference.strength = v; }],
    ['lens-art-dump', (l) => l.articulation.dump, (l, v) => { l.articulation.dump = v; }],
    ['lens-art-ln', (l) => l.articulation.ln, (l, v) => { l.articulation.ln = v; }],
    ['lens-art-space', (l) => l.articulation.space, (l, v) => { l.articulation.space = v; }],
    ['lens-t-gain', (l) => l.tension.gain, (l, v) => { l.tension.gain = v; }],
    ['lens-t-contrast', (l) => l.tension.contrast, (l, v) => { l.tension.contrast = v; }],
    ['lens-t-floor', (l) => l.tension.floor, (l, v) => { l.tension.floor = v; }],
  ];
  const groups = ['low', 'perc', 'voice', 'high'] as const;

  const showVal = (input: HTMLInputElement) => {
    const v = Number(input.value);
    (input.nextElementSibling as HTMLElement).textContent = input.id === 'lens-ref-strength' ? `${Math.round(v * 100)}%` : v.toFixed(2);
  };

  function render() {
    if (!working) return;
    for (const [id, get] of sliders) {
      const i = $<HTMLInputElement>(id);
      i.value = String(get(working));
      showVal(i);
    }
    const p = working.priority;
    $<HTMLSelectElement>('lens-prio-mode').value = p.mode;
    for (const g of groups) {
      const i = $<HTMLInputElement>(`lens-prio-${g}`);
      i.disabled = p.mode === 'auto';
      i.value = String(p.mode === 'groups' ? p[g] : 0.25);
      showVal(i);
    }
    $<HTMLInputElement>('lens-cands').value = String(working.candidates);
    renderChips();
  }

  function renderChips() {
    const box = $('lens-ref-chips');
    box.innerHTML = '';
    for (const p of working?.reference.patterns ?? []) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.title = 'Remove';
      const ref = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === p.id) ?? userRefs.find((r) => r.id === p.id);
      chip.textContent = `${ref?.name ?? p.id} ×`;
      chip.addEventListener('click', () => {
        if (!working) return;
        working.reference.patterns = working.reference.patterns.filter((x) => x.id !== p.id);
        renderChips();
      });
      box.append(chip);
    }
    if (!working?.reference.patterns.length) box.textContent = 'none';
  }

  async function refreshRefs() {
    userRefs = await listUserRefs();
    const sel = $<HTMLSelectElement>('lens-ref-add');
    sel.innerHTML = '';
    for (const r of [...BUILTIN_PATTERN_LIBRARY, ...userRefs]) {
      const o = document.createElement('option');
      o.value = r.id;
      o.textContent = r.source === 'user' ? `${r.name} (yours)` : r.name;
      sel.append(o);
    }
  }

  function addReference() {
    if (!working) return;
    const id = $<HTMLSelectElement>('lens-ref-add').value;
    const builtin = BUILTIN_PATTERN_LIBRARY.find((r) => r.id === id);
    const user = userRefs.find((r) => r.id === id);
    if (working.reference.patterns.some((p) => p.id === id)) return;
    if (working.reference.patterns.length >= 16) return msg('A lens holds at most 16 reference patterns.', true);
    let pattern: LensPattern;
    if (builtin) pattern = { id, source: 'builtin' };
    else if (user && $<HTMLInputElement>('lens-ref-own').checked) {
      pattern = {
        id,
        source: 'user',
        origin: 'drawn',
        nativeKeys: user.nativeKeys,
        beats: user.beats,
        notes: user.notes.map((n) => (n.lnBeats ? { beat: n.beat, col: n.col, lnBeats: n.lnBeats } : { beat: n.beat, col: n.col })),
      };
    } else return msg('Patterns taken from other charts are not embedded in a lens. Tick "my own pattern" only for patterns you made.', true);
    working.reference.patterns = [...working.reference.patterns, pattern];
    renderChips();
    msg('');
  }

  // ---------------------------------------------------------------- import / export

  async function importText(input: string | Uint8Array) {
    const e = await importLens(input);
    await refreshList(e.id);
    msg(e.warnings.length ? e.warnings.join(' ') : `Imported "${e.lens.name}".`, e.warnings.length > 0);
  }

  // ---------------------------------------------------------------- song and tension curve

  async function currentSong() {
    const bytes = audio.bytes;
    if (!bytes) throw new Error('Load the song first.');
    if (song?.bytes !== bytes) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      song = { bytes, sha: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''), prepared: null };
    }
    return song;
  }

  /** Load the song's saved curve into the Editor when the Editor has none. */
  async function syncCurve() {
    if (!audio.bytes || editor.tensionTarget.length) return;
    const s = await currentSong();
    const saved = await loadTensionCurve(s.sha);
    if (!saved) return;
    const fitted = retargetTensionCurve(saved.value, s.sha, audio.durationMs);
    editor.tensionTarget = fitted.value.points;
    showCurveCount();
    if (fitted.warnings.length) msg(fitted.warnings.join(' '), true);
  }

  function curveFile(points: TensionPoint[], sha: string): TensionCurveFile {
    return { format: TENSION_FORMAT, version: 1, audio_sha256: sha, duration_ms: audio.durationMs, points, interp: 'linear' };
  }

  editor.onTensionChange = () => {
    showCurveCount();
    void (async () => {
      if (!audio.bytes || !(audio.durationMs > 0)) return status('The tension curve is not saved until a song is loaded.');
      const s = await currentSong();
      if (editor.tensionTarget.length) await saveTensionCurve(curveFile(editor.tensionTarget, s.sha));
      else await deleteTensionCurve(s.sha);
    })().catch(report);
  };

  function seedFromChart() {
    const t = editor.chartTension();
    if (!t || !t.times.length) return msg(editor.tensionProblem ?? 'The chart has no notes to measure.', true);
    const reds = timing();
    const starts = new Set(barStarts(reds, t.times[t.times.length - 1]).map((x) => Math.round(x)));
    const pts: TensionPoint[] = [];
    for (let b = 0; b < t.times.length; b++) {
      if (b === 0 || b === t.times.length - 1 || starts.has(t.times[b])) {
        const ms = Math.min(Math.max(0, t.times[b]), audio.durationMs || Infinity);
        if (!pts.length || ms > pts[pts.length - 1][0]) pts.push([ms, Math.round(t.tau[b] * 1000) / 1000]);
      }
    }
    editor.setTensionTarget(pts, 'tension curve from the chart');
  }

  // ---------------------------------------------------------------- regeneration

  const timing = (): Auv1RedLine[] => redLines(editor.map).map((r) => ({ time: r.time, beatLength: r.beatLength, meter: Math.max(1, Math.round(r.meter)) }));

  /** The `ref` to send, or null when no reference chart is chosen. Throws on a half-filled bar range. */
  function refRequest(): Auv1Ref | null {
    if (!refChart) return null;
    const from = $<HTMLInputElement>('lens-ref-osu-from').value.trim();
    const to = $<HTMLInputElement>('lens-ref-osu-to').value.trim();
    if (!from && !to) return { osu_text: refChart.text };
    if (!from || !to) throw new Error('Give both the start and end bar of the reference, or leave both blank for the first 16 bars.');
    const ref: Auv1Ref = { osu_text: refChart.text, bar_range: [Number(from), Number(to)] };
    const problem = refProblem(ref);
    if (problem) throw new Error(problem);
    return ref;
  }

  function showRefChart() {
    $('lens-ref-osu-name').textContent = refChart ? refChart.name : 'no reference chart';
    $('lens-ref-osu-clear').hidden = !refChart;
  }

  /** What serve.py said about the reference, for the status line. */
  function refSummary(done: Auv1Done, sent: boolean): string {
    if (!sent) return '';
    if (!done.ref_applied) return ' · reference not applied';
    const parts = [' · reference applied'];
    if (done.ref_strength !== undefined) parts.push(`strength ${+done.ref_strength.toFixed(3)}`);
    if (done.ref_dropped_bars !== undefined) parts.push(`${done.ref_dropped_bars} bar${done.ref_dropped_bars === 1 ? '' : 's'} dropped`);
    if (done.ref_style) parts.push(`style [${done.ref_style.map((x) => +x.toFixed(3)).join(', ')}]`);
    return parts.join(' · ');
  }

  async function run() {
    if (running) return;
    if (!working) return;
    const scope = document.querySelector<HTMLInputElement>('input[name="lens-scope"]:checked')?.value ?? 'range';
    const reds = timing();
    if (!reds.length) return msg('The chart needs a red line (Timing tab) before regenerating.', true);
    const songLen = audio.durationMs || editor.lastNoteTime();
    const starts = barStarts(reds, songLen);
    if (!starts.length) return msg('No bar of the timing falls inside the song.', true);
    let bars: [number, number];
    if (scope === 'range') {
      if (editor.rangeA === null && editor.rangeB === null) return msg('Set a range first (Auto-map tab: Start / End = now).', true);
      const b0 = nearestBar(starts, Math.min(editor.rangeA ?? 0, editor.rangeB ?? Infinity));
      let b1 = nearestBar(starts, Math.max(editor.rangeA ?? 0, editor.rangeB ?? songLen));
      if (b1 <= b0) b1 = b0 + 1;
      bars = [b0, Math.min(b1, starts.length)];
    } else bars = [0, starts.length];
    const [lo, hi] = barRangeMs(starts, bars);
    editor.rangeA = Math.round(lo);
    editor.rangeB = Math.round(hi);
    renderRange();

    let lens: string;
    let tension: string | undefined;
    try {
      lens = writeLens({ ...working, candidates: Number($<HTMLInputElement>('lens-cands').value) });
    } catch (err) {
      return report(err);
    }
    const s = await currentSong();
    if (editor.tensionTarget.length) tension = writeTensionCurve(curveFile(editor.tensionTarget, s.sha));
    let ref: Auv1Ref | null;
    try {
      ref = refRequest();
    } catch (err) {
      return report(err);
    }
    const seed = Number($<HTMLInputElement>('lens-seed').value);
    const candidates = Number($<HTMLInputElement>('lens-cands').value);

    const abort = new AbortController();
    running = { abort, request: null };
    editor.regenStarted = performance.now();
    editor.showCandidates([lo, hi], []);
    $('lens-cancel').hidden = false;
    $('lens-status').textContent = 'running…';
    msg('');
    const ctxNotes = editor.map.notes.filter((n) => n.time >= lo - 8000 && n.time < hi + 8000);
    try {
      if (!s.prepared) {
        s.prepared = await prepareSong(s.bytes, audio.fileName || 'audio', songLen, (p) => { $('lens-status').textContent = `preparing the song ${Math.round(p * 100)}%`; });
      }
      const handlers = {
        signal: abort.signal,
        onRequest: (id: string) => { if (running) running.request = id; },
        onCandidate: (c: { score: number; warnings: string[]; notes: { time: number; column: number; endTime?: number }[] }) => {
          editor.addCandidate({ notes: c.notes.map((n) => makeNote(n.time, n.column, n.endTime)), score: c.score, warnings: c.warnings, ms: Math.round(performance.now() - (editor.regenStarted ?? 0)) });
        },
      };
      const base = { song: s.prepared, timing: reds, keys: editor.keys, lens, tension, seed, candidates, ...(ref ? { ref } : {}) };
      const done = scope === 'range'
        ? await regenerate({ ...base, range: bars, context: int32ToBase64(encodeEvents(ctxNotes)) }, handlers)
        : await generate(base, handlers);
      running = null;
      $('lens-status').textContent = `${editor.candidates.length} candidates in ${done.ms} ms · ${editor.candidateSummary()}${refSummary(done, ref !== null)}`;
      status('Tab: next candidate, Enter: adopt, Esc: discard');
    } catch (err) {
      if (abort.signal.aborted) $('lens-status').textContent = 'cancelled';
      else {
        $('lens-status').textContent = '';
        report(err);
      }
    } finally {
      running = null;
      editor.regenStarted = null;
      $('lens-cancel').hidden = true;
    }
  }

  async function cancel() {
    const r = running;
    if (!r) return;
    r.abort.abort();
    if (r.request) await cancelRequest(r.request);
  }

  editor.onCandidates = () => {
    if (running) return;
    $('lens-status').textContent = editor.candidateSummary();
  };
  const showCurveCount = () => {
    const n = editor.tensionTarget.length;
    $('lens-t-count').textContent = n ? `${n} point${n === 1 ? '' : 's'}` : 'no target curve';
  };

  editor.onRegenerate = () => { void run().catch(report); };
  editor.onRegenCancel = () => { void cancel().catch(report); };

  // ---------------------------------------------------------------- wiring

  $<HTMLSelectElement>('lens-pick').addEventListener('change', (e) => pick((e.target as HTMLSelectElement).value));
  for (const [id, , set] of sliders) {
    $<HTMLInputElement>(id).addEventListener('input', (e) => {
      const i = e.target as HTMLInputElement;
      showVal(i);
      if (working) set(working, Number(i.value));
    });
  }
  $<HTMLSelectElement>('lens-prio-mode').addEventListener('change', (e) => {
    if (!working) return;
    working.priority = (e.target as HTMLSelectElement).value === 'auto' ? { mode: 'auto' } : { mode: 'groups', low: 0.25, perc: 0.25, voice: 0.25, high: 0.25 };
    render();
  });
  for (const g of groups) {
    $<HTMLInputElement>(`lens-prio-${g}`).addEventListener('input', (e) => {
      const i = e.target as HTMLInputElement;
      showVal(i);
      if (working?.priority.mode === 'groups') working.priority[g] = Number(i.value);
    });
  }
  $('lens-ref-add-btn').addEventListener('click', addReference);
  $('lens-ref-osu-pick').addEventListener('click', () => $('lens-ref-osu-file').click());
  $<HTMLInputElement>('lens-ref-osu-file').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    void f.text().then((text) => {
      const problem = refProblem({ osu_text: text });
      if (problem) throw new Error(problem);
      refChart = { name: f.name, text };
      showRefChart();
      msg('');
    }).catch(report);
  });
  $('lens-ref-osu-clear').addEventListener('click', () => {
    refChart = null;
    $<HTMLInputElement>('lens-ref-osu-from').value = '';
    $<HTMLInputElement>('lens-ref-osu-to').value = '';
    showRefChart();
  });
  $('lens-save').addEventListener('click', () => {
    if (!working) return;
    const current = entries.find((e) => e.id === pickedId);
    const lens = { ...working, candidates: Number($<HTMLInputElement>('lens-cands').value) };
    void saveLens(lens, current && !current.builtin ? current.id : undefined)
      .then((e) => refreshList(e.id).then(() => msg(`Saved "${e.lens.name}".`)))
      .catch(report);
  });
  $('lens-delete').addEventListener('click', () => {
    void deleteLens(pickedId).then(() => refreshList('builtin:balanced')).catch(report);
  });
  $('lens-import').addEventListener('click', () => $('lens-file').click());
  $<HTMLInputElement>('lens-file').addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    void f.arrayBuffer().then((b) => importText(new Uint8Array(b))).catch(report);
    (e.target as HTMLInputElement).value = '';
  });
  $('lens-paste').addEventListener('click', () => { void navigator.clipboard.readText().then(importText).catch(report); });
  $('lens-export').addEventListener('click', () => {
    if (!working) return;
    try {
      const { fileName, text } = exportLens({ ...working, candidates: Number($<HTMLInputElement>('lens-cands').value) });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      report(err);
    }
  });
  $('lens-copy').addEventListener('click', () => {
    if (!working) return;
    try {
      const { text } = exportLens({ ...working, candidates: Number($<HTMLInputElement>('lens-cands').value) });
      void navigator.clipboard.writeText(text).then(() => msg('Copied.')).catch(report);
    } catch (err) {
      report(err);
    }
  });
  // a .lens.json dropped anywhere on the window while the Lens tab is open
  window.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (!f || !/\.lens\.json$/i.test(f.name) || $('lens-pick').closest('section')?.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    void f.arrayBuffer().then((b) => importText(new Uint8Array(b))).catch(report);
  }, true);

  $('lens-t-edit').addEventListener('click', () => { editor.toggleTensionEdit(); $('lens-t-edit').classList.toggle('on', editor.tensionEdit); });
  $('lens-t-seed').addEventListener('click', seedFromChart);
  $('lens-t-clear').addEventListener('click', () => editor.setTensionTarget([], 'tension curve cleared'));
  $<HTMLInputElement>('lens-t-show').addEventListener('change', (e) => { editor.showTension = (e.target as HTMLInputElement).checked; });
  $('lens-run').addEventListener('click', () => editor.onRegenerate());
  $('lens-cancel').addEventListener('click', () => editor.onRegenCancel());

  /** called when the Lens tab is opened */
  async function onShow() {
    await Promise.all([refreshStatus(), refreshRefs(), syncCurve()]);
    showCurveCount();
    $('lens-t-edit').classList.toggle('on', editor.tensionEdit);
  }

  void refreshList().catch(report);
  return {
    onShow: () => { void onShow().catch(report); },
    /** T outside the Timing tab: toggle tension editing (loads the song's saved curve first) */
    toggleTensionEdit: () => {
      void syncCurve().catch(report);
      editor.toggleTensionEdit();
      $('lens-t-edit').classList.toggle('on', editor.tensionEdit);
    },
  };
}
