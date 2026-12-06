/**
 * The Timing & SV and Design & Replay workspaces' own panels.
 *
 * - SV: set the scroll speed at the cursor, ramp it across the auto-map range (linear or eased, on
 *   the beat grid), remove it in the range, and list the green lines (src/tools/sv.ts). Each edit is
 *   one undoable step; red lines and notes stay.
 * - Design: the background image (written into the .osz and the chart's [Events]).
 * - Playtest: test play from the cursor with the live-mapping keys, judged live (src/ui/testplay.ts);
 *   each run is kept for comparison.
 * - Replays: an osu!mania .osr of this chart is judged the same way (src/tools/osr.ts).
 * - Heatmap: mean hit error per lane over the song (early blue, late red, misses dark), for one run,
 *   or the difference between two.
 */
import type { Editor } from './editor';
import type { AudioPlayer } from './audio';
import { setSvAt, svRamp, removeSvIn, svPoints } from '../tools/sv';
import { svAt } from '../core/timing';
import { judge, errorGrid, type JudgeSummary } from '../tools/judge';
import { parseOsr } from '../tools/osr';
import { getKeys } from '../core/beatmap';
import { setButtonIcon } from './icons';
import { initTestPlay, loadOffset, saveOffset } from './testplay';

export interface TimingDesignDeps {
  editor: Editor;
  audio: AudioPlayer;
  status(msg: string): void;
  fmtTime(ms: number): string;
  /** add or replace a file in the mapset being edited */
  putFile(name: string, bytes: Uint8Array): void;
}

interface Run { name: string; summary: JudgeSummary; t0: number; t1: number }

export function initTimingDesign(d: TimingDesignDeps) {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const ed = d.editor;
  const range = () => (ed.rangeA === null && ed.rangeB === null ? null : { lo: Math.min(ed.rangeA ?? 0, ed.rangeB ?? Infinity), hi: Math.max(ed.rangeA ?? 0, ed.rangeB ?? 0) });

  // ------------------------------------------------------------------ SV
  const renderSv = () => {
    const list = $('sv-list');
    list.innerHTML = '';
    const pts = svPoints(ed.map);
    $('sv-summary').textContent = pts.length ? `${pts.length} SV point${pts.length === 1 ? '' : 's'}; here ×${svAt(ed.map, d.audio.now()).toFixed(2)}` : `No SV: the scroll speed is constant (here ×${svAt(ed.map, d.audio.now()).toFixed(2)}).`;
    for (const p of pts.slice(0, 200)) {
      const row = document.createElement('div');
      row.className = 'item';
      const t = document.createElement('span'); t.className = 'grow'; t.textContent = `${d.fmtTime(p.time)}  ×${(-100 / p.beatLength).toFixed(2)}`;
      const del = document.createElement('button'); del.title = 'remove this SV point'; setButtonIcon(del, 'x', { aria: 'Remove this SV point' });
      del.addEventListener('click', (e) => { e.stopPropagation(); ed.commit(removeSvIn(ed.map, p.time, p.time), `Removed the SV point at ${d.fmtTime(p.time)}.`); });
      row.append(t, del);
      row.addEventListener('click', () => ed.seek(p.time));
      list.append(row);
    }
  };
  $('sv-set').addEventListener('click', () => {
    const x = Number($<HTMLInputElement>('sv-x').value), t = Math.round(d.audio.now());
    ed.commit(setSvAt(ed.map, t, x), `Scroll speed ×${x} from ${d.fmtTime(t)}. Ctrl+Z undoes it.`);
  });
  $('sv-ramp').addEventListener('click', () => {
    const r = range();
    if (!r || !Number.isFinite(r.hi)) { d.status('Set an auto-map range (A and B) for the ramp first.'); return; }
    const x0 = Number($<HTMLInputElement>('sv-x0').value), x1 = Number($<HTMLInputElement>('sv-x1').value);
    ed.commit(svRamp(ed.map, r.lo, r.hi, x0, x1, Number($<HTMLSelectElement>('sv-div').value), $<HTMLSelectElement>('sv-shape').value as 'linear' | 'ease'), `SV ramp ×${x0} → ×${x1} over ${d.fmtTime(r.lo)}–${d.fmtTime(r.hi)}. Ctrl+Z undoes it.`);
  });
  $('sv-clear').addEventListener('click', () => {
    const r = range();
    if (!r || !Number.isFinite(r.hi)) { d.status('Set an auto-map range (A and B) first.'); return; }
    ed.commit(removeSvIn(ed.map, r.lo, r.hi), `Removed the SV points in ${d.fmtTime(r.lo)}–${d.fmtTime(r.hi)}.`);
  });
  $('sv-show').addEventListener('change', () => { ed.showSvCurve = $<HTMLInputElement>('sv-show').checked; });

  // ------------------------------------------------------------------ background
  $<HTMLInputElement>('bg-file').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    (e.target as HTMLInputElement).value = '';
    if (!f) return;
    const name = f.name.replace(/[^\w.\- ]/g, '_');
    d.putFile(name, new Uint8Array(await f.arrayBuffer()));
    const events = ed.map.rawSections.get('Events') ?? [];
    const kept = events.filter((l) => !/^0\s*,\s*0\s*,\s*"/.test(l));
    const at = Math.max(0, kept.findIndex((l) => /Background and Video events/.test(l)) + 1);
    kept.splice(at, 0, `0,0,"${name}",0,0`);
    const next = { ...ed.map, rawSections: new Map(ed.map.rawSections) };
    next.rawSections.set('Events', kept);
    ed.commit(next, `Background set to ${name} (saved in the .osz on export).`);
    $('bg-name').textContent = name;
  });

  // ------------------------------------------------------------------ playtest
  const runs: Run[] = [];
  const offsetEl = $<HTMLInputElement>('pt-offset');
  offsetEl.value = String(loadOffset());
  offsetEl.addEventListener('change', () => saveOffset(Number(offsetEl.value)));
  const play = initTestPlay({
    editor: ed, audio: d.audio, status: d.status, fmtTime: d.fmtTime,
    od: () => Number($<HTMLInputElement>('pt-od').value),
    onState: (running) => {
      $('pt-start').hidden = running; $('pt-stop').hidden = !running;
      $('test-play').classList.toggle('on', running);
    },
    onRun: (s, t0, t1) => {
      runs.unshift({ name: `Playtest ${runs.filter((r) => r.name.startsWith('Playtest')).length + 1} (${d.fmtTime(t0)}–${d.fmtTime(t1)})`, summary: s, t0, t1 });
      renderRuns(0);
      d.status(`Test play: ${(s.accuracy * 100).toFixed(2)}%, ${s.counts.miss} miss. The run is in Design & Replay.`);
    },
  });
  $('pt-start').addEventListener('click', () => void play.start());
  $('pt-stop').addEventListener('click', () => play.stop());
  $('test-play').addEventListener('click', () => { if (play.running) play.stop(); else void play.start(); });

  $<HTMLInputElement>('rp-file').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    (e.target as HTMLInputElement).value = '';
    if (!f) return;
    try {
      const rep = parseOsr(new Uint8Array(await f.arrayBuffer()), getKeys(ed.map));
      const s = judge(ed.map.notes, rep.events, Number($<HTMLInputElement>('pt-od').value));
      runs.unshift({ name: `Replay: ${rep.player || f.name}`, summary: s, t0: 0, t1: ed.lastNoteTime() + 1000 });
      renderRuns(0);
      d.status(`Replay of ${rep.player}: ${rep.events.length} key events, judged against this chart (the replay's own counts: ${rep.counts.c300 + rep.counts.geki} 300+, ${rep.counts.miss} misses).`);
    } catch (err) { d.status(`Could not read the replay: ${(err as Error).message}`); }
  });

  let shown = -1, against = -1;
  const renderRuns = (show = shown) => {
    shown = show;
    const list = $('pt-runs');
    list.innerHTML = '';
    runs.forEach((r, i) => {
      const row = document.createElement('div');
      row.className = `item run${i === shown ? ' on' : ''}${i === against ? ' vs' : ''}`;
      const t = document.createElement('span'); t.className = 'grow';
      t.textContent = `${r.name}: ${(r.summary.accuracy * 100).toFixed(2)}%, mean ${r.summary.meanError >= 0 ? '+' : ''}${r.summary.meanError.toFixed(1)} ms, UR ${r.summary.unstableRate.toFixed(0)}, ${r.summary.counts.miss} miss`;
      const cmp = document.createElement('button'); cmp.textContent = i === against ? 'Uncompare' : 'Compare'; cmp.title = 'show the difference to the shown run';
      cmp.addEventListener('click', (e) => { e.stopPropagation(); against = against === i ? -1 : i; renderRuns(); });
      row.append(t, cmp);
      row.addEventListener('click', () => renderRuns(i));
      list.append(row);
    });
    drawHeat();
  };
  const drawHeat = () => {
    const cv = $<HTMLCanvasElement>('pt-heat'), g = cv.getContext('2d')!;
    g.clearRect(0, 0, cv.width, cv.height);
    const r = runs[shown];
    if (!r) { $('pt-sum').textContent = 'Playtest or load a replay to see where the hits are early or late.'; return; }
    const K = getKeys(ed.map), slices = 48;
    const t0 = Math.min(r.t0, runs[against]?.t0 ?? Infinity), t1 = Math.max(r.t1, runs[against]?.t1 ?? 0);
    const grid = errorGrid(r.summary.results, K, t0, t1, slices);
    const base = against >= 0 && against !== shown ? errorGrid(runs[against].summary.results, K, t0, t1, slices) : null;
    const cw = cv.width / slices, ch = cv.height / K;
    for (let l = 0; l < K; l++) for (let j = 0; j < slices; j++) {
      let v = grid[l][j];
      if (base) v = v === null || base[l][j] === null || Number.isNaN(v) || Number.isNaN(base[l][j]!) ? null : v - base[l][j]!;
      if (v === null) continue;
      if (Number.isNaN(v)) { g.fillStyle = '#3a2030'; g.fillRect(j * cw, l * ch, cw - 1, ch - 1); continue; }
      const a = Math.min(1, Math.abs(v) / 40);
      g.fillStyle = v < 0 ? `rgba(110,160,255,${0.2 + 0.8 * a})` : `rgba(255,110,120,${0.2 + 0.8 * a})`;
      g.fillRect(j * cw, l * ch, cw - 1, ch - 1);
    }
    const perLane = Array.from({ length: K }, (_, l) => { const hits = r.summary.results.filter((x) => x.lane === l && x.error !== null); return hits.length ? hits.reduce((s, x) => s + x.error!, 0) / hits.length : 0; });
    $('pt-sum').textContent = `${base ? `Difference to "${runs[against].name}"` : r.name}: rows are lanes, left to right is time (${d.fmtTime(t0)}–${d.fmtTime(t1)}); blue early, red late, dark misses. Mean per lane: ${perLane.map((x) => `${x >= 0 ? '+' : ''}${x.toFixed(0)}`).join(' / ')} ms.`;
  };

  return { refresh: () => renderSv() };
}
