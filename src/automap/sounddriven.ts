/**
 * Sound-driven generation: the chart is built from the song's own sounds, one by one, not from a
 * grid or a pattern library.
 *
 * 1. Every attack (attacks.ts) is a candidate note, at its own time to the millisecond. Only one
 *    constant shift is applied: SYNC_LEAD_MS, measured on ranked charts (notes that feel in sync in
 *    osu! sit that far before the sound's acoustic start). No rounding to a beat or a snap.
 * 2. Which sounds become notes is decided by how much each one matters in its surroundings: how much
 *    it stands out (salience), how hard it hits, whether it enters after a silence, whether its
 *    timbre changes. The density then follows the music: busy passages give more notes, empty ones
 *    none. The amount is searched for the target star rating.
 * 3. Each sound has a position: its pitch when it has one, else its brightness, and its stereo
 *    position in a wide mix, each relative to the passage around it. Lanes follow that position
 *    (low left, high right). Sound Direction is strict: when the sound rises, the next note of
 *    that kind of sound moves right; when it falls, left; the same sound again stays in its lane.
 *    Layered sounds (several bands attacking together) become chords spread low-to-high.
 * 4. A sound that lasts becomes a hold that ends when the sound ends.
 * 5. Only then playability: a note that would land in a lane still busy (a hold, or too soon after
 *    the last note there) moves to the nearest free lane that keeps its direction; if none, the
 *    weakest of the two is left out. Every correction is counted in the result.
 *
 * Nothing here depends on the key count beyond the lanes themselves (1K to 18K).
 */
import { type Beatmap, type Note, createBeatmap, sortNotes } from '../core/beatmap';
import { LoopGuard } from '../core/guard';
import type { Attack } from './attacks';
import { starRating } from '../analysis/difficulty';
import { alignLnReleases, applyChartMotifSymmetry } from './phrasemotif';
import type { AudioProfile } from './audiofeatures';
import { inverseSalienceTimeline } from './inverseaudio';
import { enforceSectionCeilings } from './songceiling';

/** notes that feel in sync in osu! sit this far before the sound's acoustic start (measured: scripts/bench/attack-bench.ts) */
export let SYNC_LEAD_MS = -18;
export function _setSyncLead(ms: number) { SYNC_LEAD_MS = ms; }

export interface SoundDrivenOptions {
  keys: number;
  /** target star rating (Star Rating Rebirth); the amount of notes is searched for it */
  stars: number;
  /** 0..1: how readily a lasting sound becomes a hold (default 0.5) */
  holds?: number;
  /** red lines for the chart (display and scroll only: notes are not snapped to them) */
  timing?: { time: number; beatLength: number; meter?: number }[];
  /** snap notes to the red lines' 1/divisor grid when they are within this many ms of a tick (default: never) */
  snapWithinMs?: number;
  snapDivisor?: number;
  metadata?: { title?: string; artist?: string; creator?: string; version?: string; audioFilename?: string };
  /** sync shift (ms), default SYNC_LEAD_MS */
  leadMs?: number;
  durationMs?: number;
  /**
   * how much each side of a sound counts when choosing notes (default 1 each): attack (how hard and
   * how much it stands out), timbre (a change of kind of sound), voice (pitched sounds, and sounds
   * inside `voiceRegions`)
   */
  weights?: { attack?: number; timbre?: number; voice?: number };
  /** where the human voice sings (e.g. regions of a separated voice), for the voice weight */
  voiceRegions?: { t0: number; t1: number }[];
  /**
   * the mapper's Sound Priority marks: inside, the sounds of the focus count more and accents may
   * get chords; outside every mark (when there are marks), sounds count a little less, leaving room
   */
  priority?: PriorityMark[];
  /** only sounds in this range (ms) become notes: local regeneration */
  range?: { lo: number; hi: number };
  /** Optional 6-direction AudioProfile for per-section difficulty ceilings & anti-overstuffing */
  audioProfile?: AudioProfile;
  /** Clamp target difficulty and quiet sections to the song's natural ceiling (default true when audioProfile is provided) */
  respectCeiling?: boolean;
}

export type PriorityFocus = 'any' | 'drums' | 'voice' | 'melody';
export interface PriorityMark { t0: number; t1: number; focus?: PriorityFocus; strength?: number }

export interface SoundDrivenResult {
  map: Beatmap;
  stars: number;
  /** how the notes came to be: sounds considered, chosen, and what playability changed */
  report: { sounds: number; chosen: number; chords: number; holds: number; moved: number; /** sounds left out (no lane at all) */ dropped: number; /** chord notes left out (the sound kept fewer notes) */ trimmed: number; directionKept: number; directionSteps: number; snapped: number; wraps: number; holdsCut: number };
}

// ------------------------------------------------------------------ what each sound is worth

/** does a sound belong to a focus: drums (noise or low hits), voice (pitched, in a voice region if given), melody (pitched) */
export function inFocus(a: Attack, f: PriorityFocus, voice?: { t0: number; t1: number }[]): boolean {
  if (f === 'any') return true;
  if (f === 'drums') return a.flatness > 0.3 || (a.band === 0 && a.pitch === 0);
  if (f === 'voice') return a.pitch > 0 && (!voice?.length || voice.some((r) => a.time >= r.t0 && a.time <= r.t1));
  return a.pitch > 0 && a.flatness < 0.3;
}

/** weight of each sound for becoming a note (0..1): stands out, hits hard, enters after silence, changes timbre */
export function soundWeights(atk: Attack[], o: Pick<SoundDrivenOptions, 'weights' | 'voiceRegions' | 'priority' | 'audioProfile'> = {}): number[] {
  const n = atk.length;
  const rises = atk.map((a) => a.rise).sort((x, y) => x - y);
  const rank = (v: number) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (rises[m] < v) lo = m + 1; else hi = m; } return n > 1 ? lo / (n - 1) : 1; };
  const wA = o.weights?.attack ?? 1, wT = o.weights?.timbre ?? 1, wV = o.weights?.voice ?? 1;
  const voice = o.voiceRegions ?? [];
  const marks = o.priority ?? [];
  const profile = o.audioProfile;
  const salience = profile && profile.durationMs > 0 ? inverseSalienceTimeline(profile) : [];
  const binMs = profile && salience.length ? profile.durationMs / salience.length : Infinity;
  return atk.map((a, i) => {
    const prev = atk[i - 1];
    const gap = prev ? a.time - prev.time : Infinity;
    const entry = gap > 600 ? 0.25 : gap > 300 ? 0.1 : 0;
    // a change of kind of sound: band, tonal/noise, or brightness jump
    const change = prev ? (prev.band !== a.band ? 0.06 : 0) + Math.min(0.08, Math.abs(Math.log2((a.centroid + 50) / (prev.centroid + 50))) * 0.06) + (Math.abs(a.flatness - prev.flatness) > 0.25 ? 0.05 : 0) : 0.1;
    // the voice weight: pitched sounds, more inside the voice's regions
    const sung = a.pitch > 0 ? (voice.length ? (voice.some((r) => a.time >= r.t0 && a.time <= r.t1) ? 0.12 : 0) : 0.04) : 0;
    let w = wA * (0.55 * a.salience + 0.3 * rank(a.rise)) + entry + wT * change + (wV - 1) * 0.15 * (a.pitch > 0 ? 1 : 0) + wV * sung;
    // Let the broader phrase break close calls between detected attacks while keeping their acoustic timing.
    if (salience.length) w += 0.08 * wA * ((salience[Math.floor(a.time / binMs)] ?? 0.5) - 0.5);
    // Sound Priority: the focus inside a mark counts more; with marks, the rest a little less
    if (marks.length) {
      const m = marks.find((x) => a.time >= x.t0 && a.time <= x.t1);
      if (m) w += (inFocus(a, m.focus ?? 'any', voice) ? 0.25 : 0.05) * (m.strength ?? 1);
      else w -= 0.08;
    }
    return Math.max(0, Math.min(1, w));
  });
}

// ------------------------------------------------------------------ where each sound sits

/** semitones of a frequency (A0 = 0) */
const semis = (f: number) => 12 * Math.log2(f / 27.5);

/**
 * Each sound's position 0 (low) .. 1 (high), relative to the passage around it (±6 s): its pitch
 * when it is clearly pitched, else its brightness; in a wide stereo mix, partly its pan.
 */
export function soundPositions(atk: Attack[]): number[] {
  const val = atk.map((a) => (a.pitch > 0 ? semis(a.pitch) : semis(Math.max(60, a.centroid)) - 12));
  const pans = atk.map((a) => a.pan);
  const wide = pans.length ? Math.sqrt(pans.reduce((s, p) => s + p * p, 0) / pans.length) > 0.15 : false;
  const out: number[] = [];
  let lo = 0;
  for (let i = 0; i < atk.length; i++) {
    while (atk[lo].time < atk[i].time - 6000) lo++;
    const near: number[] = [];
    for (let j = lo; j < atk.length && atk[j].time <= atk[i].time + 6000; j++) near.push(val[j]);
    near.sort((x, y) => x - y);
    const a = near[Math.floor(near.length * 0.1)], b = near[Math.floor(near.length * 0.9)];
    let p = b - a > 1 ? (val[i] - a) / (b - a) : 0.5;
    p = Math.max(0, Math.min(1, p));
    if (wide) p = 0.65 * p + 0.35 * (0.5 + pans[i] / 2);
    out.push(p);
  }
  return out;
}

/** which kind of sound: the stream its direction is followed in */
export const streamOf = (a: Attack) => (a.pitch > 0 && a.flatness < 0.3 ? 'tonal' : a.band === 0 ? 'low' : a.flatness > 0.35 ? 'noise' : 'other');

// ------------------------------------------------------------------ playability limits by difficulty

/**
 * Playability limits by target stars, measured on ranked and loved charts of 1K to 18K
 * (scripts/bench/limits-bench.ts): per chart, the 5th percentile of the time between two notes in
 * one lane and between two rows, and the 98th percentile chord size, by key count and star band
 * (medians). The 4K table is the base (456 charts); other key counts follow it:
 * - the lane repeat grows with the lanes, about (keys / 4)^0.25 (4-5 stars: 4K 150 ms, 5K 172,
 *   6K 184, 8K 182, 10K 206; 2-3 stars: 4K 273, 5K 326, 6K 343, 10K 324);
 * - the gap between rows hardly depends on the key count;
 * - chords grow with the keys as the stars rise (4K 3, 8K 5 at 6-7 stars, 10K 5-6 at 7-8) but stay
 *   at 2 at low stars on every key count.
 */
export const RANKED_LIMITS = {
  stars: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5],
  laneRepeatMs: [341, 273, 178, 150, 125, 115, 101, 85],
  rowGapMs: [159, 125, 81, 68, 50, 47, 41, 37],
  chord4K: [2, 2, 3, 3, 3, 3, 3, 4],
};
const interp = (xs: number[], ys: number[], x: number) => {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1]);
  return ys[ys.length - 1];
};
/** the hard limits are this share of the ranked 5th percentiles: those are typical tightest spacings, not floors */
export const LIMIT_SHARE = 0.75;
/** how far from your Target ★ a ceiling trim may leave the chart */
export const STAR_TOLERANCE = 0.1;
/** shortest repeat of a lane (ms), shortest gap between rows (ms) and largest chord, for the target and key count */
export function limits(stars: number, keys: number) {
  // Low key counts (1K..3K) repeat the same column much more often, so their same-lane jack floor
  // must stay gentler than 4K rather than shrinking below it; 4K..18K keep the exact power scaling.
  const scale = keys >= 4 ? Math.pow(keys / 4, 0.25) : keys === 1 ? 1.35 : keys === 2 ? 1.15 : 1.0;
  const chordGrowth = Math.pow(keys / 4, 0.7 * Math.max(0, Math.min(1, (stars - 1) / 5)));
  const chord = Math.round(interp(RANKED_LIMITS.stars, RANKED_LIMITS.chord4K, stars) * chordGrowth);
  return {
    jackMs: Math.round(LIMIT_SHARE * scale * interp(RANKED_LIMITS.stars, RANKED_LIMITS.laneRepeatMs, stars)),
    rowMs: Math.round(LIMIT_SHARE * interp(RANKED_LIMITS.stars, RANKED_LIMITS.rowGapMs, stars)),
    maxChord: Math.max(1, Math.min(keys - (keys > 2 ? 1 : 0), chord)),
  };
}

// ------------------------------------------------------------------ build

interface Built { map: Beatmap; report: SoundDrivenResult['report'] }

export function _build(atk: Attack[], weights: number[], pos: number[], threshold: number, o: SoundDrivenOptions, lim: ReturnType<typeof limits>, accent = 0): Built {
  const K = o.keys, lead = o.leadMs ?? SYNC_LEAD_MS, holdsAmt = o.holds ?? 0.5;
  // 1. choose: the sounds above the threshold, strongest first, rows at least rowMs apart (sounds within 8 ms are one row)
  const order = atk.map((_, i) => i).filter((i) => weights[i] >= threshold).sort((x, y) => weights[y] - weights[x]);
  const taken: number[] = [];
  const times: number[] = [];
  const clash = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; } return (lo < times.length && times[lo] - t < lim.rowMs && times[lo] - t > 8) || (lo > 0 && t - times[lo - 1] < lim.rowMs && t - times[lo - 1] > 8); };
  for (const i of order) {
    const t = atk[i].time;
    if (clash(t)) continue;
    let lo = 0, hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; }
    times.splice(lo, 0, t);
    taken.push(i);
  }
  taken.sort((x, y) => atk[x].time - atk[y].time);
  // 2. lanes, in time order
  const notes: Note[] = [];
  const laneFree = new Array(K).fill(-Infinity); // time the lane is free again (hold end or last note + jack)
  const laneLast = new Array(K).fill(-Infinity);
  /** the hold sounding in each lane (a new attack may end it early: the new sound matters more than the old one's tail) */
  const laneHold: (Note | null)[] = new Array(K).fill(null);
  const lastOf = new Map<string, { lane: number; pos: number; pitch: number; time: number }>();
  // Anatomical hand model (2 hands for 1K..10K; 4 hands = 2-player coop for 11K..18K)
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
  let moved = 0, dropped = 0, trimmed = 0, chords = 0, holds = 0, dirKept = 0, dirSteps = 0, snapped = 0, wraps = 0, cut = 0;
  const snapper = makeSnapper(o);
  for (const i of taken) {
    const a = atk[i];
    let t = Math.round(a.time + lead);
    const s = snapper(t);
    if (s !== t) { t = s; snapped++; }
    if (t < 0) continue;
    const stream = streamOf(a);
    const prev = lastOf.get(stream);
    const target = pos[i] * (K - 1);
    let lane = Math.round(target);
    // strict direction against the previous note of the same kind of sound
    let dir = 0;
    if (prev && t - prev.time < 2500) {
      const dp = a.pitch > 0 && prev.pitch > 0 ? semis(a.pitch) - semis(prev.pitch) : (pos[i] - prev.pos) * 12;
      dir = dp > 0.5 ? 1 : dp < -0.5 ? -1 : 0;
      if (dir === 0) lane = prev.lane;
      else if (dir > 0 && lane <= prev.lane) lane = prev.lane + 1;
      else if (dir < 0 && lane >= prev.lane) lane = prev.lane - 1;
      // a line that keeps rising past the right edge restarts from the left (and falling, from the right), like a roll
      if (lane > K - 1) { lane = 0; wraps++; }
      if (lane < 0) { lane = K - 1; wraps++; }
    }
    // chord size: layered sounds (several bands attacking together), louder accents a little more
    const layered = a.bands.filter((r) => r >= Math.max(6, a.rise * 0.6)).length;
    // accent (0..1, from the search): the strongest sounds get one more note, then the strong ones
    const extra = (weights[i] > 0.92 ? 1 : 0) + (accent > 0 && weights[i] > 1 - 0.45 * accent ? 1 : 0) + (accent > 0.66 && weights[i] > 0.8 ? 1 : 0);
    // In 2K, reserve full-board 2-note chords for strong accents so normal beats alternate cleanly
    const size = K === 2
      ? (weights[i] > 0.92 || (accent > 0.45 && weights[i] > 0.8) ? Math.min(2, lim.maxChord) : 1)
      : Math.max(1, Math.min(lim.maxChord, layered + extra - (weights[i] < 0.5 ? 1 : 0)));
    // Build chord targets: anchor on `lane` for Sound Direction, then balance remaining voices across hands
    const handCap = K <= 3 ? K : Math.max(2, Math.ceil(size / nHands));
    const want: number[] = [lane];
    const handCountIn = (arr: number[], h: number) => arr.reduce((s0, c) => s0 + (ergoHand(c) === h ? 1 : 0), 0);
    const lowFirst = a.band >= 2;
    const mirror = K - 1 - lane;
    while (want.length < size) {
      let bestC = -1;
      let bestCost = Infinity;
      for (let c = 0; c < K; c++) {
        if (want.includes(c)) continue;
        const h = ergoHand(c);
        const hc = handCountIn(want, h);
        const capPen = hc >= handCap ? 50 : 0;
        // Prefer opposite/lighter hand for 2nd+ chord voice so chords split cleanly across hands
        const sameHandPen = hc * 6 + handUse[h] * 1.5;
        const prefAnchor = hc === 0 ? mirror : lane;
        const dist = Math.abs(c - prefAnchor) / Math.max(1, K - 1);
        const sideBias = (lowFirst ? c < lane : c > lane) ? -0.15 : 0;
        const cost = capPen + sameHandPen + dist * 2 + sideBias;
        if (cost < bestCost) { bestCost = cost; bestC = c; }
      }
      if (bestC < 0) break;
      want.push(bestC);
    }
    // playability: a lane is free if no hold covers t and its last note is jackMs ago (a repeat of the same sound may be a little closer)
    const placed: number[] = [];
    const ergoCost = (x: number, ref: number) => {
      const h = ergoHand(x);
      const hc = handCountIn(placed, h);
      let cost = Math.abs(x - ref);
      if (K >= 4 && hc >= handCap) cost += 40;
      else if (K >= 4 && hc >= 2 && size <= nHands * 2) cost += 12;
      // Hand balance & LN hold-tap comfort
      const totH = handUse.reduce((s0, v) => s0 + v, 0) + 1;
      cost += (handUse[h] / totH - 1 / nHands) * 4;
      const heldSameHand = laneHold.some((lh, col) => lh && lh.endTime !== undefined && lh.endTime > t + 4 && col !== x && ergoHand(col) === h);
      if (heldSameHand) cost += 3;
      // Finger locality on multi-K
      if (K >= 5 && handLastCol[h] >= 0) {
        const dtH = t - handLastT[h];
        const df = Math.abs(x - handLastCol[h]);
        if (df === 1 && dtH >= 45 && dtH <= 260) cost -= 0.8;
        else if (df >= 2 && dtH < 190 && K >= 6) cost += (df - 1) * ((190 - dtH) / 140) * 2.0;
      }
      return cost;
    };
    for (const c0 of want) {
      let c = c0;
      const cutGap = Math.max(40, lim.jackMs * 0.5);
      /** free, or held by a hold that can end cutGap before t and still be a hold */
      const free = (x: number) => !placed.includes(x) && t - laneLast[x] >= lim.jackMs && (laneFree[x] <= t || (!!laneHold[x] && t - cutGap - laneHold[x]!.time >= 120));
      if (!free(c) || (K >= 4 && placed.length > 0 && handCountIn(placed, ergoHand(c)) >= handCap)) {
        // the best free lane on the same side of the previous note (keeps the direction); else any free lane
        const all = Array.from({ length: K }, (_, x) => x).filter(free);
        const same = all.filter((x) => !prev || dir === 0 || placed.length > 0 || (dir > 0 ? x > prev.lane : x < prev.lane));
        const cands = (same.length ? same : all).sort((x, y) => ergoCost(x, c0) - ergoCost(y, c0));
        if (!cands.length) { if (placed.length) trimmed++; else if (c0 === want[want.length - 1]) dropped++; continue; }
        c = cands[0];
        if (c !== c0) moved++;
      }
      // a hold still sounding in that lane ends just before the new sound
      const h = laneHold[c];
      if (h && h.endTime !== undefined && h.endTime > t - cutGap) { h.endTime = Math.round(t - cutGap); cut++; }
      placed.push(c);
    }
    if (!placed.length) { if (want.length > 1) dropped++; continue; }
    if (placed.length > 1) chords++;
    if (prev && dir !== 0) { dirSteps++; if (Math.sign(placed[0] - prev.lane) === dir || (placed[0] === (dir > 0 ? 0 : K - 1) && prev.lane === (dir > 0 ? K - 1 : 0))) dirKept++; }
    else if (prev) { dirSteps++; if (placed[0] === prev.lane) dirKept++; }
    // a lasting sound becomes a hold on its main lane, ending when the sound ends (before the next sound there)
    const sustain = a.sustainMs;
    // the shortest sound that becomes a hold: 1.25 s at holds 0, 725 ms at 0.5, 200 ms at 1
    const holdMin = 1250 - 1050 * holdsAmt;
    for (let h = 0; h < nHands; h++) handUse[h] *= 0.94;
    for (const c of placed) {
      const note: Note = { time: t, column: c } as Note;
      if (c === placed[0] && sustain >= holdMin && a.flatness < 0.45) {
        note.endTime = Math.round(t + sustain);
        holds++;
      }
      notes.push(note);
      laneLast[c] = t;
      laneFree[c] = note.endTime !== undefined ? note.endTime + lim.jackMs * 0.5 : t;
      laneHold[c] = note.endTime !== undefined ? note : null;
      const eh = ergoHand(c);
      handUse[eh] += 1;
      handLastCol[eh] = c;
      handLastT[eh] = t;
    }
    lastOf.set(stream, { lane: placed[0], pos: pos[i], pitch: a.pitch, time: t });
  }
  // holds must end before the next note in their lane
  const byLane: Note[][] = Array.from({ length: K }, () => []);
  for (const n of notes) byLane[n.column].push(n);
  for (const lane of byLane) {
    lane.sort((x, y) => x.time - y.time);
    for (let j = 0; j < lane.length - 1; j++) {
      const n = lane[j];
      if (n.endTime !== undefined && n.endTime > lane[j + 1].time - 40) {
        const end = lane[j + 1].time - Math.max(40, lim.jackMs * 0.5);
        if (end - n.time >= 80) n.endTime = end; else { delete n.endTime; holds--; }
      }
    }
  }
  const map = createBeatmap({ keys: K, ...o.metadata, bpm: 120, offset: 0 });
  if (o.timing?.length) {
    map.timingPoints = o.timing.map((l) => ({ time: Math.round(l.time), beatLength: l.beatLength, meter: l.meter ?? 4, sampleSet: 0, sampleIndex: 0, volume: 70, uninherited: true, effects: 0 }));
  }
  map.notes = sortNotes(notes);
  return { map, report: { sounds: atk.length, chosen: taken.length, chords, holds, moved, dropped, trimmed, directionKept: dirKept, directionSteps: dirSteps, snapped, wraps, holdsCut: cut } };
}

/** snapping is off unless asked: then only notes already within snapWithinMs of a grid tick move onto it */
function makeSnapper(o: SoundDrivenOptions): (t: number) => number {
  if (!o.snapWithinMs || !o.timing?.length) return (t) => t;
  const reds = [...o.timing].sort((a, b) => a.time - b.time), div = o.snapDivisor ?? 4;
  return (t) => {
    let r = reds[0];
    for (const x of reds) { if (x.time <= t) r = x; else break; }
    const step = r.beatLength / div, k = Math.round((t - r.time) / step), g = r.time + k * step;
    return Math.abs(g - t) <= o.snapWithinMs! ? Math.round(g) : t;
  };
}

/**
 * The chart for a target star rating: the weight threshold is bisected until the star rating lands
 * on the target (or as close as the song's sounds allow).
 */
export function generateSoundDriven(atk: Attack[], o: SoundDrivenOptions): SoundDrivenResult {
  const bpmEst = o.timing?.length && o.timing[0].beatLength > 0 ? 60000 / o.timing[0].beatLength : 140;
  // your Target ★ is followed even above the song's natural ceiling; the ceiling only shapes the
  // chart below (quiet parts lighter) and only while the stars stay on your target
  const targetStars = o.stars;
  const lim = limits(targetStars, o.keys);
  const w = soundWeights(atk, o), pos = soundPositions(atk);
  // local regeneration: sounds outside the range never become notes (positions still use their neighbours)
  if (o.range) atk.forEach((a, i) => { if (a.time < o.range!.lo || a.time > o.range!.hi) w[i] = -1; });
  // for each accent level, bisect the threshold to the target; then keep the one that reaches the
  // target with the fewest notes moved off their sound's lane or left out (the most faithful chart)
  let best: { b: Built; stars: number; score: number } | null = null;
  const guard = new LoopGuard({ maxIterations: 36, maxMs: 30_000 });
  for (const accent of [0, 0.5, 1]) {
    let lo = 0, hi = 1, cand: { b: Built; stars: number; err: number } | null = null;
    for (let it = 0; it < 12 && guard.step(); it++) {
      const th = (lo + hi) / 2;
      const b = _build(atk, w, pos, th, o, lim, accent);
      const st = b.map.notes.length ? starRating(b.map).stars : 0;
      const err = Math.abs(st - targetStars);
      if (!cand || err < cand.err) cand = { b, stars: st, err };
      if (err < 0.03) break;
      if (st > targetStars) lo = th; else hi = th;
    }
    if (!cand) break;
    const r = cand.b.report;
    const unfaithful = (r.moved + 3 * r.dropped + 0.5 * r.trimmed) / Math.max(1, r.chosen);
    const score = cand.err * 4 + unfaithful;
    if (!best || score < best.score) best = { b: cand.b, stars: cand.stars, score };
    if (guard.state().stoppedBy) break;
  }
  if (best && o.audioProfile && o.respectCeiling !== false && !o.range && best.b.map.notes.length > 0) {
    const enforced = enforceSectionCeilings(best.b.map, o.audioProfile, {
      bpm: bpmEst,
      keys: o.keys,
      targetStars,
      respectCeiling: true,
    });
    if (enforced.trimmedNotes > 0) {
      const trimmedStars = enforced.map.notes.length ? starRating(enforced.map).stars : 0;
      // keep the trim only when it does not move the chart off your target
      if (Math.abs(trimmedStars - targetStars) <= Math.max(STAR_TOLERANCE, Math.abs(best.stars - targetStars))) {
        best.b.map = enforced.map;
        best.stars = trimmedStars;
      }
    }
  }
  if (best && best.b.map.notes.length > 0 && o.keys >= 2) {
    if (o.timing?.length && o.timing[0].beatLength > 0) {
      const tp = o.timing[0];
      applyChartMotifSymmetry(best.b.map.notes, {
        keys: o.keys,
        barMs: tp.beatLength * Math.max(1, Math.round(tp.meter ?? 4)),
        offset: tp.time,
        jackMs: lim.jackMs,
        preserveDirection: true,
      });
    }
    alignLnReleases(best.b.map.notes, o.keys, { minHoldMs: 90, minReleaseGapMs: Math.max(40, Math.round(lim.jackMs * 0.5)) });
    best.b.map.notes = sortNotes(best.b.map.notes);
  }
  return { map: best!.b.map, stars: +best!.stars.toFixed(2), report: best!.b.report };
}
