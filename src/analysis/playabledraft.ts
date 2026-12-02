/**
 * Strict-to-Playable draft fork.
 *
 * Takes the notes of a Strict Vibe v2 preview and makes a SEPARATE, explicitly non-strict copy
 * that is easier to play: same-lane jacks closer than `minJackMs` move to a free neighbouring
 * lane (or are left out), holds that end too close to the next note in their lane are shortened
 * (or become taps), and optionally sounds that Strict could not write because their lane was
 * taken are placed in the nearest free lane. Every change is logged with its reason.
 *
 * It never mutates its input: the Strict notes and trace stay exactly as generated, so Strict v2
 * remains the reference and the draft is only ever an opt-in fork. Nothing here is imported by
 * src/vibe/*, and the Strict generator's output, metrics and gates are unaffected.
 */
import type { Note } from '../core/beatmap';

export interface DraftOptions {
  /** smallest same-lane distance between two note starts (ms); closer notes move or drop */
  minJackMs: number;
  /** smallest gap between a hold's release and the next note in its lane (ms) */
  minReleaseGapMs: number;
  /** holds shorter than this after a shortening become taps (ms) */
  minHoldMs: number;
  /** how many lanes a note may move sideways to find a free lane */
  maxLaneShift: number;
  /** add Strict's blocked (collided) sounds in the nearest free lane */
  rehomeBlocked: boolean;
}

export const DEFAULT_DRAFT_OPTIONS: DraftOptions = {
  minJackMs: 70,
  minReleaseGapMs: 40,
  minHoldMs: 60,
  maxLaneShift: 1,
  rehomeBlocked: false,
};

/** A sound Strict left out because its lane was taken (from the trace's events). */
export interface BlockedSound {
  id: string;
  timeMs: number;
  /** measured end; a hold when endMs - timeMs >= holdFromMs */
  endMs: number;
  lane: number;
  /** -1 (left) … 1 (right), used to pick the side when two lanes are equally near */
  pan: number;
}

export type DraftChangeKind = 'jack-moved' | 'jack-dropped' | 'release-shortened' | 'hold-to-tap' | 'blocked-rehomed' | 'blocked-skipped';

export interface DraftChange {
  kind: DraftChangeKind;
  timeMs: number;
  fromLane: number;
  toLane?: number;
  /** event id for re-homed sounds */
  eventId?: string;
  detail: string;
}

export interface DraftResult {
  notes: Note[];
  changes: DraftChange[];
  stats: Record<DraftChangeKind, number> & { strictNotes: number; draftNotes: number };
}

interface Work { note: Note; strictIndex: number; blocked?: BlockedSound }

/**
 * Fork a playable draft from Strict notes. Deterministic: the same input and options always give
 * the same draft. `holdFromMs` is the Strict hold threshold, used for re-homed blocked sounds.
 */
export function forkPlayableDraft(
  strictNotes: readonly Readonly<Note>[],
  keys: number,
  options: Partial<DraftOptions> = {},
  blocked: readonly BlockedSound[] = [],
  holdFromMs = 100,
): DraftResult {
  const o: DraftOptions = { ...DEFAULT_DRAFT_OPTIONS, ...options };
  const K = Math.max(1, Math.round(keys));
  const changes: DraftChange[] = [];
  const work: Work[] = strictNotes.map((n, i) => ({ note: { ...n }, strictIndex: i }));
  if (o.rehomeBlocked) {
    for (const b of blocked) {
      const isHold = b.endMs - b.timeMs >= holdFromMs;
      work.push({
        note: { time: Math.round(b.timeMs), column: b.lane, hitSound: 0, hitSample: '0:0:0:0:', extraTypeBits: 0, ...(isHold ? { endTime: Math.round(b.endMs) } : {}) },
        strictIndex: Number.MAX_SAFE_INTEGER,
        blocked: b,
      });
    }
  }
  // time order; Strict notes before re-homed sounds at the same instant, then by lane
  work.sort((a, b) => a.note.time - b.note.time || (a.blocked ? 1 : 0) - (b.blocked ? 1 : 0) || a.note.column - b.note.column || a.strictIndex - b.strictIndex);

  const out: Note[] = [];
  const last: (Note | null)[] = Array.from({ length: K }, () => null);
  const centre = (K - 1) / 2;

  /** can `n` start in lane c at all; and if a hold there is in the way, can it be fixed by shortening */
  const fits = (c: number, t: number, allowFix: boolean): 'free' | 'fix-shorten' | 'fix-tap' | 'no' => {
    const p = last[c];
    if (!p) return 'free';
    const start = p.time, end = p.endTime ?? p.time;
    if (t - start < Math.max(1, o.minJackMs)) return 'no';
    if (p.endTime === undefined) return 'free';
    if (end <= t - o.minReleaseGapMs) return 'free';
    if (!allowFix) return 'no';
    return t - o.minReleaseGapMs - start >= o.minHoldMs ? 'fix-shorten' : 'fix-tap';
  };
  const applyFix = (c: number, t: number, how: 'fix-shorten' | 'fix-tap') => {
    const p = last[c]!;
    const was = p.endTime!;
    if (how === 'fix-shorten') {
      p.endTime = t - o.minReleaseGapMs;
      changes.push({ kind: 'release-shortened', timeMs: p.time, fromLane: c, detail: `hold end ${was} → ${p.endTime} ms (${o.minReleaseGapMs} ms before the next note at ${t} ms)` });
    } else {
      delete p.endTime;
      changes.push({ kind: 'hold-to-tap', timeMs: p.time, fromLane: c, detail: `hold to ${was} ms became a tap (the next note at ${t} ms leaves no room for a ${o.minHoldMs} ms hold)` });
    }
  };
  /** lanes by distance from c; ties go to the side the sound leans (pan), else towards the centre */
  const neighbours = (c: number, pan?: number): number[] => {
    const res: number[] = [];
    for (let d = 1; d <= o.maxLaneShift; d++) {
      const lean = pan !== undefined && Math.abs(pan) > 1e-6 ? Math.sign(pan) : c < centre ? 1 : c > centre ? -1 : -1;
      for (const s of [lean, -lean]) { const l = c + s * d; if (l >= 0 && l < K) res.push(l); }
    }
    return res;
  };

  for (const w of work) {
    const n = w.note, c = n.column;
    // a note never shares an instant with another note in its lane; a hold's own end must fit before the next
    let lane = -1;
    const own = fits(c, n.time, true);
    if (own === 'free') lane = c;
    else if (own !== 'no' && !w.blocked) { applyFix(c, n.time, own); lane = c; }
    else {
      for (const l of neighbours(c, w.blocked?.pan)) {
        // moving a note must not shorten another one: only fully free lanes
        if (fits(l, n.time, false) === 'free') { lane = l; break; }
      }
    }
    if (w.blocked) {
      if (lane < 0) { changes.push({ kind: 'blocked-skipped', timeMs: n.time, fromLane: c, eventId: w.blocked.id, detail: `no free lane within ${o.maxLaneShift} of lane ${c + 1}` }); continue; }
      changes.push({ kind: 'blocked-rehomed', timeMs: n.time, fromLane: c, toLane: lane, eventId: w.blocked.id, detail: `sound Strict could not write (lane ${c + 1} taken) placed in lane ${lane + 1}` });
    } else if (lane < 0) {
      const p = last[c]!;
      changes.push({ kind: 'jack-dropped', timeMs: n.time, fromLane: c, detail: `${n.time - p.time} ms after the note at ${p.time} ms in lane ${c + 1}; no free lane within ${o.maxLaneShift}` });
      continue;
    } else if (lane !== c) {
      const p = last[c]!;
      changes.push({ kind: 'jack-moved', timeMs: n.time, fromLane: c, toLane: lane, detail: `${n.time - p.time} ms after the note at ${p.time} ms in lane ${c + 1} → lane ${lane + 1}` });
    }
    n.column = lane;
    out.push(n);
    last[lane] = n;
  }

  out.sort((a, b) => a.time - b.time || a.column - b.column);
  const stats = { 'jack-moved': 0, 'jack-dropped': 0, 'release-shortened': 0, 'hold-to-tap': 0, 'blocked-rehomed': 0, 'blocked-skipped': 0, strictNotes: strictNotes.length, draftNotes: out.length };
  for (const ch of changes) stats[ch.kind]++;
  changes.sort((a, b) => a.timeMs - b.timeMs || a.fromLane - b.fromLane);
  return { notes: out, changes, stats };
}

/** Same-lane problems left in a chart: notes starting before the previous one in the lane ended (+gap), or jacks under minJackMs. */
export function playabilityIssues(notes: readonly Note[], keys: number, minJackMs: number, minReleaseGapMs: number): { overlaps: number; jacks: number; tightReleases: number } {
  const lanes: Note[][] = Array.from({ length: Math.max(1, keys) }, () => []);
  for (const n of notes) lanes[n.column]?.push(n);
  let overlaps = 0, jacks = 0, tightReleases = 0;
  for (const l of lanes) {
    l.sort((a, b) => a.time - b.time);
    for (let i = 1; i < l.length; i++) {
      const p = l[i - 1], n = l[i];
      if (n.time <= (p.endTime ?? p.time)) overlaps++;
      else if (p.endTime !== undefined && n.time - p.endTime < minReleaseGapMs) tightReleases++;
      if (n.time - p.time < minJackMs) jacks++;
    }
  }
  return { overlaps, jacks, tightReleases };
}
