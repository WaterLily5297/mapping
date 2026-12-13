/**
 * Pattern engine: turns a planned rhythm (row times + chord sizes) into columns the way mappers
 * think about it, in patterns, not note by note.
 *
 *   - every beat gets a pattern family that fits its rhythm (fast singles: roll / trill / stream;
 *     fast chords: jumpstream, jumptrill, split trill, brackets, chord roll, chordjack; slower rows:
 *     anchored chords, free placement following the pitch). A family usually continues into the
 *     next beat, so sections read as one idea.
 *   - a rhythm that repeats within 8 beats usually gets the same (or mirrored) shape again
 *   - hands stay balanced; no fast jacks (<= 1/4 beat or 90 ms) unless the style is about jacks
 *   - the style sets the family weights, how big chords get, how much jacking is allowed and how
 *     much repetition there is
 */
import type { LnPreset } from '../tools/lnconvert';
import { handOf } from '../analysis/patterns';


/**
 * Scales each style's chance of replaying a shape for a repeated rhythm (benchmarks only). Tried 0.3:
 * charts then repeat shapes as often as ranked maps (held-out 7K 0.119 vs 0.127, from 0.25), but the
 * pattern mix moved away from the ranked maps on most 7K songs (6+ stars: 43 worse, 15 better), so 1 stays.
 */
let REPEAT_SCALE = 1;
export function _setRepeatScale(v: number) { REPEAT_SCALE = v; }
/** coherent figures: inside a trill-type figure every row plays its whole group, a chord roll keeps
 *  its size, brackets are interleaved pairs; otherwise rows only borrow the figure's columns at the
 *  size the rhythm stage planned, which reads as a loose chordstream (docs/research/rules-engine.md) */
let COHERENT_FIGURES = false;
/**
 * How streams and jumpstreams pick columns: least recently used first, pushed to the other hand by
 * `hand` ms of recency, pulled towards the previous row by `local` ms per lane, and switched to the
 * other hand after `run` one-hand rows (0 = no limit). 7K: 100 / 60 / 2. On 60 held-out 7K songs the
 * charts' shapes came closer to the ranked charts (0.308 -> 0.270, 30 songs closer, 10 further), hand
 * alternation 0.78 -> 0.59 (ranked 0.60), lane movement 0.35 -> 0.29 (0.27), star error 0.029 -> 0.025,
 * rhythm and pattern mix unchanged; dirt 73 -> 78 (ranked 106). 4K and 6K: no gain, so the old rule.
 */
const STREAM_PREFERENCE: Record<number, { hand: number; local: number; run: number }> = { 7: { hand: 100, local: 60, run: 2 } };
let STREAM_OVERRIDE: { hand: number; local: number; run: number } | null = null;
/** benchmarks only: one setting for every key count */
export function _setStreamPreference(handMs: number, localMs: number, run = 0) { STREAM_OVERRIDE = { hand: handMs, local: localMs, run }; }
export function _setCoherentFigures(on: boolean) { COHERENT_FIGURES = on; }

export type Style = 'balanced' | 'stream' | 'jumpstream' | 'chordjack' | 'tech' | 'ln';

export type Family =
  | 'roll' | 'trill' | 'minitrill' | 'stream'
  | 'jumpstream' | 'jumptrill' | 'splittrill' | 'bracket' | 'chordroll' | 'chordjack'
  | 'anchor' | 'free';

type Weights = Partial<Record<Family, number>>;

export interface StyleDef {
  label: string;
  description: string;
  /** multiplies the chord sizes the rhythm stage asks for */
  chordScale: number;
  /** most rows get at least this many notes (chordjack: 2) */
  minChord?: number;
  /** 0..1: chance that beat / half-beat rows inside fast runs become chords (jumpstream feel) */
  fastChords: number;
  /** shortest allowed same-column gap in beats (fast jacks are always <= 1/4 beat) */
  minJackBeats: number;
  /** weights per rhythm class */
  fastSingle: Weights;
  fastChord: Weights;
  medium: Weights;
  /** chance that a repeated rhythm gets the same shape */
  repeat: number;
  /** extra stream fill (0..1) on top of the intensity the difficulty search picks */
  fill: number;
  /** LN conversion applied after placement */
  ln?: LnPreset;
}

export const STYLES: Record<Style, StyleDef> = {
  balanced: {
    label: 'Balanced', description: 'A bit of everything, following the music',
    chordScale: 1, fastChords: 0.25, minJackBeats: 0.5,
    fastSingle: { roll: 2, trill: 1, minitrill: 1, stream: 3 },
    fastChord: { jumpstream: 4, jumptrill: 1, splittrill: 0.7, bracket: 1, chordroll: 1 },
    medium: { stream: 2, roll: 1, jumptrill: 1, anchor: 1, chordjack: 3, free: 2 },
    repeat: 0.35, fill: 0,
  },
  stream: {
    label: 'Stream', description: 'Rolls, trills and runs of single notes',
    chordScale: 0.5, fastChords: 0.05, minJackBeats: 0.5,
    fastSingle: { roll: 3, trill: 2, minitrill: 1, stream: 4 },
    fastChord: { jumpstream: 3, chordroll: 1 },
    medium: { stream: 3, roll: 2, trill: 1, free: 1 },
    repeat: 0.5, fill: 0.35,
  },
  jumpstream: {
    label: 'Jumpstream', description: 'Streams with chords on the beats',
    chordScale: 1.1, fastChords: 0.75, minJackBeats: 0.5,
    fastSingle: { stream: 3, roll: 1 },
    fastChord: { jumpstream: 6, jumptrill: 1, bracket: 1 },
    medium: { jumpstream: 2, stream: 2, free: 1 },
    repeat: 0.45, fill: 0.3,
  },
  chordjack: {
    label: 'Chordjack', description: 'Big chords that share columns: jacks are the point',
    chordScale: 1.6, minChord: 2, fastChords: 0.6, minJackBeats: 0.25,
    fastSingle: { stream: 2, minitrill: 1 },
    fastChord: { chordjack: 6, jumpstream: 1 },
    medium: { chordjack: 4, anchor: 2, free: 1 },
    repeat: 0.4, fill: 0.15,
  },
  tech: {
    label: 'Technical', description: 'Split trills, brackets, rolls and anchors',
    chordScale: 1, fastChords: 0.35, minJackBeats: 0.5,
    fastSingle: { roll: 2, minitrill: 3, trill: 1, stream: 1 },
    fastChord: { splittrill: 3, bracket: 2, chordroll: 2, jumptrill: 1, jumpstream: 1 },
    medium: { anchor: 3, splittrill: 1, roll: 1, free: 1 },
    repeat: 0.35, fill: 0.1,
  },
  ln: {
    label: 'Long notes', description: 'Holds on sustained sounds with clean releases',
    chordScale: 0.9, fastChords: 0.2, minJackBeats: 0.5,
    fastSingle: { roll: 2, stream: 3, trill: 1 },
    fastChord: { jumpstream: 3, chordroll: 1 },
    medium: { free: 3, stream: 1, anchor: 1 },
    repeat: 0.5, fill: 0, ln: 'hybrid',
  },
};

export interface PlannedRow {
  t: number;
  size: number;
  /** 0..1 pitch centroid (low = left) */
  centroid: number;
  /** position in the beat, 0 = on the beat */
  beatFrac: number;
  beatIndex: number;
  /** style of this row's section (auto style); falls back to PlaceOptions.style */
  style?: StyleDef;
  /** family weights of this row's section (section-by-section shapes); falls back to PlaceOptions.shapeMix */
  mix?: Partial<Record<Family, number>>;
}

export interface PlaceOptions {
  keys: number;
  beatLen: number;
  style: StyleDef;
  /** 0..1 how strongly pitch decides the column in free placement */
  pitchFollow: number;
  rand: () => number;
  /** override the shortest same-column gap in ms (at `beatLen`; scaled with `beatAt` elsewhere) */
  minJackGap?: number;
  /** beat length at time t, for songs with tempo changes (default: `beatLen` everywhere) */
  beatAt?: (t: number) => number;
  /**
   * 0..1 sound direction: rows whose lane target (centroid) is clearly left or right go to that
   * hand, even if that leaves the hands unbalanced for a while (stereo direction uses 1)
   */
  lean?: number;
  /** which hand plays the middle column of an odd key count (-1: neither, the default; 0 left; 1 right) */
  middleHand?: -1 | 0 | 1;
  /** coherent figures (see _setCoherentFigures); default: the module switch */
  coherent?: boolean;
  /** family weights that replace the style's (families that fit each passage only; shape mix panel) */
  shapeMix?: Partial<Record<Family, number>>;
  /** research: receives the pattern family behind each row as 'family#instance' ('slow' outside one), row order */
  trace?: string[];
}

interface FamilyState {
  family: Family;
  pos: number;
  dir: number;
  pair: [number[], number[]];
  flip: boolean;
  anchor: number;
  rows: number;
  /** chord size the figure keeps (coherent figures) */
  size: number;
}

/** Place every row; returns the chosen columns per row (same order as `rows`). */
export function placeColumns(rows: PlannedRow[], o: PlaceOptions): number[][] {
  const coherent = o.coherent ?? COHERENT_FIGURES;
  const K = o.keys;
  // the middle column of an odd key count: shared (neither hand, the default) or one hand's
  const midCol = K % 2 === 1 ? (K - 1) / 2 : -1;
  // stereo direction mode (o.lean) was built around the old rule: lanes follow the sound there, and
  // locality or the one-hand limit would pull against it
  const multiPref = K >= 11 ? { hand: 100, local: 75, run: 2 } : K >= 7 ? { hand: 100, local: 60, run: 2 } : undefined;
  const streamPref = STREAM_OVERRIDE ?? ((o.lean ?? 0) > 0 ? undefined : (STREAM_PREFERENCE[K] ?? multiPref)) ?? { hand: 40, local: 0, run: 0 };
  const STREAM_HAND_MS = streamPref.hand, STREAM_LOCAL_MS = streamPref.local, STREAM_RUN = streamPref.run;
  const handOfK = (c: number): -1 | 0 | 1 => (c === midCol && o.middleHand !== undefined ? o.middleHand : handOf(c, K));
  // Anatomical hand (0..1 for 1K..10K; 0..3 for 11K..18K 2-player 4-hand coop) for ergonomic chord/stretch guards
  const nErgoHands = K > 10 ? 4 : 2;
  const ergoHandOf = (c: number): number => {
    if (K <= 1) return 0;
    if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
    const pSplit = Math.floor(K / 2);
    if (c < pSplit) return c < Math.floor(pSplit / 2) ? 0 : 1;
    return (c - pSplit) < Math.floor((K - pSplit) / 2) ? 2 : 3;
  };
  const handLastCol = new Array<number>(nErgoHands).fill(-1);
  const handLastT = new Array<number>(nErgoHands).fill(-Infinity);
  const { beatLen, rand, style } = o;
  // never a fast jack (<= 1/4 beat or 90 ms) ...
  // (with tempo changes every beat-based length follows the local beat: `lb`, set per beat group)
  let lb = beatLen;
  const minGapAt = (b: number) => (o.minJackGap !== undefined ? o.minJackGap * (b / beatLen) : Math.max(b / 2 - 3, b / 4 + 3, 91));
  let minGap = minGapAt(beatLen);
  // ... except where a jack family (chordjack) asks for one and the style allows it
  const jackGapOf = (st: StyleDef) => Math.min(minGap, Math.max(60, lb * st.minJackBeats - 3));
  let jackGap = jackGapOf(style);
  const lastHit = new Array<number>(K).fill(-Infinity);
  const useCount = new Array<number>(K).fill(0);
  const handRecent = [0, 0];
  const out: number[][] = [];
  const history = new Map<string, { beat: number; shapes: number[][] }>();
  let state: FamilyState | null = null;
  let lastStyle: StyleDef | null = null;
  let prev: number[] = [];
  // hand of the last two rows (when one hand only), for the one-hand run limit
  let handRun: { hand: number; n: number } = { hand: -1, n: 0 };
  let prevT = -Infinity;

  const leftCols = [...Array(K).keys()].filter((c) => handOfK(c) === 0);
  const rightCols = [...Array(K).keys()].filter((c) => handOfK(c) === 1);

  const allowed = (c: number, t: number, jackOk: boolean) => t - lastHit[c] >= (jackOk ? jackGap : minGap) - 0.5;

  /** how strongly this row leans to one hand (0 = no lean) */
  const leanOf = (row: PlannedRow) => (o.lean ?? 0) * Math.max(0, Math.min(1, (Math.abs(row.centroid - 0.5) - 0.1) / 0.25));
  /** general desirability of column c for this row (higher is better) */
  // under a shape mix, jacks outside the chordjack figure cost more the less chordjack is asked for
  const mixTotal = o.shapeMix ? Object.values(o.shapeMix).reduce((x, y) => x + (y ?? 0), 0) : 0;
  const jackCost = o.shapeMix && mixTotal > 0 ? 1.2 + 4 * Math.max(0, 1 - ((o.shapeMix.chordjack ?? 0) / mixTotal) / 0.25) : 1.2;
  const score = (c: number, row: PlannedRow, picked: number[]) => {
    let s = 0;
    const lean = leanOf(row);
    const total = useCount.reduce((x, y) => x + y, 0) + K;
    s -= ((useCount[c] + 1) / total - 1 / K) * K * 1.5 * (1 - 0.7 * lean); // column balance
    const h = handOfK(c);
    if (h !== -1) {
      const hr = handRecent[h] / Math.max(1, handRecent[0] + handRecent[1]);
      s -= (hr - 0.5) * 2 * (1 - lean); // hand balance (sound direction may override it)
      const sameHand = picked.filter((p) => handOfK(p) === h).length;
      if (sameHand >= Math.ceil(row.size / 2)) s -= 3 * (1 - lean); // split chords over both hands
    }
    const eh = ergoHandOf(c);
    const sameErgo = picked.filter((p) => ergoHandOf(p) === eh).length;
    // Strongly avoid 3+ simultaneous notes on one anatomical hand when the chord fits cleanly across hands
    if (K >= 4 && sameErgo >= 2 && row.size <= nErgoHands * 2) s -= 6 * (1 - 0.7 * lean);
    // Smooth finger locality on multi-K: reward adjacent rolls, penalize fast wide same-hand finger skips
    if (K >= 5 && handLastCol[eh] >= 0) {
      const dtH = row.t - handLastT[eh];
      const df = Math.abs(c - handLastCol[eh]);
      if (df === 1 && dtH >= 45 && dtH <= 260) s += 0.9 * (1 - 0.5 * lean);
      else if (df >= 2 && dtH < 190 && K >= 6) s -= (df - 1) * ((190 - dtH) / 140) * 1.4 * (1 - 0.5 * lean);
    }
    if (prev.includes(c)) s -= jackCost; // moving is nicer than repeating
    s -= (o.pitchFollow + 3 * lean) * Math.abs(c - row.centroid * (K - 1)) / Math.max(1, K - 1) * 1.5;
    if (picked.some((p) => Math.abs(p - c) === 1) && K > 5) s -= 0.4; // spread chords on many keys
    s -= Math.min(4, (row.t - lastHit[c]) < lb ? (lb - (row.t - lastHit[c])) / lb : 0); // recently used
    return s + rand() * 0.6;
  };

  const pick = (row: PlannedRow, preferred: number[], jackOk: boolean, avoid: number[] = [], perHand = Infinity): number[] => {
    const picked: number[] = [];
    const lean = leanOf(row);
    // Balanced anatomical per-hand chord cap (disabled under strong stereo lean so left/right measures keep their side)
    const ergoCap = K <= 3 || lean >= 0.5 ? K : Math.max(2, Math.ceil(row.size / nErgoHands));
    // a clear lean: the pattern's columns on the other hand give way to the score
    if (lean >= 0.5) {
      const side = row.centroid < 0.5 ? 0 : 1;
      preferred = preferred.filter((c) => handOfK(c) !== 1 - side);
    }
    for (const c of preferred) {
      if (picked.length >= row.size) break;
      if (c < 0 || c >= K || picked.includes(c) || !allowed(c, row.t, jackOk)) continue;
      if (handOfK(c) !== -1 && picked.filter((p) => handOfK(p) === handOfK(c)).length >= perHand) continue;
      if (picked.filter((p) => ergoHandOf(p) === ergoHandOf(c)).length >= ergoCap) continue;
      picked.push(c);
    }
    while (picked.length < row.size) {
      let best = -1, bs = -Infinity;
      let fallback = -1, fs = -Infinity;
      for (let c = 0; c < K; c++) {
        if (picked.includes(c) || avoid.includes(c) || !allowed(c, row.t, false)) continue;
        const s = score(c, row, picked);
        const underCap =
          (handOfK(c) === -1 || picked.filter((p) => handOfK(p) === handOfK(c)).length < perHand) &&
          picked.filter((p) => ergoHandOf(p) === ergoHandOf(c)).length < ergoCap;
        if (underCap && s > bs) { bs = s; best = c; }
        if (s > fs) { fs = s; fallback = c; }
      }
      const chosen = best >= 0 ? best : fallback;
      if (chosen < 0) break;
      picked.push(chosen);
    }
    return picked.sort((a, b) => a - b);
  };

  const weighted = (w: Weights): Family => {
    const entries = (Object.entries(w) as [Family, number][]).filter(([f]) => K >= minKeys(f));
    const sum = entries.reduce((s, [, v]) => s + v, 0);
    let r = rand() * sum;
    for (const [f, v] of entries) { r -= v; if (r <= 0) return f; }
    return entries[0]?.[0] ?? 'free';
  };

  const newState = (family: Family, size: number): FamilyState => {
    const sz = Math.max(1, Math.min(Math.floor(K / 2) || 1, size));
    const st: FamilyState = { family, pos: Math.floor(rand() * K), dir: rand() < 0.5 ? 1 : -1, pair: [[], []], flip: false, anchor: Math.floor(rand() * K), rows: 0, size: sz };
    if (family === 'trill' || family === 'minitrill') {
      // a pair on different hands (trill) or neighbours on one hand (minitrill)
      if (family === 'trill' && leftCols.length && rightCols.length) {
        st.pair = [[leftCols[Math.floor(rand() * leftCols.length)]], [rightCols[Math.floor(rand() * rightCols.length)]]];
      } else {
        const a = Math.floor(rand() * Math.max(1, K - 1));
        st.pair = [[a], [Math.min(K - 1, a + 1)]];
      }
    } else if (family === 'jumptrill') {
      const cols = shuffle([...Array(K).keys()], rand);
      const a = cols.slice(0, sz).sort((x, y) => x - y);
      const b = cols.filter((c) => !a.includes(c)).slice(0, sz).sort((x, y) => x - y);
      // classic jumptrill: one hand-pair against the other
      if (K === 4) { st.pair = rand() < 0.5 ? [[0, 1], [2, 3]] : [[0, 2], [1, 3]]; }
      else if (coherent && leftCols.length && rightCols.length) {
        // a block under each hand, against each other
        // at most 2 notes per hand: a 3-note block alternating fast overloads the hand (24% of
        // such rows were 3+ notes in one hand at 1/4 or faster)
        const n = Math.max(1, Math.min(sz, 2, leftCols.length, rightCols.length));
        const lo = Math.floor(rand() * (leftCols.length - n + 1)), ro = Math.floor(rand() * (rightCols.length - n + 1));
        st.pair = [leftCols.slice(lo, lo + n), rightCols.slice(ro, ro + n)];
      } else st.pair = [a, b];
    } else if (family === 'splittrill') {
      // outer pair against the pair inside it (4K: [1,4] / [2,3]); shifted inwards sometimes on many keys
      const d = K >= 6 && rand() < 0.5 ? 1 : 0;
      st.pair = [[d, K - 1 - d], [d + 1, K - 2 - d]];
    } else if (family === 'bracket') {
      if (coherent && K >= 4) {
        // interleaved pairs: [1,3] / [2,4] (or triples on wide keys), placed anywhere that fits
        const n = Math.max(2, Math.min(sz, Math.floor(K / 2)));
        const start = Math.floor(rand() * Math.max(1, K - 2 * n + 1));
        st.pair = [[...Array(n).keys()].map((k) => start + 2 * k), [...Array(n).keys()].map((k) => start + 2 * k + 1)];
      } else st.pair = [[...Array(K).keys()].filter((c) => c % 2 === 0), [...Array(K).keys()].filter((c) => c % 2 === 1)];
    }
    return st;
  };

  const preferredFor = (st: FamilyState, row: PlannedRow): { cols: number[]; jackOk: boolean; avoid?: number[]; perHand?: number } => {
    st.rows++;
    switch (st.family) {
      case 'roll': case 'chordroll': {
        if (coherent && st.family === 'chordroll') {
          // stairs: a block of adjacent columns moving by its own width, turning at the edges
          // at least 3 positions, or it only swaps between two blocks (a jumptrill)
          const n = Math.max(2, Math.min(st.size, Math.floor(K / 3)));
          let p = st.rows === 1 ? Math.min(st.pos, K - n) : st.pos + st.dir * n;
          if (p < 0 || p > K - n) { st.dir = -st.dir; p = st.pos + st.dir * n; }
          st.pos = Math.max(0, Math.min(K - n, p));
          return { cols: [...Array(n).keys()].map((k) => st.pos + k), jackOk: false };
        }
        let p = st.pos + st.dir;
        if (p < 0 || p >= K) { st.dir = -st.dir; p = st.pos + st.dir; }
        st.pos = Math.max(0, Math.min(K - 1, p));
        const cols = [st.pos];
        const n = coherent ? (st.family === 'roll' ? 1 : Math.max(2, st.size)) : row.size;
        for (let i = 1; i < n; i++) cols.push(st.pos + i * 2 * (st.dir > 0 ? -1 : 1));
        return { cols, jackOk: false };
      }
      case 'trill': case 'minitrill': case 'jumptrill': case 'splittrill': case 'bracket': {
        if (st.family === 'minitrill' && st.rows % 4 === 0) { st.pair = [st.pair[0].map((c) => clamp(c + st.dir, K)), st.pair[1].map((c) => clamp(c + st.dir, K))]; if (st.pair[0][0] === st.pair[1][0]) st.dir = -st.dir; }
        st.flip = !st.flip;
        const side = st.flip ? st.pair[0] : st.pair[1];
        return { cols: shuffle([...side], rand), jackOk: false };
      }
      case 'chordjack': {
        // keep part of the previous chord (the jack), move the rest
        // (single notes do not jack: that would be jackspeed, not chordjack)
        const keep = prev.length && row.size > 1 ? Math.max(1, Math.min(prev.length, row.size - 1 - (rand() < 0.3 ? 1 : 0))) : 0;
        const kept = shuffle([...prev], rand).slice(0, keep);
        return { cols: [...kept, ...shuffle([...Array(K).keys()].filter((c) => !kept.includes(c)), rand)], jackOk: true };
      }
      case 'anchor': {
        // one column on every other row, the others move around it
        const useAnchor = st.rows % 2 === 1;
        // (coherent: the rows between keep off the anchor column, so it reads as an anchor, not jacks)
        return { cols: useAnchor ? [st.anchor] : [], jackOk: coherent && useAnchor, avoid: coherent && !useAnchor ? [st.anchor] : undefined };
      }
      case 'stream': case 'jumpstream': {
        // least recently used columns, other hand first
        const lastHand = prev.length ? handOfK(prev[0]) : -1;
        // pushed to the other hand and pulled towards the previous row's centre (STREAM_PREFERENCE)
        const pc = prev.length ? prev.reduce((x, y) => x + y, 0) / prev.length : (K - 1) / 2;
        // after STREAM_RUN rows on one hand, the next goes to the other hand (one-hand runs: ranked 43 per 1000 notes)
        const runOver = STREAM_RUN > 0 && handRun.n >= STREAM_RUN;
        const key = (c: number) => lastHit[c] + (handOfK(c) === lastHand ? STREAM_HAND_MS : 0) + STREAM_LOCAL_MS * Math.abs(c - pc) + (runOver && handOfK(c) === handRun.hand ? 1e6 : 0);
        const order = [...Array(K).keys()].filter((c) => !prev.includes(c))
          .sort((a, b) => key(a) - key(b) + (rand() - 0.5) * 30);
        // with lane locality the nearest columns can all sit under one hand: at most 2 notes per hand
        return { cols: order, jackOk: false, perHand: STREAM_LOCAL_MS > 0 ? 2 : undefined };
      }
      default:
        return { cols: [], jackOk: false };
    }
  };

  // group rows per beat
  let i = 0, stateId = 0;
  while (i < rows.length) {
    const beat = rows[i].beatIndex;
    let j = i;
    while (j < rows.length && rows[j].beatIndex === beat) j++;
    const group = rows.slice(i, j);
    if (o.beatAt) { lb = o.beatAt(group[0].t); minGap = minGapAt(lb); }
    const gaps = group.map((r, k) => (k ? r.t - group[k - 1].t : r.t - prevT));
    const pace = Math.min(...gaps.filter((g) => g > 0), Infinity);
    const chords = group.some((r) => r.size > 1);
    const cls: 'fastSingle' | 'fastChord' | 'medium' | 'slow' = pace <= lb / 3 + 2 ? (chords ? 'fastChord' : 'fastSingle') : pace <= lb / 2 + 2 ? 'medium' : 'slow';

    // repeated rhythm -> repeated (or mirrored) shape
    const sig = `${group.length}:` + group.map((r) => `${Math.round((r.beatFrac) * 48)}/${r.size}`).join(',');
    const seen = history.get(sig);
    const gs = group[0].style ?? style;
    jackGap = jackGapOf(gs);
    const replay = seen && beat - seen.beat <= 8 && rand() < gs.repeat * REPEAT_SCALE ? seen.shapes : null;
    const mirror = replay && rand() < 0.4;

    if (cls === 'slow') state = null;
    else if (!state || rand() > 0.6 || !(o.shapeMix ? fitsMix(state.family, cls) : fits(state.family, cls)) || gs !== lastStyle) {
      const src = group[0].mix ?? o.shapeMix;
      const mixW = src ? (Object.fromEntries(Object.entries(src).filter(([f, v]) => (v ?? 0) > 0 && fitsMix(f as Family, cls))) as Weights) : null;
      const w = mixW && Object.keys(mixW).length ? mixW : gs[cls];
      state = newState(weighted(w), Math.max(...group.map((r) => r.size)));
      stateId++;
    }

    const shapes: number[][] = [];
    group.forEach((row, k) => {
      let cols: number[] | null = null;
      if (replay && replay[k]) {
        let want = mirror ? replay[k].map((c) => K - 1 - c) : replay[k];
        // sound direction: replay the shape on the side the sound comes from (mirrored if needed)
        if (leanOf(row) >= 0.5) {
          const side = (cs: number[]) => cs.reduce((x, c) => x + c, 0) / cs.length / Math.max(1, K - 1);
          const flipped = want.map((c) => K - 1 - c);
          if (Math.abs(side(flipped) - row.centroid) < Math.abs(side(want) - row.centroid)) want = flipped;
        }
        if (want.length === row.size && want.every((c) => allowed(c, row.t, state?.family === 'chordjack'))) cols = [...want].sort((a, b) => a - b);
      }
      if (!cols) {
        const pref = state ? preferredFor(state, row) : { cols: [], jackOk: false };
        let r = row;
        if (coherent && state) {
          const f = state.family;
          // the figure decides the row's size: a trill side is played whole, a roll keeps its size
          if (f === 'trill' || f === 'minitrill' || f === 'jumptrill' || f === 'splittrill' || f === 'bracket') r = { ...row, size: pref.cols.length };
          else if (f === 'chordroll') r = { ...row, size: Math.max(2, state.size) };
          else if (f === 'roll') r = { ...row, size: 1 };
        }
        cols = pick(r, pref.cols, pref.jackOk, pref.avoid, pref.perHand);
      }
      for (const c of cols) {
        lastHit[c] = row.t;
        useCount[c]++;
        const h = handOfK(c);
        if (h !== -1) handRecent[h]++;
        const eh = ergoHandOf(c);
        handLastCol[eh] = c;
        handLastT[eh] = row.t;
      }
      // forget old hand history slowly
      handRecent[0] *= 0.97; handRecent[1] *= 0.97;
      {
        const hs = new Set(cols.map((c) => handOfK(c)).filter((h) => h !== -1));
        const h = hs.size === 1 ? [...hs][0] : -1;
        handRun = h !== -1 && h === handRun.hand ? { hand: h, n: handRun.n + 1 } : { hand: h, n: h === -1 ? 0 : 1 };
      }
      prev = cols;
      prevT = row.t;
      shapes.push(cols);
      out.push(cols);
      o.trace?.push(state ? `${state.family}#${stateId}` : 'slow');
    });
    history.set(sig, { beat, shapes });
    lastStyle = gs;
    i = j;
  }
  return out;
}

function minKeys(f: Family): number {
  switch (f) {
    case 'trill': case 'minitrill': case 'roll': return 2;
    case 'jumptrill': case 'splittrill': return 4;
    case 'bracket': return 5;
    case 'chordroll': return 5;
    default: return 1;
  }
}

/** under a shape mix anchors may go anywhere (ranked anchors sit mostly in fast passages: a column
 *  every other note of a stream or jumpstream) */
function fitsMix(f: Family, cls: string): boolean {
  return f === 'anchor' ? cls !== 'slow' : fits(f, cls);
}

function fits(f: Family, cls: string): boolean {
  if (cls === 'fastSingle') return ['roll', 'trill', 'minitrill', 'stream'].includes(f);
  if (cls === 'fastChord') return !['trill', 'minitrill', 'roll', 'free', 'anchor'].includes(f);
  return true;
}

const clamp = (c: number, K: number) => Math.max(0, Math.min(K - 1, c));

function shuffle<T>(a: T[], rand: () => number): T[] {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
