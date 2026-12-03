/**
 * Map by example: each measure of a song becomes a vector describing its sound on a 1/4-beat grid
 * (onset strength and low / mid / high energy per step, loudness and brightness of the measure, all
 * relative to the song). A database holds the same vectors for the measures of ranked maps, with
 * their notes. A new chart takes, measure by measure, the notes of the nearest ranked measure (same
 * key count, similar stars and tempo), preferring the measure that follows the previous pick in the
 * same ranked map so patterns flow, and mirroring a measure when that avoids a jack at the seam.
 */
import { type Beatmap, type Note, createBeatmap, makeNote, getKeys, isLN, sortNotes } from '../core/beatmap';
import { redLineAt, redLines } from '../core/timing';
import type { Analysis } from './analysis';
import { detectOnsets } from './analysis';
import type { AudioProfile } from './audiofeatures';
import { adaptPatternToKeys, type PatternReference, type ReferenceMatch } from '../analysis/patternlib';

export const STEPS = 16; // 1/4-beat steps in a 4-beat measure

/** one ranked measure: its sound and its notes (beat position in the measure, column, LN length in beats) */
export interface ExampleMeasure {
  song: number;
  index: number;
  keys: number;
  stars: number;
  bpm: number;
  v: number[];
  notes: [number, number, number][];
}

const zscore = (xs: number[]) => {
  const m = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length)) || 1;
  return (x: number) => (x - m) / sd;
};

/** sound vectors of the measures starting at `starts` (each `beatLen * beats` long) */
export function measureVectors(a: Analysis, starts: number[], beatLens: number[], beats = 4): number[][] {
  const onsets = detectOnsets(a, 0.5);
  const fr = (t: number) => Math.max(0, Math.min(a.rms.length - 1, Math.round(t / 1000 / a.frameDur)));
  const maxIn = (arr: Float32Array, f0: number, f1: number) => { let m = 0; for (let f = Math.max(0, f0); f <= Math.min(arr.length - 1, f1); f++) if (arr[f] > m) m = arr[f]; return m; };
  // song-level normalisers
  const flat = (arr: Float32Array) => Array.from(arr.filter((_, i) => i % 4 === 0));
  const zLow = zscore(flat(a.bands[0])), zMid = zscore(flat(a.bands[1])), zHigh = zscore(flat(a.bands[2]));
  const zRms = zscore(flat(a.rms)), zCen = zscore(flat(a.centroid));
  const strengths = onsets.map((o) => o.strength), zOn = zscore(strengths.length ? strengths : [0]);
  let oi = 0;
  return starts.map((t0, mi) => {
    const step = (beatLens[mi] * beats) / STEPS;
    const v: number[] = [];
    for (let s = 0; s < STEPS; s++) {
      const t = t0 + s * step, f = fr(t), w = Math.max(1, Math.round(step / 2 / 1000 / a.frameDur));
      while (oi > 0 && onsets[oi - 1].time > t - step / 2) oi--;
      while (oi < onsets.length && onsets[oi].time < t - step / 2) oi++;
      let on = 0;
      for (let j = oi; j < onsets.length && onsets[j].time < t + step / 2; j++) on = Math.max(on, onsets[j].strength);
      v.push(on > 0 ? zOn(on) + 1.5 : 0, zLow(maxIn(a.bands[0], f - w, f + w)) * 0.5, zMid(maxIn(a.bands[1], f - w, f + w)) * 0.5, zHigh(maxIn(a.bands[2], f - w, f + w)) * 0.5);
    }
    const f0 = fr(t0), f1 = fr(t0 + beatLens[mi] * beats);
    let r = 0, c = 0;
    for (let f = f0; f < f1; f++) { r += a.rms[f]; c += a.centroid[f]; }
    const n = Math.max(1, f1 - f0);
    v.push(zRms(r / n), zCen(c / n));
    return v;
  });
}

/** Compare the bar under the cursor to reference rhythm, chord emphasis, and hold coverage. */
export function suggestReferencesFromAudio(
  analysis: Analysis,
  map: Beatmap,
  cursor: number,
  library: readonly PatternReference[],
  profile?: AudioProfile | null,
): ReferenceMatch[] {
  const line = redLineAt(map, cursor);
  if (!line || !(line.beatLength > 0) || cursor < 0 || cursor >= analysis.durationMs) return [];
  const beat = line.beatLength;
  const meter = Math.max(1, line.meter || 4);
  const barMs = beat * meter;
  const start = line.time + Math.floor((cursor - line.time) / barMs) * barMs;
  const nextLine = redLines(map).find((r) => r.time > cursor)?.time ?? Infinity;
  const windowMs = Math.min(barMs, analysis.durationMs - start, nextLine - start);
  const beats = windowMs / beat;
  if (!(beats > 0)) return [];
  const [v] = measureVectors(analysis, [start], [beat], beats);
  const attacks = Array.from({ length: STEPS }, (_, i) => {
    const t = start + i * windowMs / STEPS;
    if (t < 0 || t >= analysis.durationMs) return 0;
    return Math.max(0, Math.min(1, v[4 * i] / 2.5));
  });
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const attackTotal = sum(attacks);
  const sustain = Array.from({ length: STEPS }, (_, i) => {
    const t = start + (i + 0.5) * windowMs / STEPS;
    const frame = Math.floor(t / (analysis.frameDur * 1000));
    if (!profile) return analysis.rms[frame] ?? 0;
    const bin = Math.floor((t / profile.durationMs) * profile.bins);
    return 0.6 * (profile.tracks.harmonic[bin] ?? 0) + 0.4 * (profile.tracks.vocalMid[bin] ?? 0);
  });
  if (attackTotal <= 0 && sum(sustain) / STEPS < 0.05) return [];
  const tempo = 60000 / beat, keys = getKeys(map);
  const accent = attacks.map((a, i) => {
    const bands = [v[4 * i + 1], v[4 * i + 2], v[4 * i + 3]];
    return a * Math.min(1, sum(bands.map((b) => Math.max(0, b))) / 2.5);
  });
  const results: ReferenceMatch[] = [];
  for (const ref of library) {
    const notes = adaptPatternToKeys(ref.notes, ref.nativeKeys, keys);
    let best: ReferenceMatch | undefined;
    for (let offset = 0; offset < ref.beats; offset += meter) {
      const rows = new Array<number>(STEPS).fill(0);
      const holds = new Array<number>(STEPS).fill(0);
      for (const note of notes) {
        const time = note.beat - offset;
        const step = Math.round(time * STEPS / beats);
        if (step >= 0 && step < STEPS && time >= 0 && time < beats) rows[step]++;
        for (let j = Math.max(0, step); note.lnBeats && j < STEPS && j * beats / STEPS < time + note.lnBeats; j++) holds[j] = 1;
      }
      const rowCount = rows.filter(Boolean).length;
      if (!rowCount) continue;
      const hit = rows.map((count, i) => count ? Math.max(attacks[i], 0.5 * (attacks[i - 1] ?? 0), 0.5 * (attacks[i + 1] ?? 0)) : 0);
      const coverage = sum(attacks.map((a, i) => rows[i] ? a : rows[i - 1] || rows[i + 1] ? a * 0.5 : 0));
      const rhythm = (sum(hit) / rowCount + coverage / Math.max(1, attackTotal)) / 2;
      const chordError = sum(rows.map((count, i) => count ? Math.abs(Number(count > 1) - accent[i]) : 0));
      const chordFit = keys === 1 ? 1 : 1 - chordError / rowCount;
      const holdFit = 1 - sum(holds.map((held, i) => Math.abs(held - sustain[i]))) / STEPS;
      const tempoFit = Math.min(1, tempo / ref.bpmRange[0], ref.bpmRange[1] / tempo);
      const score = 0.68 * rhythm + 0.12 * chordFit + 0.15 * holdFit + 0.05 * tempoFit;
      const reason = `Rhythm ${Math.round(100 * rhythm)}% · Sustain ${Math.round(100 * holdFit)}%`;
      if (!best || score > best.score) best = { ref, score, reason };
    }
    if (best) results.push(best);
  }
  return results.sort((a, b) => b.score - a.score || a.ref.id.localeCompare(b.ref.id)).slice(0, 4);
}

/** the measures of a ranked map (one red line) as examples */
export function examplesOf(a: Analysis, map: Beatmap, song: number, stars: number): ExampleMeasure[] {
  const red = redLines(map)[0];
  if (!red || !map.notes.length) return [];
  const beat = red.beatLength, len = beat * 4, keys = getKeys(map);
  const last = Math.max(...map.notes.map((n) => n.time));
  const first = Math.min(...map.notes.map((n) => n.time));
  const m0 = Math.floor((first - red.time) / len);
  const starts: number[] = [];
  for (let m = m0; red.time + m * len <= last; m++) starts.push(red.time + m * len);
  const vs = measureVectors(a, starts, starts.map(() => beat));
  const notes = sortNotes([...map.notes]);
  let k = 0;
  return starts.map((t0, i) => {
    while (k < notes.length && notes[k].time < t0 - beat / 48) k++;
    const ns: [number, number, number][] = [];
    for (let j = k; j < notes.length && notes[j].time < t0 + len - beat / 48; j++) {
      const n = notes[j];
      ns.push([+((n.time - t0) / beat).toFixed(4), n.column, isLN(n) ? +((n.endTime! - n.time) / beat).toFixed(3) : 0]);
    }
    return { song, index: i, keys, stars: +stars.toFixed(2), bpm: +(60000 / beat).toFixed(2), v: vs[i].map((x) => +x.toFixed(3)), notes: ns };
  });
}

export interface RetrievalOptions {
  keys: number;
  targetStars: number;
  bpm: number;
  offset: number;
  /** how far in stars an example may be (widened when too few match) */
  starWindow?: number;
  /** distance discount for the measure that follows the previous pick (pattern flow) */
  flowBonus?: number;
  /** weight of the neighbouring measures in the match (stretch matching; 0 = the measure alone) */
  context?: number;
  /** blending: keep the best match's rows only where another of the top `blend` matches has a row
   *  within 1/8 beat (0 = copy the best match as it is) */
  blend?: number;
}

export function generateByRetrieval(a: Analysis, db: ExampleMeasure[], o: RetrievalOptions): Beatmap {
  const K = o.keys, beat = 60000 / o.bpm, len = beat * 4;
  const durMs = a.rms.length * a.frameDur * 1000;
  let off = o.offset % len; if (off < 0) off += len;
  const starts: number[] = [];
  for (let t = off; t < durMs - beat; t += len) starts.push(t);
  const vs = measureVectors(a, starts, starts.map(() => beat));
  // candidates: same keys, similar stars and tempo (widen the window until there are enough)
  let pool: ExampleMeasure[] = [];
  for (let w = o.starWindow ?? 0.75; w <= 4 && pool.length < 2000; w *= 1.6) {
    pool = db.filter((e) => e.keys === K && Math.abs(e.stars - o.targetStars) <= w && Math.abs(Math.log2(e.bpm / o.bpm)) <= 0.35);
  }
  if (!pool.length) pool = db.filter((e) => e.keys === K);
  const byKey = new Map(pool.map((e) => [`${e.song}:${e.index}`, e]));
  const all = new Map(db.map((e) => [`${e.song}:${e.index}:${e.stars}`, e]));
  const neighbour = (e: ExampleMeasure, d: number) => all.get(`${e.song}:${e.index + d}:${e.stars}`);
  const dist = (q: number[], v: number[]) => { let d = 0; for (let j = 0; j < q.length; j++) { const x = q[j] - v[j]; d += x * x; } return d; };
  const ctxW = o.context ?? 0;
  const blendK = o.blend ?? 0;
  const flow = o.flowBonus ?? 0.15;
  const map = createBeatmap({ keys: K, bpm: o.bpm, offset: off });
  const lastHit = new Array<number>(K).fill(-Infinity);
  let prev: ExampleMeasure | null = null;
  starts.forEach((t0, i) => {
    const q = vs[i];
    // quiet measure (no onsets): leave it empty
    if (q.slice(0, STEPS * 4).every((x, j) => j % 4 !== 0 || x === 0)) { prev = null; return; }
    let best: ExampleMeasure | null = null, bd = Infinity;
    const next = prev ? byKey.get(`${prev.song}:${prev.index + 1}`) : undefined;
    const top: { e: ExampleMeasure; d: number }[] = [];
    for (const e of pool) {
      let d = dist(q, e.v);
      // stretch matching: the measures around it should sound like the song's too
      if (ctxW > 0) for (const k of [-1, 1]) {
        const qn = vs[i + k], en = neighbour(e, k);
        if (qn) d += ctxW * (en ? dist(qn, en.v) : dist(qn, e.v) * 1.5);
      }
      if (e === next) d *= 1 - flow;
      if (d < bd) { bd = d; best = e; }
      if (blendK > 1) { top.push({ e, d }); if (top.length > blendK * 4) { top.sort((x, y) => x.d - y.d); top.length = blendK; } }
    }
    if (!best) return;
    let notesOf = best.notes;
    if (blendK > 1) {
      // blending: a row of the best match stays when another top match has a row within 1/8 beat
      top.sort((x, y) => x.d - y.d);
      const others = top.slice(0, blendK).map((x) => x.e).filter((e) => e !== best);
      const rowsOf = (e: ExampleMeasure) => [...new Set(e.notes.map((n) => n[0]))];
      const support = (b: number) => others.some((e) => rowsOf(e).some((r) => Math.abs(r - b) <= 0.125 + 1e-6));
      const kept = notesOf.filter((n) => support(n[0]));
      if (kept.length >= notesOf.length * 0.5) notesOf = kept;
    }
    prev = best;
    // identity or mirror, whichever makes fewer jacks with what came before
    const jackCost = (mirror: boolean) => notesOf.reduce((s, [b, c]) => { const col = mirror ? K - 1 - c : c; return s + (t0 + b * beat - lastHit[col] < beat / 2 ? 1 : 0); }, 0);
    const mirror = jackCost(true) < jackCost(false);
    for (const [b, c, l] of notesOf) {
      const col = mirror ? K - 1 - c : c, t = Math.round(t0 + b * beat);
      const n: Note = makeNote(t, col, l > 0 ? Math.round(t + l * beat) : undefined);
      map.notes.push(n);
      lastHit[col] = Math.max(lastHit[col], n.endTime ?? t);
    }
  });
  map.notes = sortNotes(map.notes);
  return map;
}

/**
 * Keep `base`'s rhythm (row times, chord sizes, long-note lengths) and take its column shapes from
 * `example`: each base row uses the columns of the example row at the nearest beat position (within
 * 1/8 beat), cut to or filled up to its size without new jacks; rows with no example row nearby keep
 * their own columns where they are free. Columns held by a long note are not used.
 */
export function transferColumns(base: Beatmap, example: Beatmap, beatAt: (t: number) => number): Beatmap {
  const K = getKeys(base);
  const exRows = new Map<number, number[]>();
  for (const n of example.notes) (exRows.get(n.time) ?? exRows.set(n.time, []).get(n.time)!).push(n.column);
  const exTimes = [...exRows.keys()].sort((x, y) => x - y);
  const rows = new Map<number, Note[]>();
  for (const n of sortNotes([...base.notes])) (rows.get(n.time) ?? rows.set(n.time, []).get(n.time)!).push(n);
  const lastHit = new Array<number>(K).fill(-Infinity), busyUntil = new Array<number>(K).fill(-Infinity);
  const out: Note[] = [];
  let k = 0;
  for (const [t, ns] of [...rows].sort((x, y) => x[0] - y[0])) {
    const beat = beatAt(t), tol = beat / 8 + 2;
    while (k + 1 < exTimes.length && exTimes[k + 1] <= t) k++;
    const cand = [exTimes[k], exTimes[k + 1]].filter((x) => x !== undefined && Math.abs(x - t) <= tol).sort((x, y) => Math.abs(x - t) - Math.abs(y - t))[0];
    const free = (c: number) => busyUntil[c] < t - 1;
    const jackFree = (c: number) => free(c) && t - lastHit[c] >= beat / 2 - 2;
    const own = ns.map((n) => n.column);
    let want = cand !== undefined ? [...new Set(exRows.get(cand)!)] : own;
    // keep the shape where it can be played: no held column, and prefer no new jack
    want = want.filter(free);
    const pick: number[] = [];
    for (const c of [...want.filter(jackFree), ...want.filter((c) => !jackFree(c))]) if (pick.length < ns.length && !pick.includes(c)) pick.push(c);
    // fill up: own columns first, then the nearest jack-free ones
    const rest = [...own, ...Array.from({ length: K }, (_, c) => c).sort((x, y) => Math.abs(x - (pick[0] ?? K / 2)) - Math.abs(y - (pick[0] ?? K / 2)))];
    for (const c of rest.filter(jackFree)) if (pick.length < ns.length && !pick.includes(c)) pick.push(c);
    for (const c of rest.filter(free)) if (pick.length < ns.length && !pick.includes(c)) pick.push(c);
    pick.sort((x, y) => x - y);
    // long notes keep their lengths, in column order
    const lens = ns.map((n) => (isLN(n) ? n.endTime! - n.time : 0)).sort((x, y) => y - x);
    pick.forEach((c, i) => {
      const n = makeNote(t, c, lens[i] > 0 ? t + lens[i] : undefined);
      out.push(n);
      lastHit[c] = t;
      busyUntil[c] = n.endTime ?? t;
    });
  }
  const m = { ...base, notes: sortNotes(out) } as Beatmap;
  return m;
}

/**
 * Rhythm prior from ranked examples: for each measure of the song, the k nearest ranked measures
 * (same key count, similar stars and tempo) by sound. `at(t)` is the share of them with a row at
 * that position of the measure (within 1/32 beat), `mean(t)` the measure's average over its ticks
 * (set by the caller). Where a ranked mapper writes a burst or thins out to 1/2 is a decision about
 * the phrase; similar-sounding ranked measures carry it (the rhythm model scores ticks one by one).
 */
export function rhythmPrior(a: Analysis, db: ExampleMeasure[], o: { keys: number; stars: number; bpm: number; offset: number; k?: number }): { measureOf: (t: number) => number; at: (t: number) => number } {
  const K = o.keys, beat = 60000 / o.bpm, len = beat * 4, k = o.k ?? 8;
  const durMs = a.rms.length * a.frameDur * 1000;
  let off = o.offset % len; if (off < 0) off += len;
  const starts: number[] = [];
  for (let t = off; t < durMs; t += len) starts.push(t);
  const vs = measureVectors(a, starts, starts.map(() => beat));
  let pool: ExampleMeasure[] = [];
  for (let w = 0.75; w <= 4 && pool.length < 2000; w *= 1.6) pool = db.filter((e) => e.keys === K && Math.abs(e.stars - o.stars) <= w && Math.abs(Math.log2(e.bpm / o.bpm)) <= 0.35);
  if (!pool.length) pool = db.filter((e) => e.keys === K);
  // per measure: sorted row positions (beats) of each of its k neighbours
  const rows: number[][][] = vs.map((q) => {
    const top: { e: ExampleMeasure; d: number }[] = [];
    for (const e of pool) {
      let d = 0; for (let j = 0; j < q.length; j++) { const x = q[j] - e.v[j]; d += x * x; }
      if (top.length < k || d < top[top.length - 1].d) { top.push({ e, d }); top.sort((x, y) => x.d - y.d); if (top.length > k) top.pop(); }
    }
    return top.map(({ e }) => [...new Set(e.notes.map((n) => n[0]))].sort((x, y) => x - y));
  });
  const measureOf = (t: number) => Math.max(0, Math.min(starts.length - 1, Math.floor((t - off) / len)));
  const at = (t: number) => {
    const m = measureOf(t), pos = (t - starts[m]) / beat;
    const ns = rows[m]; if (!ns?.length) return 0;
    let c = 0;
    for (const r of ns) { let lo = 0, hi = r.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (r[mid] < pos - 1 / 32) lo = mid + 1; else hi = mid; } if (lo < r.length && r[lo] <= pos + 1 / 32) c++; }
    return c / ns.length;
  };
  return { measureOf, at };
}
