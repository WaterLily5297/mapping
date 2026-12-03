/**
 * Editor > Phrases: the song's recurring phrases for review, and carrying a passage's notes over.
 *
 * Repeats are acoustic findings (src/automap/phrases.ts) on the chart's own bars. The mapper reviews
 * them: approve one as a cue, dismiss it, jump to it, or copy the first occurrence's notes onto a later
 * one (src/tools/phrasecopy.ts: beat by beat, local merge, one undoable step). Findings, cues and notes
 * stay separate: finding repeats never changes the chart, and approving a repeat does not either.
 * Cues live for this editing session (saving them with the project is a later step).
 */
import { analyzePhrases, type Family, type Occurrence, type PhraseAnalysis } from '../automap/phrases';
import { carryOver, extraSounds } from '../tools/phrasecopy';
import { detectOnsets } from '../automap/analysis';
import { snapTime } from '../core/timing';
import { chartRedLines } from '../tools/timingedit';
import type { Analysis } from '../automap/analysis';
import type { Beatmap } from '../core/beatmap';
import { iconEl } from './icons';

export interface PhrasesDeps {
  editor: { map: Beatmap; commit(next: Beatmap, label: string): void; seek(t: number): void; phraseMarks: { t0: number; t1: number; color: string; dim?: boolean }[] };
  getAnalysis(): Analysis | null;
  samples(): { pcm: Float32Array; rate: number } | null;
  audioKey(): string;
  status(msg: string): void;
  fmtTime(ms: number): string;
}

const COLORS = ['#f19ab2', '#9ab4ff', '#f4c46a', '#8fd6a4', '#c7a6ff', '#ff9a7a'];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
type Cue = 'approved' | 'dismissed';

/** a review mark as saved: the occurrence's span and what the mapper decided */
export interface SavedCue { t0: number; t1: number; cue: Cue }
export const CUES_FILE = 'maniamap-cues.json';

export function initPhrasesPanel(d: PhrasesDeps): { refresh(): void; exportCues(): SavedCue[]; importCues(list: SavedCue[]): void } {
  const $ = (id: string) => document.getElementById(id)!;
  let result: { ph: PhraseAnalysis; key: string } | null = null;
  const cues = new Map<string, Cue>();
  const occKey = (o: { t0: number; t1: number }) => `${o.t0}-${o.t1}`;
  // review marks belong to a chart: kept per chart in this browser, and in the .osz on export
  const chartId = () => { const m = d.editor.map; return `maniamap.cues.v1:${m.metadata.get('Title') ?? ''}|${m.metadata.get('Version') ?? ''}|${m.difficulty.get('CircleSize') ?? ''}`; };
  let loadedFor = '';
  const exportCues = (): SavedCue[] => [...cues.entries()].map(([k, cue]) => { const [t0, t1] = k.split('-').map(Number); return { t0, t1, cue }; });
  const save = () => { try { if (cues.size) localStorage.setItem(chartId(), JSON.stringify(exportCues())); else localStorage.removeItem(chartId()); } catch { /* storage unavailable */ } };
  const importCues = (list: SavedCue[]) => {
    cues.clear();
    for (const c of list) if (Number.isFinite(c.t0) && Number.isFinite(c.t1) && (c.cue === 'approved' || c.cue === 'dismissed')) cues.set(occKey(c), c.cue);
    loadedFor = chartId();
    save();
  };
  const loadIfNewChart = () => {
    const id = chartId();
    if (id === loadedFor) return;
    loadedFor = id;
    cues.clear();
    try { const raw = localStorage.getItem(id); if (raw) for (const c of JSON.parse(raw) as SavedCue[]) cues.set(occKey(c), c.cue); } catch { /* none */ }
  };
  /** what the findings belong to: the audio and the chart's red lines (meter included) */
  const timingKey = () => `${d.audioKey()}|${JSON.stringify(chartRedLines(d.editor.map).map((r) => [r.time, r.beatLength, r.meter]))}`;

  const marks = () => {
    if (!result || result.key !== timingKey()) { d.editor.phraseMarks = []; return; }
    d.editor.phraseMarks = result.ph.families.flatMap((f) => f.occurrences.map((o) => ({ t0: o.t0, t1: o.t1, color: COLORS[f.id % COLORS.length], dim: cues.get(occKey(o)) === 'dismissed' })));
  };

  const kindText = (o: Occurrence) => o.kind === 'first' ? 'first' : o.kind === 'same' ? `same ${Math.round(o.similarity * 100)}%` : o.kind === 'changed' ? `changed ${Math.round(o.similarity * 100)}%` : `partial ${Math.round(o.similarity * 100)}%`;
  const changedBars = (o: Occurrence, th: number) => o.perBar.map((s, i) => (s < th ? i + 1 : 0)).filter(Boolean);

  const render = () => {
    loadIfNewChart();
    const list = $('ph-list');
    list.innerHTML = '';
    if (!result) { $('ph-summary').textContent = cues.size ? `${cues.size} saved review mark${cues.size === 1 ? '' : 's'} for this chart: Find repeats to see them.` : ''; marks(); return; }
    const stale = result.key !== timingKey();
    $('ph-stale').hidden = !stale;
    const { families, bars } = result.ph;
    $('ph-summary').textContent = families.length
      ? `${families.length} recurring phrase${families.length === 1 ? '' : 's'} in ${bars.length} bars. Approve the ones you want to treat as the same passage; copying notes is up to you.`
      : `No phrase of 4+ bars repeats in this song's ${bars.length} bars.`;
    for (const f of families) {
      const head = document.createElement('div');
      head.className = 'ph-family';
      head.innerHTML = `<i style="background:${COLORS[f.id % COLORS.length]}"></i><b>${LETTERS[f.id % 26]}</b><span class="muted small"></span>`;
      head.querySelector('span')!.textContent = `${f.occurrences[0].bars} bars · ${f.occurrences.length} times`;
      list.append(head);
      f.occurrences.forEach((o, idx) => list.append(row(f, o, idx, stale)));
    }
    marks();
  };

  const row = (f: Family, o: Occurrence, idx: number, stale: boolean) => {
    const el = document.createElement('div');
    const cue = cues.get(occKey(o));
    el.className = `item ph-occ ${o.kind}${cue ? ` ${cue}` : ''}`;
    const name = `${LETTERS[f.id % 26]}${"'".repeat(Math.min(idx, 3))}`;
    const changed = o.kind === 'changed' ? changedBars(o, result!.ph.threshold) : [];
    const when = document.createElement('span');
    when.className = 'grow';
    when.textContent = `${name}  ${d.fmtTime(o.t0)}–${d.fmtTime(o.t1)}  ${kindText(o)}${changed.length ? ` (bar ${changed.join(', ')} differs)` : ''}`;
    if (cue === 'approved') when.append(iconEl('check', 'ic-inline ok'));
    el.append(when);
    const btn = (label: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.textContent = label; b.title = title;
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      el.append(b);
      return b;
    };
    btn(cue === 'approved' ? 'Unapprove' : 'Approve', 'mark this repeat as the same passage (a cue; the chart is not changed)', () => { if (cue === 'approved') cues.delete(occKey(o)); else cues.set(occKey(o), 'approved'); save(); render(); });
    btn(cue === 'dismissed' ? 'Restore' : 'Dismiss', 'not a repeat to you: grey it out', () => { if (cue === 'dismissed') cues.delete(occKey(o)); else cues.set(occKey(o), 'dismissed'); save(); render(); });
    if (idx > 0) {
      const copy = btn(`Copy ${LETTERS[f.id % 26]} here`, `copy the notes of ${LETTERS[f.id % 26]} (${d.fmtTime(f.occurrences[0].t0)}) onto this repeat, beat by beat; one undoable step`, () => copyHere(f.occurrences[0], o));
      copy.disabled = stale;
    }
    el.addEventListener('click', () => d.editor.seek(o.t0));
    return el;
  };

  const copyHere = (from: Occurrence, to: Occurrence) => {
    if (!result || result.key !== timingKey()) { d.status('The timing changed since the repeats were found. Find repeats again.'); return; }
    const mirror = ($('ph-mirror') as HTMLInputElement).checked, keepExisting = ($('ph-keep') as HTMLInputElement).checked;
    const bars = Math.min(from.bars, to.bars);
    const span = (o: Occurrence) => ({ t0: o.t0, t1: result!.ph.bars[o.bar + bars - 1].t1 });
    // bars where the repeat sounds different are the mapper's to chart: by default they are left alone
    const skipChanged = ($('ph-skip') as HTMLInputElement).checked;
    const skip = skipChanged ? to.perBar.slice(0, bars).map((s, k) => (s < result!.ph.threshold ? result!.ph.bars[to.bar + k] : null)).filter((b): b is NonNullable<typeof b> => !!b).map((b) => ({ t0: b.t0, t1: b.t1 })) : [];
    // sounds the repeat adds (extra percussion, a fill): a note each, if asked
    const map = d.editor.map, a = d.getAnalysis();
    const extra = ($('ph-extra') as HTMLInputElement).checked && a ? extraSounds(detectOnsets(a, 0.5), chartRedLines(map), span(from), span(to), (t) => snapTime(map, t, 4)) : [];
    const r = carryOver(map, span(from), span(to), { mirror, keepExisting, skip, extra });
    if (!r.copied) { d.status(`${d.fmtTime(from.t0)}–${d.fmtTime(from.t1)} has no notes to copy yet.`); return; }
    d.editor.commit(r.map, `Copied ${r.copied} notes from ${d.fmtTime(from.t0)} to ${d.fmtTime(to.t0)}${mirror ? ' (mirrored)' : ''}: ${r.added} placed${r.removed ? `, ${r.removed} replaced` : ''}${r.dropped ? `, ${r.dropped} left out where notes already were` : ''}${r.shortened ? `, ${r.shortened} holds shortened` : ''}${r.extraAdded ? `; ${r.extraAdded} note${r.extraAdded === 1 ? '' : 's'} added for sounds the repeat adds` : ''}${skip.length ? `; ${skip.length} bar${skip.length === 1 ? '' : 's'} that sound${skip.length === 1 ? 's' : ''} different left for you` : ''}. Ctrl+Z undoes it.`);
  };

  $('ph-find').addEventListener('click', () => {
    const reds = chartRedLines(d.editor.map);
    const s = d.samples();
    if (!s) { d.status('Load an audio file first.'); return; }
    if (!reds.length) { d.status('Repeats are found on the chart\'s bars: add a red line or detect timing first.'); return; }
    d.status('Finding recurring phrases… (the chart is not changed)');
    setTimeout(() => {
      try {
        const a = d.getAnalysis();
        if (!a) return;
        const ph = analyzePhrases(a, s.pcm, s.rate, reds.map((r) => ({ time: r.time, beatLength: r.beatLength, meter: r.meter })));
        result = { ph, key: timingKey() };
        render();
        d.status(ph.families.length ? `Found ${ph.families.length} recurring phrase${ph.families.length === 1 ? '' : 's'} (listed under Phrases, marked on the overview).` : 'No recurring phrases of 4 bars or more found.');
      } catch (e) { d.status(`Finding repeats failed: ${(e as Error).message}`); }
    }, 20);
  });
  return { refresh: render, exportCues, importCues: (list) => { importCues(list); render(); } };
}
