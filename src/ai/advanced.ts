/**
 * Advanced Settings for AI chart generation: the user steers Mapperatorinator's generation at three
 * points, each control on its own scale, every default leaving the current pipeline exactly as it is.
 *
 * 1. Before generation (modelPatch): sampling and the model's own descriptors. Precision makes the
 *    sampling more conservative (top_p), keystroke feel and expressiveness ask for or avoid the
 *    model's chord/jack/contrast tags (never against a tag the user chose), explicit model values
 *    (temperature, top_p, CFG, timeshift bias) override everything.
 * 2. Choosing among candidates (scoreChart, spliceSections): every candidate is scored on the
 *    user's criteria against the song's own sounds (cues.ts): onset sync weighted by instrument
 *    priority, timbre changes, melody direction, stereo direction, breaks, keystroke feel and
 *    loudness contrast. Best of N keeps the best candidate; with section-wise picking, each section
 *    of the song takes its notes from the candidate that serves it best.
 * 3. After generation (refineChart): optional, strength-scaled edits, each kept only if it does not
 *    make the chart worse to play (hand kinematics within 2 points, no more than 2 extra fast jacks):
 *    snapping notes onto the sounds near them, clearing notes off-sound in breaks and in quiet
 *    stretches, steering single notes' lanes toward the melody's direction and the sound's stereo
 *    side, accent chords at timbre changes, and keystroke feel (lighter or heavier chords, jack
 *    clean-up, hand balance).
 *
 * Instrument groups, pitch and position come from the mix (estimates). Nothing here imports the
 * standalone feel model.
 */
import { type Beatmap, type Note, cloneBeatmap, getKeys, sortNotes } from '../core/beatmap';
import { breakFastJacks, fixOverlaps } from '../tools/transforms';
import { dirt } from '../tools/cleanliness';
import { analyzeKinematics } from '../analysis/kinematics';
import { limits } from '../automap/sounddriven';
import { redLineAt } from '../core/timing';
import { AI_DECODING } from './decoding';
import { CUE_GROUPS, loudnessAt, type CueGroup, type MusicCue, type MusicCues } from './cues';
import type { Style } from '../automap/patternize';
import { MIX_SHAPES, type ShapeMix } from '../analysis/shapes';

const STYLE_NAMES: Style[] = ['balanced', 'stream', 'jumpstream', 'chordjack', 'tech', 'ln'];

export interface AiAdvancedSettings {
  /** weight of each instrument group's sounds, 0 (ignore) … 2 (double); 1 neutral */
  instruments: Record<CueGroup, number>;
  /** 0 model as is … 1: tight onset matching, snapping notes onto the sounds, clearing off-sound notes */
  onsetPrecision: number;
  /** 0 … 1: patterns change where the timbre changes */
  timbreSensitivity: number;
  /** 0 … 1: single notes move left/right with the melody going down/up */
  melodyFollow: number;
  /** 0 … 1: single notes sit on the side the sound comes from (stereo) */
  soundDirection: number;
  /** 0 … 1: where the drums stop, only notes on actual sounds remain */
  breakFollow: number;
  keystroke: {
    /** -1 light (fewer chords) … 0 as is … 1 heavy (more chords on strong hits) */
    chordWeight: number;
    /** 0 clean up fast jacks … 0.5 as is … 1 allow them (no clean-up, no anti-jack tags) */
    jackTolerance: number;
    /** 0 as is … 1 even out the two hands */
    handBalance: number;
  };
  /** 0 as is … 1: density follows the music's loudness (quiet parts thinner, contrast asked for) */
  expressiveness: number;
  /** explicit model values (override what the settings above suggest) and section-wise picking */
  model: { temperature?: number; topP?: number; cfgScale?: number; timeshiftBias?: number; sectionWise?: boolean };
  /**
   * force the user's patterns (forcepatterns.ts): the AI's rhythm stays, the columns are placed
   * again with this style / pattern mix; lane steering and hand balance are then left out
   */
  patterns: { force: boolean; style?: Style; mix?: Partial<ShapeMix>; tags?: string[] };
}

export const NEUTRAL_ADVANCED: AiAdvancedSettings = {
  instruments: { drums: 1, bass: 1, vocals: 1, melody: 1 },
  onsetPrecision: 0, timbreSensitivity: 0, melodyFollow: 0, soundDirection: 0, breakFollow: 0,
  keystroke: { chordWeight: 0, jackTolerance: 0.5, handBalance: 0 },
  expressiveness: 0,
  model: {},
  patterns: { force: false },
};

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, lo, hi) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? clamp(Number(v), lo, hi) : d);
const opt = (v: unknown, lo: number, hi: number) => (v === undefined || v === null || v === '' ? undefined : num(v, NaN, lo, hi));

/** settings from any JSON (request bodies, files): unknown or out-of-range values fall back or clamp */
export function normalizeAdvanced(x: unknown): AiAdvancedSettings {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, any>;
  const ins = (o.instruments ?? {}) as Record<string, unknown>, ks = (o.keystroke ?? {}) as Record<string, unknown>, m = (o.model ?? {}) as Record<string, unknown>;
  const pt = (o.patterns ?? {}) as Record<string, any>;
  const patterns: AiAdvancedSettings['patterns'] = { force: pt.force === true };
  if (patterns.force) {
    if (STYLE_NAMES.includes(pt.style)) patterns.style = pt.style;
    if (pt.mix && typeof pt.mix === 'object') {
      const mix = Object.fromEntries(MIX_SHAPES.filter((k) => Number.isFinite(Number(pt.mix[k])) && Number(pt.mix[k]) > 0).map((k) => [k, clamp(Number(pt.mix[k]), 0, 1)]));
      if (Object.keys(mix).length) patterns.mix = mix;
    }
    if (Array.isArray(pt.tags)) patterns.tags = pt.tags.filter((t: unknown) => typeof t === 'string').slice(0, 32);
  }
  const n = NEUTRAL_ADVANCED;
  const model: AiAdvancedSettings['model'] = {};
  const t = opt(m.temperature, 0.1, 1.5), p = opt(m.topP, 0.1, 1), c = opt(m.cfgScale, 0, 5), b = opt(m.timeshiftBias, -10, 10);
  if (t !== undefined && Number.isFinite(t)) model.temperature = t;
  if (p !== undefined && Number.isFinite(p)) model.topP = p;
  if (c !== undefined && Number.isFinite(c)) model.cfgScale = c;
  if (b !== undefined && Number.isFinite(b)) model.timeshiftBias = b;
  if (m.sectionWise === true) model.sectionWise = true;
  return {
    instruments: Object.fromEntries(CUE_GROUPS.map((g) => [g, num(ins[g], n.instruments[g], 0, 2)])) as Record<CueGroup, number>,
    onsetPrecision: num(o.onsetPrecision, 0, 0, 1), timbreSensitivity: num(o.timbreSensitivity, 0, 0, 1),
    melodyFollow: num(o.melodyFollow, 0, 0, 1), soundDirection: num(o.soundDirection, 0, 0, 1), breakFollow: num(o.breakFollow, 0, 0, 1),
    keystroke: { chordWeight: num(ks.chordWeight, 0, -1, 1), jackTolerance: num(ks.jackTolerance, 0.5, 0, 1), handBalance: num(ks.handBalance, 0, 0, 1) },
    expressiveness: num(o.expressiveness, 0, 0, 1), model, patterns,
  };
}

export function isNeutral(s: AiAdvancedSettings): boolean {
  return JSON.stringify(normalizeAdvanced(s)) === JSON.stringify(NEUTRAL_ADVANCED);
}

// ---------------------------------------------------------------- 1. before generation

export interface ModelPatch {
  temperature?: number; topP?: number; cfgScale?: number; timeshiftBias?: number;
  descriptors?: string[]; negativeDescriptors?: string[];
  /** what was changed and why, for the report */
  notes: string[];
}

/** model parameters and descriptors suggested by the settings, on top of the user's own request */
export function modelPatch(s: AiAdvancedSettings, base: { descriptors?: string[]; negativeDescriptors?: string[]; topP?: number }): ModelPatch {
  const pos = new Set(base.descriptors ?? []), neg = new Set(base.negativeDescriptors ?? []), notes: string[] = [];
  const ask = (tag: string, why: string) => { if (!pos.has(tag) && !neg.has(tag)) { pos.add(tag); notes.push(`asks for ${tag} (${why})`); } };
  const avoid = (tag: string, why: string) => { if (!pos.has(tag) && !neg.has(tag)) { neg.add(tag); notes.push(`avoids ${tag} (${why})`); } };
  const ks = s.keystroke;
  if (ks.chordWeight >= 0.5) ask('style/chordstream', 'heavy keystroke feel');
  if (ks.chordWeight <= -0.5) { avoid('style/chordjack', 'light keystroke feel'); avoid('style/chordstream', 'light keystroke feel'); }
  if (ks.jackTolerance <= 0.25) avoid('skillset/speedjack', 'low jack tolerance');
  if (s.expressiveness >= 0.5) ask('expression/high contrast', 'expressiveness');
  const out: ModelPatch = { notes };
  if (s.onsetPrecision > 0) {
    const tp = +Math.min(base.topP ?? AI_DECODING.topP, AI_DECODING.topP - 0.1 * s.onsetPrecision).toFixed(3);
    out.topP = tp;
    notes.push(`top_p ${tp} (onset precision: more conservative sampling, fewer stray notes)`);
  }
  for (const k of ['temperature', 'topP', 'cfgScale', 'timeshiftBias'] as const) {
    const v = s.model[k];
    if (v !== undefined) { out[k] = v; notes.push(`${k} ${v} (set by you)`); }
  }
  if (pos.size !== (base.descriptors ?? []).length) out.descriptors = [...pos];
  if (neg.size !== (base.negativeDescriptors ?? []).length) out.negativeDescriptors = [...neg];
  return out;
}

// ---------------------------------------------------------------- matching notes to sounds

interface Row { t: number; notes: Note[]; lanes: number[] }
const rowsOf = (notes: readonly Note[]): Row[] => {
  const out: Row[] = [];
  for (const n of sortNotes([...notes])) {
    const r = out[out.length - 1];
    if (r && Math.abs(n.time - r.t) <= 1) { r.notes.push(n); r.lanes.push(n.column); } else out.push({ t: n.time, notes: [n], lanes: [n.column] });
  }
  return out;
};
const nearestIdx = (ts: readonly number[], t: number) => {
  let lo = 0, hi = ts.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m] < t) lo = m + 1; else hi = m; }
  if (lo > 0 && (lo === ts.length || Math.abs(ts[lo - 1] - t) <= Math.abs(ts[lo] - t))) return lo - 1;
  return lo < ts.length ? lo : -1;
};

/** the chart's own sync convention: the median offset of its rows from the sounds near them (ms) */
export function syncOffset(rows: readonly { t: number }[], cues: readonly MusicCue[]): number {
  const ts = cues.map((c) => c.t), d: number[] = [];
  for (const r of rows) { const i = nearestIdx(ts, r.t); if (i >= 0 && Math.abs(r.t - ts[i]) <= 40) d.push(r.t - ts[i]); }
  d.sort((a, b) => a - b);
  return d.length ? d[d.length >> 1] : 0;
}

const tolOf = (s: AiAdvancedSettings) => 45 - 30 * s.onsetPrecision;

/** rows matched to the sound they play (each sound at most once) */
function matchRows(rows: readonly Row[], cues: readonly MusicCue[], tol: number, off: number): Map<Row, MusicCue> {
  const ts = cues.map((c) => c.t + off), used = new Set<number>(), out = new Map<Row, MusicCue>();
  for (const r of rows) {
    const i = nearestIdx(ts, r.t);
    let best = -1, bd = Infinity;
    for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < ts.length && !used.has(j)) { const dd = Math.abs(ts[j] - r.t); if (dd <= tol && (dd < bd || (dd === bd && cues[j].strength > cues[best].strength))) { best = j; bd = dd; } }
    if (best >= 0) { used.add(best); out.set(r, cues[best]); }
  }
  return out;
}

// ---------------------------------------------------------------- 2. scoring candidates

export interface ScoreParts { sync: number; timbre: number; melody: number; direction: number; breaks: number; keystroke: number; expression: number }
export interface ChartScore { total: number; parts: ScoreParts; weights: ScoreParts }

const pearson = (a: number[], b: number[]) => {
  const n = a.length; if (n < 3) return 0;
  const ma = a.reduce((s, x) => s + x, 0) / n, mb = b.reduce((s, x) => s + x, 0) / n;
  let num2 = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num2 += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return da > 0 && db > 0 ? num2 / Math.sqrt(da * db) : 0;
};
const center = (lanes: number[], K: number) => (lanes.reduce((s, l) => s + l, 0) / lanes.length + 0.5) / K - 0.5;

export function scoreWeights(s: AiAdvancedSettings): ScoreParts {
  const ks = s.keystroke;
  return {
    sync: 1 + s.onsetPrecision, timbre: s.timbreSensitivity, melody: s.melodyFollow, direction: s.soundDirection, breaks: s.breakFollow,
    keystroke: Math.abs(ks.chordWeight) + Math.abs(ks.jackTolerance - 0.5) * 2 + ks.handBalance, expression: s.expressiveness,
  };
}

/** how well a chart (or the part of it in [lo, hi)) serves the settings, 0..100 per criterion */
export function scoreChart(map: Beatmap, c: MusicCues, s: AiAdvancedSettings, range?: { lo: number; hi: number }): ChartScore {
  const K = getKeys(map), inR = (t: number) => !range || (t >= range.lo && t < range.hi);
  const notes = map.notes.filter((n) => inR(n.time));
  const rows = rowsOf(notes), cues = c.cues.filter((x) => inR(x.t));
  const off = syncOffset(rows, c.cues), match = matchRows(rows, cues, tolOf(s), off);
  const w = (x: MusicCue) => s.instruments[x.group] * (0.3 + 0.7 * x.strength);
  // sync: instrument-weighted recall of the prominent sounds, and precision of the rows
  const prominent = cues.filter((x) => x.strength >= 0.25 && s.instruments[x.group] > 0);
  const hit = new Set(match.values());
  const recall = prominent.reduce((a, x) => a + (hit.has(x) ? w(x) : 0), 0) / Math.max(1e-9, prominent.reduce((a, x) => a + w(x), 0));
  const precision = rows.length ? match.size / rows.length : 1;
  const sync = recall + precision > 0 ? (200 * recall * precision) / (recall + precision) : 0;
  // timbre: at strong timbre changes the pattern changes (chord size, or the row moves a third of the keyboard)
  let tAll = 0, tOk = 0;
  rows.forEach((r, i) => {
    const cue = match.get(r);
    if (!cue || cue.timbreJump < 0.6 || i === 0) return;
    tAll++;
    const p = rows[i - 1];
    if (p.notes.length !== r.notes.length || Math.abs(center(r.lanes, K) - center(p.lanes, K)) >= 1 / 3) tOk++;
  });
  // melody: consecutive pitched sounds played as single notes move the same way as the pitch
  let mAll = 0, mOk = 0, prev: { r: Row; c: MusicCue } | null = null;
  for (const r of rows) {
    const cue = match.get(r);
    if (!cue || cue.pitchHz === null || cue.group === 'drums' || r.notes.length !== 1) continue;
    if (prev && prev.c.group === cue.group && Math.abs(12 * Math.log2(cue.pitchHz / prev.c.pitchHz!)) >= 1) {
      mAll++;
      const dp = Math.sign(cue.pitchHz - prev.c.pitchHz!), dl = Math.sign(r.lanes[0] - prev.r.lanes[0]);
      if (dl === dp) mOk++; else if (dl === 0) mOk += 0.5;
    }
    prev = { r, c: cue };
  }
  // direction: rows of clearly panned sounds sit on that side
  let dAll = 0, dOk = 0;
  for (const [r, cue] of match) if (Math.abs(cue.pan) >= 0.25 && c.stereo) { dAll++; if (Math.sign(center(r.lanes, K)) === Math.sign(cue.pan)) dOk++; }
  // breaks: inside a break, notes are on actual sounds
  const breaks = c.breaks.filter((b) => !range || (b.t1 > range.lo && b.t0 < range.hi));
  let bSum = 0;
  for (const b of breaks) {
    const inB = rows.filter((r) => r.t >= b.t0 + off && r.t < b.t1 + off);
    const n = inB.reduce((a, r) => a + r.notes.length, 0), onSound = inB.filter((r) => match.has(r)).reduce((a, r) => a + r.notes.length, 0);
    bSum += n ? onSound / n : 1;
  }
  // keystroke feel
  const d = dirt({ ...map, notes });
  const per100 = notes.length ? (100 * d.fastJacks) / notes.length : 0;
  const meanRow = rows.length ? notes.length / rows.length : 1;
  const ks = s.keystroke;
  const keystroke = clamp(100 - (1 - ks.jackTolerance) * Math.min(60, 6 * per100) - ks.handBalance * Math.min(40, 200 * Math.max(0, d.handImbalance - 0.05)) + ks.chordWeight * clamp(20 * (meanRow - 1.4), -20, 20), 0, 100);
  // expression: notes per 2 s follow the loudness
  const lo = range?.lo ?? 0, hi = range?.hi ?? c.durationMs, dens: number[] = [], lv: number[] = [];
  for (let t = lo; t + 2000 <= hi; t += 2000) { dens.push(notes.filter((n) => n.time >= t && n.time < t + 2000).length); let e = 0; for (let u = t; u < t + 2000; u += 100) e += 10 ** (loudnessAt(c, u) / 10); lv.push(e / 20); }
  const parts: ScoreParts = {
    sync: +sync.toFixed(1), timbre: tAll ? +((100 * tOk) / tAll).toFixed(1) : 100, melody: mAll ? +((100 * mOk) / mAll).toFixed(1) : 100,
    direction: dAll ? +((100 * dOk) / dAll).toFixed(1) : 100, breaks: breaks.length ? +((100 * bSum) / breaks.length).toFixed(1) : 100,
    keystroke: +keystroke.toFixed(1), expression: +(50 + 50 * pearson(dens, lv)).toFixed(1),
  };
  const weights = scoreWeights(s);
  const sw = (Object.keys(parts) as (keyof ScoreParts)[]).reduce((a, k) => a + weights[k], 0);
  const total = (Object.keys(parts) as (keyof ScoreParts)[]).reduce((a, k) => a + weights[k] * parts[k], 0) / sw;
  return { total: +total.toFixed(2), parts, weights };
}

/**
 * Section-wise picking: each section takes its notes from the candidate that scores best there;
 * timing comes from the best candidate overall. Notes crossing a section boundary stay with the
 * section they start in; overlaps at the seams are removed.
 */
export function spliceSections(cands: readonly Beatmap[], c: MusicCues, s: AiAdvancedSettings, sections: readonly { t0: number; t1: number }[]): { map: Beatmap; picks: number[]; base: number } {
  const totals = cands.map((m) => scoreChart(m, c, s).total);
  const base = totals.indexOf(Math.max(...totals));
  const picks = sections.map((sec) => {
    const sc = cands.map((m) => scoreChart(m, c, s, { lo: sec.t0, hi: sec.t1 }).total);
    return sc.indexOf(Math.max(...sc));
  });
  const out = cloneBeatmap(cands[base]);
  const notes: Note[] = [];
  const last = sections.length ? sections[sections.length - 1].t1 : Infinity;
  sections.forEach((sec, i) => { for (const n of cands[picks[i]].notes) if (n.time >= sec.t0 && (n.time < sec.t1 || (i === sections.length - 1 && n.time >= last))) notes.push({ ...n }); });
  // notes before the first section come from the base candidate
  const first = sections.length ? sections[0].t0 : Infinity;
  for (const n of cands[base].notes) if (n.time < first) notes.push({ ...n });
  out.notes = sortNotes(notes);
  return { map: fixOverlaps(out), picks, base };
}

// ---------------------------------------------------------------- 3. after generation

export interface RefineReport {
  snapped: number; offSoundRemoved: number; breakNotesRemoved: number; quietNotesRemoved: number;
  relaned: number; accentsAdded: number; chordNotesRemoved: number; chordNotesAdded: number; jacksMoved: number; balanced: number;
  /** steps undone because they made the chart harder to play */
  rejected: string[];
}

type Step = (notes: Note[]) => { notes: Note[]; count: number };

export function refineChart(map: Beatmap, c: MusicCues, s: AiAdvancedSettings, o: { stars?: number } = {}): { map: Beatmap; report: RefineReport } {
  const K = getKeys(map);
  const rep: RefineReport = { snapped: 0, offSoundRemoved: 0, breakNotesRemoved: 0, quietNotesRemoved: 0, relaned: 0, accentsAdded: 0, chordNotesRemoved: 0, chordNotesAdded: 0, jacksMoved: 0, balanced: 0, rejected: [] };
  let cur = cloneBeatmap(map);
  cur.notes = sortNotes(cur.notes);
  if (!cur.notes.length || !c.cues.length) return { map: cur, report: rep };
  const jackMs = limits(o.stars ?? 4, K).jackMs;
  const off = syncOffset(rowsOf(cur.notes), c.cues);
  const cueTimes = c.cues.map((x) => x.t + off);
  const onSound = (t: number, tol: number) => { const i = nearestIdx(cueTimes, t); return i >= 0 && Math.abs(cueTimes[i] - t) <= tol; };
  const kinOf = (m: Beatmap) => analyzeKinematics(m).kinematicsScore;
  const free = (notes: Note[], col: number, t: number, end = t, gap = jackMs) =>
    !notes.some((n) => n.column === col && (n.endTime ?? n.time) >= t - gap && n.time <= end + gap);
  // guarded: kept only if hand kinematics drop at most 2 + 10 x the step's strength (the user asked
  // for that much) and no more than 2 fast jacks appear
  const apply = (name: string, key: keyof Omit<RefineReport, 'rejected'>, step: Step, strength: number | null = 0) => {
    const before = cur, r = step(sortNotes(before.notes.map((n) => ({ ...n }))));
    if (!r.count) return;
    const next = fixOverlaps({ ...cloneBeatmap(before), notes: sortNotes(r.notes) });
    if (strength !== null) {
      const kb = kinOf(before), ka = kinOf(next), jb = dirt(before).fastJacks, ja = dirt(next).fastJacks;
      if (ka < kb - 2 - 10 * strength || ja > jb + 2) { rep.rejected.push(`${name}: kinematics ${kb.toFixed(1)}→${ka.toFixed(1)}, fast jacks ${jb}→${ja}`); return; }
    }
    cur = next;
    rep[key] = r.count;
  };
  const p = s.onsetPrecision;
  // onto the sound: a note near a sound (in the chart's own sync convention) moves to the grid tick
  // nearest that sound when that tick is clearly closer to it (3 ms or more); notes stay snapped
  if (p > 0) {
    const tol = 8 + 22 * p;
    apply('snap', 'snapped', (notes) => {
      let count = 0;
      const strong = c.cues.filter((x) => x.strength >= 0.15 && s.instruments[x.group] > 0).map((x) => x.t + off);
      for (const n of notes) {
        const i = nearestIdx(strong, n.time);
        if (i < 0 || Math.abs(strong[i] - n.time) > tol) continue;
        const to = gridTick(cur, strong[i]);
        if (to === null || to === n.time || Math.abs(to - strong[i]) > Math.abs(n.time - strong[i]) - 3 || Math.abs(to - n.time) > tol) continue;
        if (n.endTime !== undefined && n.endTime - to < 30) continue;
        if (notes.some((m) => m !== n && m.column === n.column && (m.endTime ?? m.time) >= Math.min(to, n.time) - 1 && m.time <= Math.max(to, n.endTime ?? to) + 1)) continue;
        n.time = to; count++;
      }
      return { notes, count };
    }, null);
    if (p >= 0.75) {
      // rows on no sound at all (within 70 ms), at most 6% of the notes
      apply('off-sound', 'offSoundRemoved', (notes) => {
        const cap = Math.floor(notes.length * 0.06 * ((p - 0.7) / 0.3));
        const off2 = notes.filter((n) => !onSound(n.time, 70));
        const drop = new Set(off2.slice(0, cap));
        return { notes: notes.filter((n) => !drop.has(n)), count: drop.size };
      }, p);
    }
  }
  // breaks: where the drums stop, notes off any sound go (a share set by breakFollow)
  if (s.breakFollow > 0 && c.breaks.length) {
    apply('breaks', 'breakNotesRemoved', (notes) => {
      const drop = new Set<Note>();
      for (const b of c.breaks) {
        const inB = notes.filter((n) => n.time >= b.t0 + off && n.time < b.t1 + off);
        const offS = inB.filter((n) => !onSound(n.time, 35)).sort((x, y) => distTo(y.time) - distTo(x.time));
        for (const n of offS.slice(0, Math.round(offS.length * s.breakFollow))) drop.add(n);
      }
      return { notes: notes.filter((n) => !drop.has(n)), count: drop.size };
    }, s.breakFollow);
  }
  function distTo(t: number) { const i = nearestIdx(cueTimes, t); return i < 0 ? Infinity : Math.abs(cueTimes[i] - t); }
  // expressiveness: quiet stretches (bottom quarter of the song, 6 dB under its median) thin out
  if (s.expressiveness > 0) {
    apply('quiet', 'quietNotesRemoved', (notes) => {
      const win = 2000, lv: number[] = [], dens: number[] = [];
      for (let t = 0; t < c.durationMs; t += win) { let e = 0; for (let u = t; u < t + win; u += 100) e += loudnessAt(c, u); lv.push(e / 20); dens.push(notes.filter((n) => n.time >= t && n.time < t + win).length); }
      const sl = [...lv].sort((a, b) => a - b), q1 = sl[Math.floor(sl.length / 4)], med = sl[sl.length >> 1];
      const sd = [...dens].sort((a, b) => a - b), medD = sd[sd.length >> 1];
      const drop = new Set<Note>();
      lv.forEach((l, i) => {
        if (l > q1 || l > med - 6) return;
        const target = Math.floor(medD * (1 - 0.6 * s.expressiveness));
        const inW = notes.filter((n) => n.time >= i * win && n.time < (i + 1) * win);
        const extra = inW.length - target;
        if (extra <= 0) return;
        for (const n of inW.sort((x, y) => distTo(y.time) - distTo(x.time)).slice(0, extra)) drop.add(n);
      });
      return { notes: notes.filter((n) => !drop.has(n)), count: drop.size };
    }, s.expressiveness);
  }
  // lanes of single notes: toward the melody's direction and the sound's stereo side
  const m = s.melodyFollow, d = c.stereo ? s.soundDirection : 0;
  if ((m > 0 || d > 0) && K >= 2) {
    apply('lanes', 'relaned', (notes) => {
      const rows = rowsOf(notes), match = matchRows(rows, c.cues, tolOf(s), off);
      let count = 0, prev: { lane: number; cue: MusicCue } | null = null;
      for (const r of rows) {
        const cue = match.get(r);
        if (!cue || r.notes.length !== 1 || cue.group === 'drums' && d === 0) { if (r.notes.length === 1 && cue) prev = { lane: r.notes[0].column, cue }; continue; }
        const n = r.notes[0];
        const want = (lane: number) => {
          let v = 0;
          if (d > 0 && Math.abs(cue.pan) >= 0.25) v += d * (Math.sign(((lane + 0.5) / K) - 0.5) === Math.sign(cue.pan) ? 1 : -1);
          if (m > 0 && prev && cue.pitchHz && prev.cue.pitchHz && prev.cue.group === cue.group) {
            const dp = Math.sign(12 * Math.log2(cue.pitchHz / prev.cue.pitchHz));
            if (dp !== 0) v += m * (Math.sign(lane - prev.lane) === dp ? 1 : -1);
          }
          return v;
        };
        let best = n.column, bv = want(n.column);
        for (let l = 0; l < K; l++) if (l !== n.column && want(l) > bv + 0.5 && free(notes.filter((x) => x !== n), l, n.time, n.endTime ?? n.time)) { bv = want(l); best = l; }
        if (best !== n.column) { n.column = best; count++; }
        prev = { lane: n.column, cue };
      }
      return { notes, count };
    }, Math.max(m, d));
  }
  // accents: at strong timbre changes a single note becomes a two-note chord (other hand)
  if (s.timbreSensitivity > 0 && s.keystroke.chordWeight >= 0 && K >= 3) {
    apply('timbre accents', 'accentsAdded', (notes) => {
      const rows = rowsOf(notes), match = matchRows(rows, c.cues, tolOf(s), off), cap = Math.ceil(notes.length * 0.04 * s.timbreSensitivity);
      let count = 0;
      for (const r of rows) {
        const cue = match.get(r);
        if (count >= cap || !cue || r.notes.length !== 1 || cue.strength < 0.4 || cue.timbreJump < 1 - 0.4 * s.timbreSensitivity) continue;
        const add = otherHand(notes, r.notes[0], K, free);
        if (add !== null) { notes.push({ ...r.notes[0], column: add, endTime: undefined } as Note); count++; }
      }
      return { notes, count };
    }, s.timbreSensitivity);
  }
  const ks = s.keystroke;
  if (ks.chordWeight < 0) {
    apply('lighter chords', 'chordNotesRemoved', (notes) => {
      const rows = rowsOf(notes), match = matchRows(rows, c.cues, tolOf(s), off);
      const chordRows = new Set(rows.filter((r) => r.notes.length >= 2 && !(match.get(r)?.group === 'drums' && match.get(r)!.strength >= 0.6)).slice(0, Math.round(rows.length * -ks.chordWeight)));
      const drop = new Set<Note>();
      // keep one note, in a column the rows before and after do not use when there is one (no jack
      // made by the thinning), nearest the chord's own columns
      let prevLanes: number[] = [];
      rows.forEach((r, i) => {
        if (!chordRows.has(r)) { prevLanes = r.lanes; return; }
        const next = rows[i + 1]?.lanes ?? [];
        const keep = r.notes.find((n) => n.endTime !== undefined) ?? r.notes[0];
        if (keep.endTime === undefined) {
          const cols = Array.from({ length: K }, (_, l) => l).filter((l) => !prevLanes.includes(l) && !next.includes(l) && (l === keep.column || free(notes.filter((x) => !r.notes.includes(x)), l, keep.time)));
          if (cols.length) keep.column = cols.sort((x, y) => Math.min(...r.lanes.map((l) => Math.abs(l - x))) - Math.min(...r.lanes.map((l) => Math.abs(l - y))))[0];
        }
        for (const n of r.notes) if (n !== keep) drop.add(n);
        prevLanes = [keep.column];
      });
      return { notes: notes.filter((n) => !drop.has(n)), count: drop.size };
    }, -ks.chordWeight);
  }
  if (ks.chordWeight > 0 && K >= 3) {
    apply('heavier chords', 'chordNotesAdded', (notes) => {
      const rows = rowsOf(notes), match = matchRows(rows, c.cues, tolOf(s), off), cap = Math.ceil(notes.length * 0.1 * ks.chordWeight);
      let count = 0;
      for (const r of rows) {
        const cue = match.get(r);
        if (count >= cap || !cue || cue.group !== 'drums' || cue.strength < 0.6 || r.notes.length !== 1) continue;
        const add = otherHand(notes, r.notes[0], K, free);
        if (add !== null) { notes.push({ ...r.notes[0], column: add, endTime: undefined } as Note); count++; }
      }
      return { notes, count };
    }, ks.chordWeight);
  }
  if (ks.jackTolerance < 0.5 && K >= 4) {
    apply('jack clean-up', 'jacksMoved', () => { const r = breakFastJacks(cur, { maxRowSize: ks.jackTolerance < 0.25 ? 3 : 2 }); return { notes: r.map.notes, count: r.moved }; }, 1 - ks.jackTolerance);
  }
  if (ks.handBalance > 0 && K >= 2) {
    apply('hand balance', 'balanced', (notes) => {
      const half = K / 2, left = (l: number) => (K % 2 && l === (K - 1) / 2 ? 0 : l < half ? 1 : -1);
      let bal = notes.reduce((a, n) => a + left(n.column), 0);
      const goal = Math.abs(bal) * (1 - ks.handBalance);
      let count = 0;
      for (const r of rowsOf(notes)) {
        if (Math.abs(bal) <= goal) break;
        if (r.notes.length !== 1) continue;
        const n = r.notes[0], side = left(n.column);
        if (side === 0 || Math.sign(bal) !== side) continue;
        const to = K - 1 - n.column;
        if (free(notes.filter((x) => x !== n), to, n.time, n.endTime ?? n.time)) { n.column = to; bal -= 2 * side; count++; }
      }
      return { notes, count };
    }, ks.handBalance);
  }
  return { map: cur, report: rep };
}

/** the grid tick (1/1 … 1/16 and triplets of the red line in force) nearest t; simpler divisors win ties within 2 ms */
export function gridTick(map: Beatmap, t: number): number | null {
  const red = redLineAt(map, t);
  if (!red || !(red.beatLength > 0)) return null;
  let best: number | null = null, bd = Infinity;
  for (const div of [1, 2, 4, 3, 6, 8, 12, 16]) {
    const step = red.beatLength / div, tick = Math.round(red.time + Math.round((t - red.time) / step) * step), dd = Math.abs(tick - t);
    if (dd < bd - 2) { best = tick; bd = dd; }
  }
  return best;
}

/** a free column on the other hand for an added chord note, nearest the middle first */
function otherHand(notes: Note[], n: Note, K: number, free: (notes: Note[], col: number, t: number, end?: number) => boolean): number | null {
  const leftHand = n.column < K / 2;
  const cols = Array.from({ length: K }, (_, i) => i).filter((l) => (leftHand ? l >= Math.ceil(K / 2) : l < Math.floor(K / 2))).sort((a, b) => Math.abs(a - (K - 1) / 2) - Math.abs(b - (K - 1) / 2));
  for (const l of cols) if (free(notes, l, n.time)) return l;
  return null;
}

/** sections for section-wise picking: the profile's sections, else 16-second stretches */
export function sectionsFor(durationMs: number, profileSections?: readonly { t0: number; t1: number }[]): { t0: number; t1: number }[] {
  if (profileSections?.length) return profileSections.map((x) => ({ t0: x.t0, t1: x.t1 }));
  const out: { t0: number; t1: number }[] = [];
  for (let t = 0; t < durationMs; t += 16000) out.push({ t0: t, t1: Math.min(durationMs, t + 16000) });
  return out;
}
