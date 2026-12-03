/**
 * The Editor's "Analysis" tab: every result of the song's analysis in one place, as numbers and
 * tables rather than only a canvas. Read-only: nothing here changes the chart.
 *
 * - Overview: length, tempo (every red line), meter, genre and the natural difficulty ceiling.
 * - Sound character: every value of the Audio Intelligence summary (bands, percussive/harmonic,
 *   stereo, brightness, dynamics, rhythmic subdivisions and syncopation) as bars.
 * - Sections: each Audio Intelligence section with its mood, energy, percussion, ceiling (★, MSD,
 *   NPS, chord size), how it relates to the one before, and what the song and the chart do in it
 *   (onsets, cues per group, breaks, parts playing, chart notes and NPS against the ceiling).
 * - Song structure (the song bar's named sections), drum breaks, cues per group, onsets,
 *   instruments and annotated parts.
 *
 * `buildSongAnalysis` is pure (tested); `songAnalysisHtml` turns it into markup.
 */
import type { AudioProfile, SectionMood } from '../automap/audiofeatures';
import type { SongCeilingProfile } from '../automap/songceiling';
import type { MusicCues, CueGroup } from '../ai/cues';
import type { SongSection } from '../automap/songmap';
import { barsSvg, type BarRow } from './svgviz';
import { SIGNAL, COOL, BUILD } from './palette';

export const ANALYSIS_CUE_GROUPS: CueGroup[] = ['drums', 'bass', 'vocals', 'melody'];

export interface SongAnalysisInput {
  durationMs: number;
  keys: number;
  /** red lines */
  timing: readonly { time: number; beatLength: number; meter: number }[];
  profile: AudioProfile | null;
  ceiling: SongCeilingProfile | null;
  /** the song bar's named sections (Compose) */
  structure: readonly SongSection[] | null;
  cues: Pick<MusicCues, 'cues' | 'breaks' | 'stereo'> | null;
  /** attack times found by "Find sounds" (ms) */
  onsets: readonly number[] | null;
  /** instrument analysis (stems, separation or the mix estimate) */
  music: {
    guessed: boolean;
    parts: readonly { instrument: string; source: string; sounds: readonly unknown[] }[];
    windows: readonly { t0: number; t1: number; main: string | null; active: readonly string[] }[];
  } | null;
  /** annotated regions from the Sources tab */
  annotations: readonly { source: string; t0: number; t1: number }[];
  /** the chart's notes */
  notes: readonly { time: number; endTime?: number }[];
}

export interface KeyValue { label: string; value: string; title?: string }

export interface AnalysisSectionRow {
  t0: number;
  t1: number;
  label: string;
  mood: SectionMood | null;
  energy: number | null;
  percussive: number | null;
  relation: string | null;
  ceiling: { maxSr: number; maxMsd: number; maxNps: number; maxChordSize: number; densityScale: number } | null;
  /** onsets in the section and per second (null before "Find sounds") */
  onsets: number | null;
  onsetRate: number | null;
  /** cues per group (null before the cue analysis) */
  cues: Record<CueGroup, number> | null;
  /** ms of the section inside a drum break */
  breakMs: number;
  /** parts playing through at least 40% of the section */
  parts: string[];
  notes: number;
  nps: number;
  /** chart NPS above the section's natural ceiling */
  overCeiling: boolean;
}

export interface SongAnalysis {
  overview: KeyValue[];
  /** bar groups for the sound character */
  character: { title: string; rows: BarRow[] }[];
  sections: AnalysisSectionRow[];
  structure: { t0: number; t1: number; name: string; letter: string; energy: number; notes: number; nps: number }[];
  breaks: { t0: number; t1: number }[];
  cueGroups: { group: CueGroup; count: number; perMin: number; strength: number; pitched: number; left: number; right: number }[];
  onsets: { count: number; perSec: number; peakPerSec: number; peakAt: number } | null;
  instruments: { name: string; source: string; sounds: number; activeMs: number; share: number; leadMs: number }[];
  annotations: { name: string; regions: number; totalMs: number; share: number }[];
  /** what has not been analysed yet, with how to get it */
  missing: string[];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** total length covered by the intervals (overlaps counted once), optionally clipped to [lo, hi) */
export function unionMs(iv: readonly { t0: number; t1: number }[], lo = -Infinity, hi = Infinity): number {
  const xs = iv.map((x) => [Math.max(lo, x.t0), Math.min(hi, x.t1)] as const).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  let total = 0, cur0 = NaN, cur1 = NaN;
  for (const [a, b] of xs) {
    if (Number.isNaN(cur0) || a > cur1) { if (!Number.isNaN(cur0)) total += cur1 - cur0; cur0 = a; cur1 = b; } else cur1 = Math.max(cur1, b);
  }
  return Number.isNaN(cur0) ? total : total + cur1 - cur0;
}
const countIn = (ts: readonly number[], t0: number, t1: number) => { let n = 0; for (const t of ts) if (t >= t0 && t < t1) n++; return n; };

export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** the most notes in any 1 s window starting at a note: [count, start] */
export function peakRate(times: readonly number[], windowMs = 1000): [number, number] {
  const ts = [...times].sort((a, b) => a - b);
  let best = 0, at = 0;
  for (let i = 0, j = 0; i < ts.length; i++) {
    while (j < ts.length && ts[j] < ts[i] + windowMs) j++;
    if (j - i > best) { best = j - i; at = ts[i]; }
  }
  return [best, at];
}

/** tempo text for the overview: "180 BPM" or "150–200 BPM (main 180, 3 red lines)" */
export function tempoText(timing: SongAnalysisInput['timing'], durationMs: number): string {
  const reds = timing.filter((r) => r.beatLength > 0);
  if (!reds.length) return 'no timing yet';
  const bpms = reds.map((r) => 60000 / r.beatLength);
  const round = (x: number) => +x.toFixed(2);
  // the main tempo is the one that lasts longest
  const len = new Map<number, number>();
  reds.forEach((r, i) => {
    const end = i + 1 < reds.length ? reds[i + 1].time : Math.max(durationMs, r.time);
    const b = round(bpms[i]);
    len.set(b, (len.get(b) ?? 0) + Math.max(0, end - r.time));
  });
  const main = [...len.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const lo = round(Math.min(...bpms)), hi = round(Math.max(...bpms));
  return lo === hi ? `${lo} BPM` : `${lo}–${hi} BPM (main ${main}, ${reds.length} red lines)`;
}

export function buildSongAnalysis(i: SongAnalysisInput): SongAnalysis {
  const dur = Math.max(1, i.durationMs || i.profile?.durationMs || 0);
  const noteTimes = i.notes.map((n) => n.time);
  const missing: string[] = [];

  // ---------------------------------------------------------------- overview
  const overview: KeyValue[] = [
    { label: 'Length', value: fmtClock(dur) },
    { label: 'Tempo', value: tempoText(i.timing, dur) },
    { label: 'Meter', value: [...new Set(i.timing.map((r) => `${r.meter || 4}/4`))].join(', ') || '–' },
    { label: 'First red line', value: i.timing.length ? `${Math.round(i.timing[0].time)} ms` : '–' },
    { label: 'Keys', value: `${i.keys}K` },
    { label: 'Chart', value: `${i.notes.length} notes · ${(i.notes.length / (dur / 1000)).toFixed(2)} NPS avg · ${i.notes.filter((n) => n.endTime !== undefined).length} holds` },
  ];
  if (i.ceiling) {
    const c = i.ceiling;
    overview.push(
      { label: 'Genre', value: `${c.genre} (${pct(c.genreConfidence)} sure)` },
      { label: 'Closest Ranked type', value: c.similarArchetype },
      { label: 'Suggested patterns', value: c.recommendedStyle },
      { label: 'Natural difficulty', value: `${c.recommendedMinSr.toFixed(2)}–${c.recommendedMaxSr.toFixed(2)}★ (≤ ${c.recommendedMaxMsd.toFixed(1)} MSD) at ${c.keys}K`, title: 'The sweet spot and upper ceiling the song supports' },
      { label: 'Arc', value: c.arcSummary },
    );
    if (c.suggestedAiTags.length) overview.push({ label: 'AI tags (suggested)', value: c.suggestedAiTags.join(', ') });
    if (c.avoidAiTags.length) overview.push({ label: 'AI tags (avoid)', value: c.avoidAiTags.join(', ') });
  }

  // ---------------------------------------------------------------- sound character
  const character: SongAnalysis['character'] = [];
  if (i.profile) {
    const s = i.profile.summary, b = s.bandShare, sub = s.subdivision;
    const share = (label: string, v: number, color: string, title: string): BarRow => ({ label, value: v, max: 1, display: pct(v), color, title });
    character.push(
      { title: 'Spectrum', rows: [
        share('Sub/bass', b.subBass, '#f97316', 'Below 160 Hz: kicks, bass'),
        share('Low-mid', b.lowMid, '#facc15', '160–600 Hz: body, warmth'),
        share('Vocal-mid', b.vocalMid, '#34d399', '600–2500 Hz: voice, leads'),
        share('High/air', b.highAir, '#38bdf8', 'Above 2500 Hz: hats, air, sparkle'),
      ] },
      { title: 'Character', rows: [
        share('Percussive', s.percussiveShare, SIGNAL, 'Transient attacks (drums, taps): rice'),
        share('Harmonic', s.harmonicShare, '#818cf8', 'Sustained tones (melody, pads): holds'),
        share('Brightness', s.brightness, '#fbbf24', 'Mean spectral centroid'),
        share('Stereo width', i.profile.hasStereo ? s.stereoWidth : 0, '#a78bfa', i.profile.hasStereo ? 'Side / (Mid + Side)' : 'Mono audio'),
        { label: 'Pan bias', value: (s.panBias + 1) / 2, max: 1, display: Math.abs(s.panBias) < 0.02 ? 'centre' : `${Math.round(Math.abs(s.panBias) * 100)}% ${s.panBias < 0 ? 'L' : 'R'}`, color: '#94a3b8', title: 'Where the mix leans, left (0) … right (1)' },
        { label: 'Dynamics', value: Math.min(1, s.dynamicRangeDb / 24), max: 1, display: `${s.dynamicRangeDb.toFixed(1)} dB`, color: '#2dd4bf', title: 'Range between the loudest and calmest parts' },
      ] },
      { title: `Rhythm (mostly ${sub.dominant})`, rows: [
        share('1/2', sub.halfBeat, '#60a5fa', 'Energy on half beats'),
        share('1/4', sub.quarterBeat, '#3b82f6', 'Energy on quarter beats'),
        share('1/3 triplet', sub.triplet, '#c084fc', 'Energy on triplets'),
        share('1/6–1/8', sub.fastBurst, '#f472b6', 'Fast bursts'),
        share('Syncopation', sub.syncopation, '#fb923c', 'Accents off the beat'),
      ] },
    );
  } else missing.push('Open the song\'s audio for the sound character and sections.');

  // ---------------------------------------------------------------- shared lookups
  const breaks = i.cues?.breaks.map((x) => ({ t0: x.t0, t1: x.t1 })) ?? [];
  const regions = [
    ...i.annotations.map((a) => ({ name: a.source === 'vocal' ? 'vocals' : a.source, t0: a.t0, t1: a.t1 })),
    ...(i.music?.windows.flatMap((w) => w.active.map((name) => ({ name: name === 'vocal' ? 'vocals' : name, t0: w.t0, t1: w.t1 }))) ?? []),
  ];
  const partsIn = (t0: number, t1: number) => {
    const by = new Map<string, number>();
    for (const name of new Set(regions.map((r) => r.name))) by.set(name, unionMs(regions.filter((r) => r.name === name), t0, t1));
    return [...by.entries()].filter(([, ms]) => ms >= 0.4 * (t1 - t0)).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  };
  const cueTimes = new Map<CueGroup, number[]>(ANALYSIS_CUE_GROUPS.map((g) => [g, []]));
  for (const c of i.cues?.cues ?? []) cueTimes.get(c.group)?.push(c.t);

  // ---------------------------------------------------------------- sections
  const base: { t0: number; t1: number; label: string; mood: SectionMood | null; energy: number | null; percussive: number | null; relation: string | null; ceiling: AnalysisSectionRow['ceiling'] }[] =
    i.ceiling?.sections.length
      ? i.ceiling.sections.map((s) => ({ t0: s.t0, t1: s.t1, label: s.label, mood: s.mood, energy: s.energy, percussive: s.percussive, relation: s.relationToPrev, ceiling: { maxSr: s.maxSr, maxMsd: s.maxMsd, maxNps: s.maxNps, maxChordSize: s.maxChordSize, densityScale: s.densityScale } }))
      : i.profile?.sections.length
        ? i.profile.sections.map((s) => ({ t0: s.t0, t1: s.t1, label: s.mood, mood: s.mood, energy: s.energy, percussive: s.percussive, relation: null, ceiling: null }))
        : (i.structure ?? []).map((s) => ({ t0: s.t0, t1: s.t1, label: `${s.name} ${s.letter}`, mood: null, energy: s.energy, percussive: null, relation: null, ceiling: null }));
  const sections: AnalysisSectionRow[] = base.map((s) => {
    const secs = Math.max(0.001, (s.t1 - s.t0) / 1000);
    const notes = countIn(noteTimes, s.t0, s.t1);
    const nps = notes / secs;
    const onsets = i.onsets ? countIn(i.onsets, s.t0, s.t1) : null;
    return {
      ...s,
      onsets,
      onsetRate: onsets === null ? null : onsets / secs,
      cues: i.cues ? Object.fromEntries(ANALYSIS_CUE_GROUPS.map((g) => [g, countIn(cueTimes.get(g)!, s.t0, s.t1)])) as Record<CueGroup, number> : null,
      breakMs: breaks.reduce((a, b) => a + overlap(b.t0, b.t1, s.t0, s.t1), 0),
      parts: partsIn(s.t0, s.t1),
      notes,
      nps,
      overCeiling: !!s.ceiling && nps > s.ceiling.maxNps + 1e-9,
    };
  });

  const structure = (i.structure ?? []).map((s) => {
    const notes = countIn(noteTimes, s.t0, s.t1);
    return { t0: s.t0, t1: s.t1, name: s.name, letter: s.letter, energy: s.energy, notes, nps: notes / Math.max(0.001, (s.t1 - s.t0) / 1000) };
  });
  if (!i.structure?.length) missing.push('Song structure: press "sections" on the song bar.');

  // ---------------------------------------------------------------- cues, onsets, instruments
  const cueGroups: SongAnalysis['cueGroups'] = [];
  if (i.cues) {
    const mins = dur / 60000;
    for (const g of ANALYSIS_CUE_GROUPS) {
      const cs = i.cues.cues.filter((c) => c.group === g);
      cueGroups.push({
        group: g,
        count: cs.length,
        perMin: cs.length / Math.max(1e-6, mins),
        strength: cs.length ? cs.reduce((a, c) => a + c.strength, 0) / cs.length : 0,
        pitched: cs.length ? cs.filter((c) => c.pitchHz !== null).length / cs.length : 0,
        left: cs.length ? cs.filter((c) => c.pan < -0.15).length / cs.length : 0,
        right: cs.length ? cs.filter((c) => c.pan > 0.15).length / cs.length : 0,
      });
    }
  } else missing.push('Cues and drum breaks: press "Analyse everything".');

  let onsets: SongAnalysis['onsets'] = null;
  if (i.onsets) {
    const [peak, at] = peakRate(i.onsets);
    onsets = { count: i.onsets.length, perSec: i.onsets.length / (dur / 1000), peakPerSec: peak, peakAt: at };
  } else missing.push('Onsets: press "Analyse everything" (or Find sounds in the Workbench).');

  const instruments: SongAnalysis['instruments'] = [];
  if (i.music) {
    for (const p of i.music.parts) {
      const name = p.instrument === 'vocal' ? 'vocals' : p.instrument;
      const activeMs = unionMs(i.music.windows.filter((w) => w.active.includes(p.instrument)), 0, dur);
      const leadMs = unionMs(i.music.windows.filter((w) => w.main === p.instrument), 0, dur);
      instruments.push({ name, source: p.source, sounds: p.sounds.length, activeMs, share: Math.min(1, activeMs / dur), leadMs });
    }
    instruments.sort((a, b) => b.activeMs - a.activeMs || b.sounds - a.sounds);
  } else missing.push('Instruments: press "Analyse everything" (stems loaded in Sources are used first).');

  const byName = new Map<string, { regions: number; totalMs: number }>();
  for (const a of i.annotations) {
    const n = a.source === 'vocal' ? 'vocals' : a.source;
    const e = byName.get(n) ?? { regions: 0, totalMs: 0 };
    e.regions++;
    byName.set(n, e);
  }
  for (const [n, e] of byName) e.totalMs = unionMs(i.annotations.filter((a) => (a.source === 'vocal' ? 'vocals' : a.source) === n));
  const annotations = [...byName.entries()].map(([name, e]) => ({ name, ...e, share: Math.min(1, e.totalMs / dur) })).sort((a, b) => b.totalMs - a.totalMs);

  return { overview, character, sections, structure, breaks, cueGroups, onsets, instruments, annotations, missing };
}

// ------------------------------------------------------------------ markup

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const MOOD_COLOR: Record<SectionMood, string> = { Calm: '#38bdf8', Groove: COOL, Build: BUILD, Climax: SIGNAL };
const seekBtn = (t: number, text: string) => `<button type="button" class="an-seek" data-seek="${Math.round(t)}" title="Jump to ${fmtClock(t)}">${esc(text)}</button>`;

/** the whole analysis as markup; buttons carry data-seek (ms) */
export function songAnalysisHtml(a: SongAnalysis): string {
  const out: string[] = [];
  out.push('<h4>Overview</h4><dl class="an-kv">');
  for (const kv of a.overview) out.push(`<dt>${esc(kv.label)}</dt><dd${kv.title ? ` title="${esc(kv.title)}"` : ''}>${esc(kv.value)}</dd>`);
  out.push('</dl>');

  if (a.character.length) {
    out.push('<h4>Sound character</h4><div class="an-bars">');
    for (const g of a.character) out.push(`<div class="an-bargroup"><div class="an-sub">${esc(g.title)}</div>${barsSvg(g.rows, { width: 300, labelW: 86, valueW: 52, label: g.title })}</div>`);
    out.push('</div>');
  }

  if (a.sections.length) {
    const hasCues = a.sections.some((s) => s.cues), hasOnsets = a.sections.some((s) => s.onsets !== null), hasCeil = a.sections.some((s) => s.ceiling);
    out.push(`<h4>Sections <span class="muted small">${a.sections.length}</span></h4><div class="an-table-wrap"><table class="an-table"><thead><tr><th>Start</th><th>Section</th><th>Energy</th><th>Perc.</th>${hasCeil ? '<th title="Natural ceiling: stars, MSD, notes per second, chord size">Ceiling</th>' : ''}<th title="Chart notes per second in the section">Chart NPS</th>${hasOnsets ? '<th title="Onsets found per second">Onsets/s</th>' : ''}${hasCues ? '<th title="Cues: drums · bass · vocals · melody">D·B·V·M</th>' : ''}<th>Parts</th></tr></thead><tbody>`);
    for (const s of a.sections) {
      const dot = s.mood ? `<i class="an-dot" style="background:${MOOD_COLOR[s.mood]}"></i>` : '';
      const br = s.breakMs > 0 ? ` <span class="an-tag" title="${Math.round(s.breakMs)} ms of drum break">break</span>` : '';
      const rel = s.relation ? `<div class="muted small">${esc(s.relation)}</div>` : '';
      out.push(`<tr${s.overCeiling ? ' class="an-over"' : ''}><td>${seekBtn(s.t0, `${fmtClock(s.t0)}–${fmtClock(s.t1)}`)}</td><td>${dot}${esc(s.label)}${br}${rel}</td>`
        + `<td>${s.energy === null ? '–' : pct(s.energy)}</td><td>${s.percussive === null ? '–' : pct(s.percussive)}</td>`
        + (hasCeil ? `<td>${s.ceiling ? `≤ ${s.ceiling.maxSr.toFixed(2)}★ · ${s.ceiling.maxMsd.toFixed(1)} MSD<div class="muted small">≤ ${s.ceiling.maxNps.toFixed(1)} NPS · chords ≤ ${s.ceiling.maxChordSize} · density ${pct(s.ceiling.densityScale)}</div>` : '–'}</td>` : '')
        + `<td title="${s.notes} notes">${s.nps.toFixed(2)}${s.overCeiling ? ' <span class="an-tag an-warn">over</span>' : ''}</td>`
        + (hasOnsets ? `<td>${s.onsetRate === null ? '–' : s.onsetRate.toFixed(2)}</td>` : '')
        + (hasCues ? `<td>${s.cues ? ANALYSIS_CUE_GROUPS.map((g) => s.cues![g]).join(' · ') : '–'}</td>` : '')
        + `<td>${esc(s.parts.join(', ') || '–')}</td></tr>`);
    }
    out.push('</tbody></table></div>');
  }

  if (a.structure.length) {
    out.push('<h4>Song structure</h4><div class="an-list">');
    for (const s of a.structure) out.push(`<div class="an-row">${seekBtn(s.t0, fmtClock(s.t0))}<span><b>${esc(`${s.name} ${s.letter}`)}</b> <span class="muted small">${fmtClock(s.t1 - s.t0)} · energy ${pct(s.energy)} · chart ${s.nps.toFixed(2)} NPS (${s.notes} notes)</span></span></div>`);
    out.push('</div>');
  }

  if (a.cueGroups.length) {
    out.push('<h4>Cues</h4>');
    out.push(barsSvg(a.cueGroups.map((g) => ({ label: g.group, value: g.perMin, max: Math.max(1, ...a.cueGroups.map((x) => x.perMin)), display: `${g.count}`, title: `${g.count} ${g.group} cues (${g.perMin.toFixed(0)}/min) · mean strength ${pct(g.strength)} · pitched ${pct(g.pitched)} · left ${pct(g.left)} / right ${pct(g.right)}` })), { width: 300, labelW: 70, valueW: 46, label: 'Cues per group' }));
    out.push(`<p class="muted small">${a.cueGroups.map((g) => `${g.group}: ${g.perMin.toFixed(0)}/min, strength ${pct(g.strength)}, pitched ${pct(g.pitched)}, L ${pct(g.left)} / R ${pct(g.right)}`).join(' · ')}</p>`);
    out.push(`<h4>Drum breaks <span class="muted small">${a.breaks.length}</span></h4>`);
    out.push(a.breaks.length ? `<div class="an-chips">${a.breaks.map((b) => seekBtn(b.t0, `${fmtClock(b.t0)} (${((b.t1 - b.t0) / 1000).toFixed(1)} s)`)).join('')}</div>` : '<p class="muted small">No stretch without drums.</p>');
  }

  if (a.onsets) {
    out.push(`<h4>Onsets</h4><p class="small">${a.onsets.count} sounds · ${a.onsets.perSec.toFixed(2)} per second · busiest ${a.onsets.peakPerSec} in 1 s at ${seekBtn(a.onsets.peakAt, fmtClock(a.onsets.peakAt))}</p>`);
  }

  if (a.instruments.length) {
    out.push('<h4>Instruments</h4>');
    out.push(barsSvg(a.instruments.map((p) => ({ label: p.name, value: p.share, max: 1, display: pct(p.share), title: `${p.name} (${p.source}): ${p.sounds} sounds, playing ${fmtClock(p.activeMs)}, leading ${fmtClock(p.leadMs)}` })), { width: 300, labelW: 70, valueW: 46, label: 'Instruments: share of the song playing' }));
    out.push(`<p class="muted small">${a.instruments.map((p) => `${p.name}: ${p.sounds} sounds, leads ${fmtClock(p.leadMs)} (${p.source})`).join(' · ')}</p>`);
  }
  if (a.annotations.length) {
    out.push('<h4>Your annotated parts</h4><div class="an-list">');
    for (const p of a.annotations) out.push(`<div class="an-row"><span><b>${esc(p.name)}</b> <span class="muted small">${p.regions} region${p.regions === 1 ? '' : 's'} · ${fmtClock(p.totalMs)} (${pct(p.share)})</span></span></div>`);
    out.push('</div>');
  }
  if (a.missing.length) out.push(`<ul class="an-missing muted small">${a.missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`);
  return out.join('');
}
