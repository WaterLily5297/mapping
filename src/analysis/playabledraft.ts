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
import { alignLnReleases } from '../automap/phrasemotif';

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
  let rowT = -Infinity;
  let rowLanes: number[] = [];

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
  const sameHandCountAtRow = (h: number) => rowLanes.reduce((s, col) => s + (ergoHand(col) === h ? 1 : 0), 0);
  const hasActiveHoldOnHand = (h: number, t: number, skipCol: number) =>
    last.some((p, col) => col !== skipCol && p !== null && p.endTime !== undefined && p.endTime > t + 4 && ergoHand(col) === h);
  /** lanes by distance from c; blocked sounds with clear pan honour pan side first, otherwise prefer
   *  the less-loaded hand without an active same-hand LN hold or 3-note same-hand overload */
  const neighbours = (c: number, t: number, pan?: number): number[] => {
    const res: number[] = [];
    for (let d = 1; d <= o.maxLaneShift; d++) {
      const pair: number[] = [];
      if (pan !== undefined && Math.abs(pan) > 1e-6) {
        const lean = Math.sign(pan);
        for (const s of [lean, -lean]) { const l = c + s * d; if (l >= 0 && l < K) pair.push(l); }
      } else {
        const lean = c < centre ? 1 : c > centre ? -1 : -1;
        for (const s of [lean, -lean]) { const l = c + s * d; if (l >= 0 && l < K) pair.push(l); }
        pair.sort((a, b) => {
          const ha = ergoHand(a), hb = ergoHand(b);
          const ovA = sameHandCountAtRow(ha) >= 2 ? 1 : 0, ovB = sameHandCountAtRow(hb) >= 2 ? 1 : 0;
          if (ovA !== ovB) return ovA - ovB;
          const holdA = hasActiveHoldOnHand(ha, t, a) ? 1 : 0, holdB = hasActiveHoldOnHand(hb, t, b) ? 1 : 0;
          if (holdA !== holdB) return holdA - holdB;
          if (Math.abs(handUse[ha] - handUse[hb]) > 0.25) return handUse[ha] - handUse[hb];
          return 0;
        });
      }
      res.push(...pair);
    }
    return res;
  };

  for (const w of work) {
    const n = w.note, c = n.column;
    if (n.time - rowT > 2) {
      for (let h = 0; h < nHands; h++) handUse[h] *= 0.94;
      rowT = n.time;
      rowLanes = [];
    }
    // a note never shares an instant with another note in its lane; a hold's own end must fit before the next
    let lane = -1;
    let moveReason = '';
    const own = fits(c, n.time, true);
    const ownHand = ergoHand(c);
    const ownOverload = K >= 4 && !w.blocked && sameHandCountAtRow(ownHand) >= 2;
    const evenCentreSkew =
      K >= 4 && K % 2 === 0 && !w.blocked && o.maxLaneShift >= 1 &&
      c === Math.floor(K / 2) - 1 &&
      handUse[ownHand] > handUse[ergoHand(c + 1)] + 2.0 &&
      sameHandCountAtRow(ergoHand(c + 1)) < 2 &&
      !hasActiveHoldOnHand(ergoHand(c + 1), n.time, c + 1) &&
      fits(c + 1, n.time, false) === 'free';

    if (evenCentreSkew) {
      lane = c + 1;
      moveReason = `even-K centre hand balance → lane ${lane + 1}`;
    } else if (ownOverload && o.maxLaneShift >= 1) {
      for (const l of neighbours(c, n.time, w.blocked?.pan)) {
        if (ergoHand(l) !== ownHand && sameHandCountAtRow(ergoHand(l)) < 2 && fits(l, n.time, false) === 'free') {
          lane = l;
          moveReason = `3+ simultaneous notes on one hand → lane ${lane + 1}`;
          break;
        }
      }
      if (lane < 0) {
        if (own === 'free') lane = c;
        else if (own !== 'no') { applyFix(c, n.time, own); lane = c; }
      }
    } else if (own === 'free') lane = c;
    else if (own !== 'no' && !w.blocked) { applyFix(c, n.time, own); lane = c; }
    else {
      for (const l of neighbours(c, n.time, w.blocked?.pan)) {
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
      const p = last[c];
      const detail = moveReason || `${n.time - (p?.time ?? n.time)} ms after the note at ${p?.time ?? n.time} ms in lane ${c + 1} → lane ${lane + 1}`;
      changes.push({ kind: 'jack-moved', timeMs: n.time, fromLane: c, toLane: lane, detail });
    }
    n.column = lane;
    out.push(n);
    last[lane] = n;
    rowLanes.push(lane);
    handUse[ergoHand(lane)] += 1;
  }

  out.sort((a, b) => a.time - b.time || a.column - b.column);
  if (K >= 2) {
    alignLnReleases(out, K, { minHoldMs: o.minHoldMs, minReleaseGapMs: o.minReleaseGapMs, maxSnapMs: 42 });
  }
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
