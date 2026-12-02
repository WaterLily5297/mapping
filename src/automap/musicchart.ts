/**
 * A chart built from the music's own structure (musicmap.ts): instruments, their lines, timbre,
 * the roles between them and the tension.
 *
 * - Timing: every note a line plays (articulated or legato) and every drum hit, at its own time to
 *   the millisecond (plus the measured sync lead); nothing on a grid.
 * - Which notes: by weight. The main line counts most, then an answering phrase and a
 *   counter-melody; the bass and the kick and snare a little; hats, accompaniment and ornaments
 *   less; tension raises everything where the music builds; a sound entering after silence counts
 *   more. The amount is searched for the star target (no notes are invented when the music cannot
 *   reach it).
 * - Lanes: the keyboard is shared out between the roles playing in each moment, in register order
 *   (low left, high right): the bass, the drums, the accompaniment, a counter-melody or answer, the
 *   main line with the widest band. Within its band each line follows its own pitch: a step moves
 *   one lane, a leap jumps in proportion to its size and a repeated note stays. Kick, snare and hats sit low, middle and high in the drum
 *   band. With three keys or fewer every role uses the whole keyboard.
 * - Chords: parts attacking together are a chord, one note each in its own band; a piano or guitar
 *   chord adds notes in its band, within the measured limits.
 * - Holds: a sustained note (vocal, synth, pad, a held piano or bass note) is a hold that ends when
 *   the note ends.
 * - Playability last, with the limits measured on ranked charts per key count (sounddriven.ts).
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import { LoopGuard } from '../core/guard';
import { starRating } from '../analysis/difficulty';
import { limits, LIMIT_SHARE, SYNC_LEAD_MS, type PriorityMark } from './sounddriven';
import type { MusicMap, Part, PartSound, Role, RoleWindow, Instrument, DrumHit } from './musicmap';
import { tensionAt, windowAt } from './musicmap';
import type { MelodyNote } from './melody';
import { arrangeLanes, applyMusicChartMotifs, hasLaneModel, type LaneLink, type LaneRule } from './learnedlanes';
import { timbreChange } from './timbre';

export interface MusicChartOptions {
  keys: number;
  stars: number;
  holds?: number;
  learnedLanes?: boolean;
  timing?: { time: number; beatLength: number; meter?: number }[];
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
  weights?: { attack?: number; timbre?: number; voice?: number };
  priority?: PriorityMark[];
  range?: { lo: number; hi: number };
}

export interface MusicEvent {
  t: number;
  part: Part;
  inst: Instrument;
  role: Role;
  weight: number;
  timbreChange?: number;
  midi: number | null;
  interval: number;
  kind: MelodyNote['kind'] | 'hit';
  drum?: DrumHit;
  sound?: PartSound;
  poly: number;
  /** the note's end (ms), when it is sustained */
  end?: number;
  ornament: boolean;
}

export interface MusicChartResult {
  map: Beatmap;
  stars: number;
  report: {
    events: number; chosen: number; notes: number; chords: number; holds: number; moved: number; dropped: number;
    byRole: Record<string, number>; byInstrument: Record<string, number>;
    melodySteps: number; melodyDirectionKept: number; leaps: number; leapsJumped: number;
    laneArrangement?: ReturnType<typeof arrangeLanes>;
  };
}

const ROLE_BONUS: Record<Role, number> = { main: 0.3, response: 0.2, counter: 0.15, doubling: 0, bass: 0.05, drums: 0, accompaniment: -0.1 };
const DRUM_BONUS: Record<DrumHit, number> = { kick: 0.1, snare: 0.1, tom: 0.05, hat: -0.1 };
const SUSTAINING: Instrument[] = ['vocal', 'synth', 'pad', 'other', 'guitar'];

export function musicRole(w: RoleWindow | null, inst: Instrument): Role {
  if (inst === 'drums' || inst === 'bass') return inst;
  if (w?.main === inst) return 'main';
  if (w?.second === inst) {
    if (w.relation === 'call-response') return 'response';
    if (w.relation === 'counter' || w.relation === 'doubling') return w.relation;
  }
  return 'accompaniment';
}

/** the musical events, with their role and weight */
export function musicEvents(m: MusicMap, o: Pick<MusicChartOptions, 'weights' | 'priority'> = {}): MusicEvent[] {
  const wA = o.weights?.attack ?? 1, wT = o.weights?.timbre ?? 1, wV = o.weights?.voice ?? 1;
  const ev: MusicEvent[] = [];
  for (const p of m.parts) {
    const used = new Set<PartSound>();
    const attacks = new Map(p.sounds.map((s) => [Math.round(s.time), s]));
    for (const n of p.notes) {
      const s = n.articulated ? attacks.get(n.t0) : undefined;
      if (s && used.has(s)) continue;
      if (s) used.add(s);
      else if (n.kind === 'repeat' || n.clarity < 0.82 || n.t1 - n.t0 < 90) continue;
      const strength = s ? 0.55 * s.salience + 0.3 * Math.min(1, s.rise / 30) : 0.3 * n.clarity;
      ev.push({ t: n.t0, part: p, inst: p.instrument, role: musicRole(windowAt(m, n.t0), p.instrument), weight: wA * strength, midi: n.midi, interval: n.interval, kind: n.kind, sound: s ?? undefined, poly: s?.polyphony ?? 1, end: n.sustained || (p.instrument === 'bass' && n.t1 - n.t0 >= 600) ? n.t1 : undefined, ornament: n.ornament });
    }
    for (const s of p.sounds) {
      if (used.has(s)) continue;
      ev.push({ t: s.time, part: p, inst: p.instrument, role: musicRole(windowAt(m, s.time), p.instrument), weight: wA * (0.55 * s.salience + 0.3 * Math.min(1, s.rise / 30)), midi: null, interval: 0, kind: 'hit', drum: s.drum, sound: s, poly: s.polyphony, ornament: false });
    }
  }
  ev.sort((a, b) => a.t - b.t);
  const lastOfPart = new Map<Part, MusicEvent>();
  for (const e of ev) {
    let w = e.weight + ROLE_BONUS[e.role] * (e.role === 'main' || e.inst === 'vocal' ? wV : 1);
    if (e.drum) w += DRUM_BONUS[e.drum];
    if (e.ornament) w -= 0.15;
    if (e.end !== undefined) w += 0.05;
    w += 0.25 * (tensionAt(m, e.t) - 0.5);
    const prev = lastOfPart.get(e.part);
    if (!prev || e.t - prev.t > 600) w += 0.12;
    // a change of timbre within the part (a new articulation, a new sound)
    const sp = prev?.sound, sc = e.sound;
    if (sp && sc) {
      e.timbreChange = Math.min(0.1, timbreChange(sp.timbre, sc.timbre));
      w += wT * e.timbreChange;
    }
    for (const mk of o.priority ?? []) if (e.t >= mk.t0 && e.t <= mk.t1) {
      const f = mk.focus ?? 'any';
      const hit = f === 'any' || (f === 'drums' && e.inst === 'drums') || (f === 'voice' && e.inst === 'vocal') || (f === 'melody' && (e.role === 'main' || e.role === 'counter' || e.role === 'response'));
      w += (hit ? 0.25 : 0.05) * (mk.strength ?? 1);
    }
    e.weight = Math.max(0, Math.min(1.5, w));
    lastOfPart.set(e.part, e);
  }
  return ev;
}

/** typical register of a role in a window, for ordering the bands low to high */
const REGISTER: Record<Role, number> = { bass: 0, drums: 1, accompaniment: 2, doubling: 3, counter: 3, response: 3, main: 4 };

/** the lane bands for the roles playing around t: contiguous, low register left, the main line widest */
export function bands(roles: Role[], K: number): Map<Role, { lo: number; hi: number }> {
  const out = new Map<Role, { lo: number; hi: number }>();
  const uniq = [...new Set(roles)].sort((a, b) => REGISTER[a] - REGISTER[b]);
  if (K <= 3 || uniq.length <= 1) { for (const r of uniq) out.set(r, { lo: 0, hi: K - 1 }); return out; }
  // lanes per role: one each, the main line the rest (at least half); too many roles share
  let roleList = uniq;
  for (let guard = 0; guard < uniq.length && roleList.length > Math.max(2, K - Math.ceil(K / 2) + 1); guard++) {
    const drop = roleList.includes('accompaniment') ? 'accompaniment' : roleList.includes('doubling') ? 'doubling' : roleList[1];
    const next = roleList.filter((r) => r !== drop);
    if (next.length >= roleList.length) break;
    roleList = next;
  }
  const main = roleList.includes('main') ? 'main' : roleList[roleList.length - 1];
  const others = roleList.filter((r) => r !== main);
  const each = Math.max(1, Math.floor((K - Math.ceil(K / 2)) / Math.max(1, others.length)));
  let lane = 0;
  for (const r of roleList) {
    const w = r === main ? K - each * others.length : each;
    out.set(r, { lo: lane, hi: lane + w - 1 });
    lane += w;
  }
  for (const r of uniq) if (!out.has(r)) out.set(r, out.get('accompaniment') ?? out.get(main)!);
  return out;
}

export function instrumentLimits(stars: number, keys: number) {
  const limitsForChart = limits(stars, keys);
  const rowGap = Math.round(limitsForChart.rowMs / LIMIT_SHARE);
  // A rolling second allows one note per measured row plus room for one full chord.
  return { ...limitsForChart, rowGap, peakNotes: Math.ceil(1000 / rowGap) + limitsForChart.maxChord - 1 };
}

function build(ev: MusicEvent[], threshold: number, o: MusicChartOptions, m: MusicMap, limitBursts = false) {
  const K = o.keys, lim = instrumentLimits(o.stars, K), lead = SYNC_LEAD_MS, holdsAmt = o.holds ?? 0.5;
  const peakNotes = limitBursts ? lim.peakNotes : Infinity;
  const inRange = (t: number) => !o.range || (t >= o.range.lo && t <= o.range.hi);
  // Use the measured row gap for instrument charts. Layered attacks within 8 ms keep their times.
  const order = ev.map((_, i) => i).filter((i) => ev[i].weight >= threshold && inRange(ev[i].t)).sort((a, b) => ev[b].weight - ev[a].weight);
  const times: number[] = [];
  const chosen: number[] = [];
  const pos = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const md = (lo + hi) >> 1; if (times[md] < t) lo = md + 1; else hi = md; } return lo; };
  for (const i of order) {
    const t = Math.round(ev[i].t), k = pos(t);
    if ((times[pos(t + 9)] ?? Infinity) < t + lim.rowGap || (times[pos(t - 8) - 1] ?? -Infinity) > t - lim.rowGap) continue;
    times.splice(k, 0, t);
    chosen.push(i);
  }
  chosen.sort((a, b) => ev[a].t - ev[b].t || REGISTER[ev[a].role] - REGISTER[ev[b].role]);
  // the local pitch range of each part (for placing pitch inside its band)
  const rangeOf = (p: Part, t: number) => {
    const ns = p.notes.filter((n) => Math.abs(n.t0 - t) < 6000).map((n) => n.midi).sort((a, b) => a - b);
    return ns.length >= 3 ? [ns[Math.floor(ns.length * 0.1)], ns[Math.floor(ns.length * 0.9)]] : [ns[0] ?? 60, (ns[0] ?? 60) + 12];
  };
  const notes: Note[] = [];
  const laneLast = new Array(K).fill(-Infinity), laneFree = new Array(K).fill(-Infinity);
  const lastLane = new Map<Part, { note: Note; event: MusicEvent }>();
  // Anatomical hand tracker (2 hands for 1K..10K; 4 hands = 2-player coop for 11K..18K)
  const nHands = K > 10 ? 4 : 2;
  const ergoHand = (c: number): number => {
    if (K <= 1) return 0;
    if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
    const pSplit = Math.floor(K / 2);
    if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
    return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
  };
  const handUse = new Array<number>(nHands).fill(0);
  const handLastCol = new Array<number>(nHands).fill(-1);
  const handLastT = new Array<number>(nHands).fill(-Infinity);
  const modeledKeys = limitBursts && o.learnedLanes !== false && hasLaneModel(K) ? K : undefined;
  const rules: LaneRule[] = [], links: LaneLink[] = [];
  let moved = 0, dropped = 0, chords = 0, holds = 0, steps = 0, kept = 0, leaps = 0, jumped = 0;
  const byRole: Record<string, number> = {}, byInst: Record<string, number> = {};
  let rowT = -Infinity, rowCount = 0, rowLanes: number[] = [], oldest = 0;
  for (const i of chosen) {
    const e = ev[i];
    const t = Math.round(e.t + lead);
    if (t < 0) continue;
    while (oldest < notes.length && notes[oldest].time <= t - 1000) oldest++;
    const noteSlots = peakNotes - (notes.length - oldest);
    if (!noteSlots) { dropped++; continue; }
    if (t - rowT > 8) {
      if (rowCount > 1) chords++;
      for (let h = 0; h < nHands; h++) handUse[h] *= 0.94;
      rowT = t; rowCount = 0; rowLanes = [];
    }
    const w = windowAt(m, e.t);
    const roles = w?.active.map((inst) => musicRole(w, inst)) ?? [];
    if (!roles.includes(e.role)) roles.push(e.role);
    const band = bands(roles, K).get(e.role)!;
    const bw = band.hi - band.lo + 1;
    const prev = lastLane.get(e.part);
    const continuing = prev && t - Math.round(prev.event.t + lead) < 1000 && e.kind !== 'first';
    let delta: number | null = null;
    if (continuing && K > 1 && !e.drum) {
      if (e.midi !== null && prev.event.midi !== null) delta = Math.round(e.midi) - Math.round(prev.event.midi);
      else if (e.midi === null && prev.event.midi === null && e.sound && prev.event.sound) {
        const brightness = Math.log2((e.sound.timbre.centroid + 50) / (prev.event.sound.timbre.centroid + 50));
        delta = Math.abs(brightness) < 0.12 ? 0 : Math.sign(brightness);
      }
    }
    const leap = e.kind === 'leap' && delta !== null && Math.sign(delta) === Math.sign(e.interval);
    let lane = band.lo + Math.round((bw - 1) / 2);
    if (e.drum) lane = e.drum === 'kick' ? band.lo : e.drum === 'hat' ? band.hi : e.drum === 'snare' ? lane : band.lo + Math.min(bw - 1, 1);
    else if (e.midi !== null) {
      const [lo, hi] = rangeOf(e.part, e.t);
      const span = Math.max(2, hi - lo);
      lane = band.lo + Math.round(Math.max(0, Math.min(1, (e.midi - lo) / span)) * (bw - 1));
      if (delta !== null) {
        const steps = leap ? Math.max(2, Math.round(Math.abs(e.interval) / span * (bw - 1))) : Math.min(1, Math.abs(delta));
        lane = prev!.note.column + Math.sign(delta) * steps;
      }
    } else if (delta !== null) lane = prev!.note.column + delta;
    const free = (x: number) => !rowLanes.includes(x) && t - laneLast[x] >= lim.jackMs && laneFree[x] <= t;
    const inBand = (x: number) => x >= band.lo && x <= band.hi;
    const available = Array.from({ length: K }, (_, k) => k).filter(free);
    const handCountIn = (arr: number[], h: number) => arr.reduce((s0, c) => s0 + (ergoHand(c) === h ? 1 : 0), 0);
    const totHandUse = handUse.reduce((s0, v) => s0 + v, 0) + 1;
    const scoreCand = (x: number, ref: number, currentRow: number[], keepBandStrict: boolean, isLeap: boolean, isMelodicPrimary: boolean) => {
      const h = ergoHand(x);
      const hc = handCountIn(currentRow, h);
      let cost = Math.abs(x - ref) * (isMelodicPrimary ? 2.2 : 1.0);
      if (!inBand(x)) cost += keepBandStrict ? 100 : 2.0;
      if (isLeap && prev && Math.abs(x - prev.note.column) < 2) cost += 8;
      // Avoid 3+ simultaneous notes on one anatomical hand
      if (K >= 4 && hc >= 2) cost += 35;
      else if (!isMelodicPrimary && K >= 4 && hc >= 1 && currentRow.length > 0) cost += 5;
      // Hand balance across all hands (gentle on pitch-contour primary notes so leaps retain room inside their band)
      const balW = isMelodicPrimary ? 0.6 : (e.inst === 'bass' ? 0.8 : 4.5);
      cost += (handUse[h] / totHandUse - 1 / nHands) * balW;
      // Smooth finger locality on multi-K: reward adjacent rolls, avoid fast wide same-hand finger skips (never punish deliberate leaps)
      if (!isLeap && K >= 5 && handLastCol[h] >= 0) {
        const dtH = t - handLastT[h];
        const df = Math.abs(x - handLastCol[h]);
        const locScale = isMelodicPrimary ? 0.45 : 1.0;
        if (df === 1 && dtH >= 45 && dtH <= 260) cost -= 0.9 * locScale;
        else if (df >= 2 && dtH < 190 && K >= 6) cost += (df - 1) * ((190 - dtH) / 140) * 2.2 * locScale;
      }
      return cost;
    };
    const melodicPrimary = e.midi !== null && !e.drum;
    const primary = available
      .filter((x) => delta === null || Math.sign(x - prev!.note.column) === Math.sign(delta))
      .sort((a, b) => scoreCand(a, lane, rowLanes, true, leap, melodicPrimary) - scoreCand(b, lane, rowLanes, true, leap, melodicPrimary));
    if (e.inst === 'bass' && K > 3 && primary.length && primary[0] > Math.max(Math.ceil(K / 3) - 1, band.hi)) primary.length = 0;
    if (!primary.length || rowLanes.length >= lim.maxChord) { dropped++; continue; }
    const head = primary[0];
    if (head !== lane) moved++;
    const extraNeed = Math.min(e.poly - 1, lim.maxChord - rowLanes.length - 1, noteSlots - 1);
    const placed = [head];
    const rowWithPlaced = [...rowLanes, head];
    const handCap = K <= 3 ? K : Math.max(2, Math.ceil((rowLanes.length + 1 + extraNeed) / nHands));
    for (let k = 0; k < extraNeed; k++) {
      const cands = available
        .filter((x) => !placed.includes(x) && handCountIn(rowWithPlaced, ergoHand(x)) < handCap)
        .sort((a, b) => scoreCand(a, K - 1 - head, rowWithPlaced, false, false, false) - scoreCand(b, K - 1 - head, rowWithPlaced, false, false, false));
      if (!cands.length) break;
      placed.push(cands[0]);
      rowWithPlaced.push(cands[0]);
    }
    if (e.midi !== null && delta) {
      steps++; kept++;
      if (leap) { leaps++; if (Math.abs(head - prev!.note.column) >= 2 || bw < 3) jumped++; }
    }
    const holdMin = 1250 - 1050 * holdsAmt;
    for (const c of placed) {
      const note: Note = { time: t, column: c } as Note;
      if (c === placed[0] && e.end !== undefined && e.end - e.t >= holdMin && (SUSTAINING.includes(e.inst) || e.inst === 'bass' || e.inst === 'piano')) { note.endTime = Math.round(e.end + lead); holds++; }
      if (c === head && (e.midi !== null || e.drum || e.sound)) lastLane.set(e.part, { note, event: e });
      if (modeledKeys) {
        const fixed = !!e.drum || !inBand(c);
        // An audible timbre change gives the sound's original lane more weight.
        const anchor = 0.08 + (c === head ? 2 * (e.timbreChange ?? 0) : 0);
        rules.push({ note, lo: fixed ? c : band.lo, hi: fixed ? c : band.hi, anchor });
        if (c === head && delta !== null && prev) {
          const distance = leap && Math.abs(head - prev.note.column) >= 2 ? 2 : 0;
          links.push({ before: prev.note, after: note, direction: Math.sign(delta), distance, kind: e.midi !== null ? 'pitch' : 'brightness' });
        }
      }
      notes.push(note);
      laneLast[c] = t;
      laneFree[c] = note.endTime !== undefined ? note.endTime + lim.jackMs * 0.5 : t;
      rowLanes.push(c);
      rowCount++;
      const eh = ergoHand(c);
      handUse[eh] += 1;
      handLastCol[eh] = c;
      handLastT[eh] = t;
    }
    byRole[e.role] = (byRole[e.role] ?? 0) + 1;
    byInst[e.inst] = (byInst[e.inst] ?? 0) + 1;
  }
  if (rowCount > 1) chords++;
  const map = createBeatmap({ keys: K, ...o.metadata, bpm: 120, offset: 0 });
  if (o.timing?.length) map.timingPoints = o.timing.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength, meter: l.meter ?? 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }));
  const laneArrangement = modeledKeys ? arrangeLanes(rules, links, modeledKeys, lim.jackMs) : undefined;
  if (modeledKeys && o.timing?.length && o.timing[0].beatLength > 0) {
    const tp = o.timing[0];
    applyMusicChartMotifs(rules, links, modeledKeys, lim.jackMs, tp.beatLength * Math.max(1, Math.round(tp.meter ?? 4)), tp.time);
  }
  map.notes = sortNotes(notes);
  return { map, report: { events: ev.length, chosen: chosen.length, notes: notes.length, chords, holds, moved, dropped, byRole, byInstrument: byInst, melodySteps: steps, melodyDirectionKept: kept, leaps, leapsJumped: jumped, laneArrangement } };
}

/** Choose the strength threshold, then enforce the burst limit without admitting weaker events. */
export function generateFromMusic(m: MusicMap, o: MusicChartOptions): MusicChartResult {
  const ev = musicEvents(m, o);
  let lo = 0, hi = 1.5, bestThreshold = 0, bestErr = Infinity;
  const rating = (map: Beatmap) => map.notes.length ? starRating(map).stars : 0;
  const guard = new LoopGuard({ maxIterations: 15, maxMs: 30_000, convergenceEps: 1e-4, stagnationLimit: 4 });
  for (let it = 0; it < 15 && guard.step(); it++) {
    const th = it === 0 ? 0 : (lo + hi) / 2;
    const st = rating(build(ev, th, o, m).map);
    const err = Math.abs(st - o.stars);
    if (err < bestErr) { bestThreshold = th; bestErr = err; }
    if (err < 0.03 || guard.observe(bestErr)) break;
    if (it === 0) continue;
    if (st > o.stars) lo = th; else hi = th;
  }
  const result = build(ev, bestThreshold, o, m, true);
  return { ...result, stars: +rating(result.map).toFixed(2) };
}
