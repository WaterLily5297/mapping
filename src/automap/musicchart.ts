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
 *   one lane, a leap jumps in proportion to its size, a repeated note stays; a line that runs off
 *   its band restarts at the other end. Kick, snare and hats sit low, middle and high in the drum
 *   band. With three keys or fewer every role uses the whole keyboard.
 * - Chords: parts attacking together are a chord, one note each in its own band; a piano or guitar
 *   chord adds notes in its band, and a tension peak one more, within the measured limits.
 * - Holds: a sustained note (vocal, synth, pad, a held piano or bass note) is a hold that ends when
 *   the note ends.
 * - Playability last, with the limits measured on ranked charts per key count (sounddriven.ts).
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import { starRating } from '../analysis/difficulty';
import { limits, SYNC_LEAD_MS, type PriorityMark } from './sounddriven';
import type { MusicMap, Part, PartSound, Role, Instrument, DrumHit } from './musicmap';
import { tensionAt, windowAt } from './musicmap';
import type { MelodyNote } from './melody';

export interface MusicChartOptions {
  keys: number;
  stars: number;
  holds?: number;
  timing?: { time: number; beatLength: number; meter?: number }[];
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
  weights?: { attack?: number; timbre?: number; voice?: number };
  priority?: PriorityMark[];
  range?: { lo: number; hi: number };
  leadMs?: number;
}

export interface MusicEvent {
  t: number;
  part: Part;
  inst: Instrument;
  role: Role;
  weight: number;
  midi: number | null;
  interval: number;
  kind: MelodyNote['kind'] | 'hit';
  drum?: DrumHit;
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
  };
}

const ROLE_BONUS: Record<Role, number> = { main: 0.3, response: 0.2, counter: 0.15, doubling: 0, bass: 0.05, drums: 0, accompaniment: -0.1 };
const DRUM_BONUS: Record<DrumHit, number> = { kick: 0.1, snare: 0.1, tom: 0.05, hat: -0.1 };
const SUSTAINING: Instrument[] = ['vocal', 'synth', 'pad', 'other', 'guitar'];

/** the musical events, with their role and weight */
export function musicEvents(m: MusicMap, o: Pick<MusicChartOptions, 'weights' | 'priority'> = {}): MusicEvent[] {
  const wA = o.weights?.attack ?? 1, wT = o.weights?.timbre ?? 1, wV = o.weights?.voice ?? 1;
  const ev: MusicEvent[] = [];
  const roleOf = (inst: Instrument, t: number): Role => {
    if (inst === 'drums') return 'drums';
    if (inst === 'bass') return 'bass';
    const w = windowAt(m, t);
    if (!w) return 'accompaniment';
    if (w.main === inst) return 'main';
    if (w.second === inst) return w.relation === 'counter' ? 'counter' : w.relation === 'call-response' ? 'response' : w.relation === 'doubling' ? 'doubling' : 'accompaniment';
    return 'accompaniment';
  };
  for (const p of m.parts) {
    const used = new Set<PartSound>();
    const near = (t: number) => { let best: PartSound | null = null; for (const s of p.sounds) if (Math.abs(s.time - t) <= 25 && (!best || Math.abs(s.time - t) < Math.abs(best.time - t))) best = s; return best; };
    for (const n of p.notes) {
      const s = near(n.t0);
      if (s) used.add(s);
      const strength = s ? 0.55 * s.salience + 0.3 * Math.min(1, s.rise / 30) : 0.45;
      ev.push({ t: n.t0, part: p, inst: p.instrument, role: roleOf(p.instrument, n.t0), weight: wA * strength, midi: n.midi, interval: n.interval, kind: n.kind, poly: s?.polyphony ?? 1, end: n.sustained || (p.instrument === 'bass' && n.t1 - n.t0 >= 600) ? n.t1 : undefined, ornament: n.ornament });
    }
    for (const s of p.sounds) {
      if (used.has(s)) continue;
      ev.push({ t: s.time, part: p, inst: p.instrument, role: roleOf(p.instrument, s.time), weight: wA * (0.55 * s.salience + 0.3 * Math.min(1, s.rise / 30)), midi: null, interval: 0, kind: 'hit', drum: s.drum, poly: s.polyphony, ornament: false });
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
    const sp = prev && e.part.sounds.find((s) => Math.abs(s.time - prev.t) <= 25), sc = e.part.sounds.find((s) => Math.abs(s.time - e.t) <= 25);
    if (sp && sc) w += wT * Math.min(0.1, Math.abs(sp.timbre.hardness - sc.timbre.hardness) * 0.1 + Math.abs(Math.log2((sp.timbre.centroid + 50) / (sc.timbre.centroid + 50))) * 0.05);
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
  while (roleList.length > Math.max(2, K - Math.ceil(K / 2) + 1)) roleList = roleList.filter((r) => r !== (roleList.includes('accompaniment') ? 'accompaniment' : roleList.includes('doubling') ? 'doubling' : roleList[1]));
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

function build(ev: MusicEvent[], threshold: number, o: MusicChartOptions, m: MusicMap) {
  const K = o.keys, lim = limits(o.stars, K), lead = o.leadMs ?? SYNC_LEAD_MS, holdsAmt = o.holds ?? 0.5;
  const inRange = (t: number) => !o.range || (t >= o.range.lo && t <= o.range.hi);
  // choose: the heaviest events, rows at least rowMs apart (events within 8 ms are one row)
  const order = ev.map((_, i) => i).filter((i) => ev[i].weight >= threshold && inRange(ev[i].t)).sort((a, b) => ev[b].weight - ev[a].weight);
  const times: number[] = [];
  const chosen: number[] = [];
  const pos = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const md = (lo + hi) >> 1; if (times[md] < t) lo = md + 1; else hi = md; } return lo; };
  for (const i of order) {
    const t = ev[i].t, k = pos(t);
    const clash = (k < times.length && times[k] - t < lim.rowMs && times[k] - t > 8) || (k > 0 && t - times[k - 1] < lim.rowMs && t - times[k - 1] > 8);
    if (clash) continue;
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
  const laneHold: (Note | null)[] = new Array(K).fill(null);
  const lastLane = new Map<Part, number>();
  let moved = 0, dropped = 0, chords = 0, holds = 0, steps = 0, kept = 0, leaps = 0, jumped = 0;
  const byRole: Record<string, number> = {}, byInst: Record<string, number> = {};
  let rowT = -Infinity, rowCount = 0, rowLanes: number[] = [];
  for (const i of chosen) {
    const e = ev[i];
    const t = Math.round(e.t + lead);
    if (t < 0) continue;
    if (t - rowT > 8) { if (rowCount > 1) chords++; rowT = t; rowCount = 0; rowLanes = []; }
    const w = windowAt(m, e.t);
    const roles: Role[] = [];
    if (w) for (const inst of w.active) roles.push(inst === 'drums' ? 'drums' : inst === 'bass' ? 'bass' : inst === w.main ? 'main' : inst === w.second ? (w.relation === 'counter' ? 'counter' : w.relation === 'call-response' ? 'response' : w.relation === 'doubling' ? 'doubling' : 'accompaniment') : 'accompaniment');
    if (!roles.includes(e.role)) roles.push(e.role);
    const band = bands(roles, K).get(e.role)!;
    const bw = band.hi - band.lo + 1;
    // where in its band
    let lane: number;
    const prev = lastLane.get(e.part);
    if (e.drum) lane = e.drum === 'kick' ? band.lo : e.drum === 'hat' ? band.hi : e.drum === 'snare' ? band.lo + Math.floor(bw / 2) : band.lo + Math.min(bw - 1, 1);
    else if (e.midi !== null) {
      const [lo, hi] = rangeOf(e.part, e.t);
      const p = hi - lo > 0.5 ? Math.max(0, Math.min(1, (e.midi - lo) / (hi - lo))) : 0.5;
      lane = band.lo + Math.round(p * (bw - 1));
      if (prev !== undefined && prev >= band.lo && prev <= band.hi && e.kind !== 'first' && e.kind !== 'hit') {
        // strict contour: a step moves one lane, a leap in proportion, a repeat stays
        const span = Math.max(2, hi - lo);
        const d = e.interval === 0 ? 0 : Math.sign(e.interval) * Math.max(1, Math.round((Math.abs(e.interval) / span) * (bw - 1)) || 1);
        lane = prev + d;
        if (lane > band.hi) lane = band.lo; // a line running off its band restarts at the other end
        if (lane < band.lo) lane = band.hi;
      }
    } else lane = band.lo + Math.round((bw - 1) / 2);
    // notes of this event: a chord on a polyphonic part, one more at a tension peak
    const extra = Math.max(0, Math.min(bw - 1, e.poly - 1)) + (tensionAt(m, e.t) > 0.85 && e.role === 'main' ? 1 : 0);
    const want = [lane];
    for (let d = 1; want.length < 1 + extra && d < bw; d++) for (const c of [lane - d, lane + d]) if (c >= band.lo && c <= band.hi && want.length < 1 + extra) want.push(c);
    const cutGap = Math.max(40, lim.jackMs * 0.5);
    const placed: number[] = [];
    const free = (x: number) => !rowLanes.includes(x) && !placed.includes(x) && t - laneLast[x] >= lim.jackMs && (laneFree[x] <= t || (!!laneHold[x] && t - cutGap - laneHold[x]!.time >= 120));
    for (const c0 of want) {
      if (rowLanes.length + placed.length >= lim.maxChord) break;
      let c = c0;
      if (!free(c)) {
        const inBand = Array.from({ length: bw }, (_, k) => band.lo + k).filter(free).sort((a, b) => Math.abs(a - c0) - Math.abs(b - c0));
        const any = Array.from({ length: K }, (_, k) => k).filter(free).sort((a, b) => Math.abs(a - c0) - Math.abs(b - c0));
        const pick = inBand[0] ?? any[0];
        if (pick === undefined) continue;
        c = pick;
        moved++;
      }
      const h = laneHold[c];
      if (h && h.endTime !== undefined && h.endTime > t - cutGap) h.endTime = Math.round(t - cutGap);
      placed.push(c);
    }
    if (!placed.length) { dropped++; continue; }
    // contour bookkeeping (main lines)
    if (e.midi !== null && prev !== undefined && e.kind !== 'first' && e.kind !== 'hit' && e.interval !== 0) {
      steps++;
      const dl = placed[0] - prev;
      if (Math.sign(dl) === Math.sign(e.interval) || (e.interval > 0 && placed[0] === band.lo && prev === band.hi) || (e.interval < 0 && placed[0] === band.hi && prev === band.lo)) kept++;
      if (Math.abs(e.interval) >= 5) { leaps++; if (Math.abs(dl) >= 2 || bw < 3) jumped++; }
    }
    lastLane.set(e.part, placed[0]);
    const holdMin = 1250 - 1050 * holdsAmt;
    for (const c of placed) {
      const note: Note = { time: t, column: c } as Note;
      if (c === placed[0] && e.end !== undefined && e.end - e.t >= holdMin && (SUSTAINING.includes(e.inst) || e.inst === 'bass' || e.inst === 'piano')) { note.endTime = Math.round(e.end + lead); holds++; }
      notes.push(note);
      laneLast[c] = t;
      laneFree[c] = note.endTime !== undefined ? note.endTime + lim.jackMs * 0.5 : t;
      laneHold[c] = note.endTime !== undefined ? note : null;
      rowLanes.push(c);
      rowCount++;
    }
    byRole[e.role] = (byRole[e.role] ?? 0) + 1;
    byInst[e.inst] = (byInst[e.inst] ?? 0) + 1;
  }
  if (rowCount > 1) chords++;
  // holds end before the next note in their lane
  for (let c = 0; c < K; c++) {
    const lane = notes.filter((n) => n.column === c).sort((a, b) => a.time - b.time);
    for (let j = 0; j < lane.length - 1; j++) {
      const n = lane[j];
      if (n.endTime !== undefined && n.endTime > lane[j + 1].time - 40) { const end = lane[j + 1].time - Math.max(40, lim.jackMs * 0.5); if (end - n.time >= 80) n.endTime = end; else { delete n.endTime; holds--; } }
    }
  }
  const map = createBeatmap({ keys: K, ...o.metadata, bpm: 120, offset: 0 });
  if (o.timing?.length) map.timingPoints = o.timing.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength, meter: l.meter ?? 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }));
  map.notes = sortNotes(notes);
  return { map, report: { events: ev.length, chosen: chosen.length, notes: notes.length, chords, holds, moved, dropped, byRole, byInstrument: byInst, melodySteps: steps, melodyDirectionKept: kept, leaps, leapsJumped: jumped } };
}

/** the chart for a star target: the weight threshold bisected until the stars land on it */
export function generateFromMusic(m: MusicMap, o: MusicChartOptions): MusicChartResult {
  const ev = musicEvents(m, o);
  let lo = 0, hi = 1.5, best: ReturnType<typeof build> | null = null, bestStars = 0, bestErr = Infinity;
  for (let it = 0; it < 14; it++) {
    const th = (lo + hi) / 2;
    const b = build(ev, th, o, m);
    const st = b.map.notes.length ? starRating(b.map).stars : 0;
    const err = Math.abs(st - o.stars);
    if (err < bestErr) { best = b; bestStars = st; bestErr = err; }
    if (err < 0.03) break;
    if (st > o.stars) lo = th; else hi = th;
  }
  return { map: best!.map, stars: +bestStars.toFixed(2), report: best!.report };
}
