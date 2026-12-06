/**
 * osu!mania judging, for playtests in the editor and imported replays: which key press hit which
 * note, how early or late (ms), and the judgement. Windows by OD as in osu!stable (ms either side):
 * MAX 16, 300 64-3·OD, 200 97-3·OD, 100 127-3·OD, 50 151-3·OD, miss 188-3·OD. In each lane a press
 * takes the earliest note not yet judged whose miss window it is in. A hold's release is judged too.
 */
import type { Note } from '../core/beatmap';

export type Judgement = 'MAX' | '300' | '200' | '100' | '50' | 'miss';
export interface KeyEvent { time: number; lane: number; down: boolean }
export interface NoteResult { time: number; lane: number; error: number | null; judgement: Judgement; releaseError?: number | null }
export interface JudgeSummary { results: NoteResult[]; accuracy: number; meanError: number; unstableRate: number; counts: Record<Judgement, number> }

export function windows(od: number) {
  return { MAX: 16, '300': 64 - 3 * od, '200': 97 - 3 * od, '100': 127 - 3 * od, '50': 151 - 3 * od, miss: 188 - 3 * od };
}
const judgeOf = (err: number, w: ReturnType<typeof windows>): Judgement => {
  const e = Math.abs(err);
  return e <= w.MAX ? 'MAX' : e <= w['300'] ? '300' : e <= w['200'] ? '200' : e <= w['100'] ? '100' : e <= w['50'] ? '50' : 'miss';
};
const VALUE: Record<Judgement, number> = { MAX: 305, '300': 300, '200': 200, '100': 100, '50': 50, miss: 0 };

/**
 * The same judging, one key event at a time, for a live playtest: feed events in time order and
 * call `advance` as time passes so notes nobody pressed become misses. Fed the same events, the
 * results equal `judge`'s. Each call returns the results it decided, in the order it decided them.
 */
export class LiveJudge {
  private readonly w: ReturnType<typeof windows>;
  private readonly byLane = new Map<number, Note[]>();
  private readonly next = new Map<number, number>();
  private readonly holding = new Map<number, Note>();
  private readonly results = new Map<Note, NoteResult>();

  constructor(private readonly notes: Note[], od = 8) {
    this.w = windows(od);
    for (const n of [...notes].sort((a, b) => a.time - b.time)) this.byLane.set(n.column, [...(this.byLane.get(n.column) ?? []), n]);
  }

  /** the result decided for this note so far, if any */
  resultOf(n: Note): NoteResult | undefined { return this.results.get(n); }
  /** the hold being held down in this lane, if any */
  heldIn(lane: number): Note | undefined { return this.holding.get(lane); }

  /** notes in `lane` whose miss window ended before `t` become misses */
  private expire(lane: number, t: number, out: NoteResult[]): number {
    const notes = this.byLane.get(lane) ?? [];
    let i = this.next.get(lane) ?? 0;
    while (i < notes.length && t - notes[i].time > this.w.miss) {
      if (!this.results.has(notes[i])) {
        const r: NoteResult = { time: notes[i].time, lane, error: null, judgement: 'miss' };
        this.results.set(notes[i], r);
        out.push(r);
      }
      i++;
    }
    this.next.set(lane, i);
    return i;
  }

  /** time passes without input: returns the notes that just became misses */
  advance(t: number): NoteResult[] {
    const out: NoteResult[] = [];
    for (const lane of this.byLane.keys()) this.expire(lane, t, out);
    return out;
  }

  /** one key press or release; returns the misses it passed and the hit it made, if any */
  feed(e: KeyEvent): NoteResult[] {
    const out: NoteResult[] = [];
    const i = this.expire(e.lane, e.time, out);
    if (e.down) {
      const n = (this.byLane.get(e.lane) ?? [])[i];
      if (!n || Math.abs(e.time - n.time) > this.w.miss) return out;
      const err = e.time - n.time;
      const r: NoteResult = { time: n.time, lane: e.lane, error: Math.round(err * 10) / 10, judgement: judgeOf(err, this.w) };
      this.results.set(n, r);
      out.push(r);
      this.next.set(e.lane, i + 1);
      if (n.endTime !== undefined) this.holding.set(e.lane, n);
    } else {
      const n = this.holding.get(e.lane);
      if (n) { this.results.get(n)!.releaseError = Math.round((e.time - n.endTime!) * 10) / 10; this.holding.delete(e.lane); }
    }
    return out;
  }

  /**
   * The summary. Notes not judged yet count as misses; with `until`, unjudged notes after it are
   * left out (a playtest stopped there never reached them).
   */
  finish(until = Infinity): JudgeSummary {
    const all = new Map(this.results);
    for (const n of this.notes) if (!all.has(n) && n.time <= until) all.set(n, { time: n.time, lane: n.column, error: null, judgement: 'miss' });
    return summarize([...all.values()]);
  }
}

export function judge(notes: Note[], events: KeyEvent[], od = 8): JudgeSummary {
  const live = new LiveJudge(notes, od);
  for (const e of [...events].sort((a, b) => a.time - b.time)) live.feed(e);
  return live.finish();
}

/** accuracy as in osu!mania (MAX 305, 300, 200, 100, 50, miss 0), over the results so far */
export function accuracyOf(results: NoteResult[]): number {
  return results.length ? results.reduce((s, r) => s + VALUE[r.judgement], 0) / (305 * results.length) : 0;
}

function summarize(results: NoteResult[]): JudgeSummary {
  const list = results.sort((a, b) => a.time - b.time || a.lane - b.lane);
  const hits = list.filter((r) => r.error !== null).map((r) => r.error!);
  const mean = hits.length ? hits.reduce((s, x) => s + x, 0) / hits.length : 0;
  const sd = hits.length ? Math.sqrt(hits.reduce((s, x) => s + (x - mean) ** 2, 0) / hits.length) : 0;
  const counts = { MAX: 0, '300': 0, '200': 0, '100': 0, '50': 0, miss: 0 } as Record<Judgement, number>;
  for (const r of list) counts[r.judgement]++;
  return { results: list, accuracy: accuracyOf(list), meanError: mean, unstableRate: sd * 10, counts };
}

/** mean hit error per lane and time slice, for the heatmap: rows = lanes, columns = slices */
export function errorGrid(results: NoteResult[], keys: number, t0: number, t1: number, slices: number): (number | null)[][] {
  const sum = Array.from({ length: keys }, () => new Array(slices).fill(0));
  const cnt = Array.from({ length: keys }, () => new Array(slices).fill(0));
  const miss = Array.from({ length: keys }, () => new Array(slices).fill(0));
  for (const r of results) {
    if (r.time < t0 || r.time >= t1 || r.lane < 0 || r.lane >= keys) continue;
    const j = Math.min(slices - 1, Math.floor(((r.time - t0) / (t1 - t0)) * slices));
    if (r.error === null) miss[r.lane][j]++; else { sum[r.lane][j] += r.error; cnt[r.lane][j]++; }
  }
  return sum.map((row, l) => row.map((s, j) => (cnt[l][j] ? s / cnt[l][j] : miss[l][j] ? NaN : null)));
}
