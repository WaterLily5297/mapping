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

export function judge(notes: Note[], events: KeyEvent[], od = 8): JudgeSummary {
  const w = windows(od);
  const byLane = new Map<number, Note[]>();
  for (const n of [...notes].sort((a, b) => a.time - b.time)) byLane.set(n.column, [...(byLane.get(n.column) ?? []), n]);
  const results = new Map<Note, NoteResult>();
  const next = new Map<number, number>();
  const holding = new Map<number, Note>();
  for (const e of [...events].sort((a, b) => a.time - b.time)) {
    const lane = byLane.get(e.lane) ?? [];
    let i = next.get(e.lane) ?? 0;
    // notes whose window has passed are misses
    while (i < lane.length && e.time - lane[i].time > w.miss) { if (!results.has(lane[i])) results.set(lane[i], { time: lane[i].time, lane: e.lane, error: null, judgement: 'miss' }); i++; }
    next.set(e.lane, i);
    if (e.down) {
      const n = lane[i];
      if (!n || Math.abs(e.time - n.time) > w.miss) continue;
      const err = e.time - n.time;
      results.set(n, { time: n.time, lane: e.lane, error: Math.round(err * 10) / 10, judgement: judgeOf(err, w) });
      next.set(e.lane, i + 1);
      if (n.endTime !== undefined) holding.set(e.lane, n);
    } else {
      const n = holding.get(e.lane);
      if (n) { results.get(n)!.releaseError = Math.round((e.time - n.endTime!) * 10) / 10; holding.delete(e.lane); }
    }
  }
  for (const n of notes) if (!results.has(n)) results.set(n, { time: n.time, lane: n.column, error: null, judgement: 'miss' });
  const list = [...results.values()].sort((a, b) => a.time - b.time || a.lane - b.lane);
  const hits = list.filter((r) => r.error !== null).map((r) => r.error!);
  const mean = hits.length ? hits.reduce((s, x) => s + x, 0) / hits.length : 0;
  const sd = hits.length ? Math.sqrt(hits.reduce((s, x) => s + (x - mean) ** 2, 0) / hits.length) : 0;
  const counts = { MAX: 0, '300': 0, '200': 0, '100': 0, '50': 0, miss: 0 } as Record<Judgement, number>;
  for (const r of list) counts[r.judgement]++;
  const acc = list.length ? list.reduce((s, r) => s + VALUE[r.judgement], 0) / (305 * list.length) : 0;
  return { results: list, accuracy: acc, meanError: mean, unstableRate: sd * 10, counts };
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
