/**
 * Shared by drum-bench.ts and train-drum-class.ts: MDB Drums tracks, the app's attacks on them, and
 * their match to the annotated hits. Data (CC BY-NC-SA 4.0, never committed): a clone of
 * github.com/CarlSouthall/MDBDrums with the multi-tracks removed.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { detectAttacks, type Attack } from '../../src/automap/attacks';
import { timbreAt, type Timbre } from '../../src/automap/timbre';
import { drumHit, type DrumHit } from '../../src/automap/musicmap';

export const SR = 22050, TOL_MS = 30;
export const HITS: DrumHit[] = ['kick', 'snare', 'hat', 'tom'];
/** annotation class -> the app's hit kinds (cymbals have no kind of their own: the rules call them hats); OT is left out */
export const TARGET: Record<string, DrumHit | undefined> = { KD: 'kick', SD: 'snare', HH: 'hat', CY: 'hat', TT: 'tom' };
export const ANNOT_CLASSES = ['KD', 'SD', 'HH', 'CY', 'TT', 'OT'];
export type Source = 'drums' | 'mix';
export interface Hit { track: string; source: Source; time: number; a: Attack; t: Timbre; rule: DrumHit; cls: string | null; err: number }
export interface Counts { tp: number; fp: number; fn: number }

export function tracks(dir: string): string[] {
  return readdirSync(join(dir, 'annotations/class')).map((f) => f.replace('_class.txt', '')).sort();
}

function decode(path: string): [Float32Array, Float32Array] {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '2', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length - (r.stdout.length % 8)));
  const n = all.length / 2, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = all[2 * i]; R[i] = all[2 * i + 1]; }
  return [L, R];
}

export function annotations(dir: string, track: string): { time: number; cls: string }[] {
  return readFileSync(join(dir, 'annotations/class', `${track}_class.txt`), 'utf8').split('\n').filter((l) => l.trim())
    .map((l) => { const [t, c] = l.trim().split(/\s+/); return { time: Number(t) * 1000, cls: c }; });
}

/** the app's own settings (musicmap.ts analyzePart) on one track; each detected hit matched one-to-one to the nearest annotation within TOL_MS */
export function collect(dir: string, track: string, source: Source): { hits: Hit[]; annots: number } {
  const [L, R] = decode(join(dir, 'audio', source === 'drums' ? `drum_only/${track}_Drum.wav` : `full_mix/${track}_MIX.wav`));
  const mono = L.map((v, i) => (v + R[i]) / 2);
  const atk = detectAttacks(mono, SR, { left: L, right: R, detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  const ann = annotations(dir, track).sort((x, y) => x.time - y.time);
  const hits: Hit[] = atk.map((a) => {
    const t = timbreAt(mono, SR, a.time);
    return { track, source, time: a.time, a, t, rule: drumHit(a, t), cls: null, err: 0 };
  });
  // closest pairs first, so one annotation is never given to two detections
  const pairs: [number, number, number][] = [];
  let lo = 0;
  hits.forEach((h, i) => {
    while (lo < ann.length && ann[lo].time < h.time - TOL_MS) lo++;
    for (let j = lo; j < ann.length && ann[j].time <= h.time + TOL_MS; j++) pairs.push([Math.abs(ann[j].time - h.time), i, j]);
  });
  const taken = new Set<number>();
  for (const [, i, j] of pairs.sort((x, y) => x[0] - y[0])) {
    if (hits[i].cls || taken.has(j)) continue;
    hits[i].cls = ann[j].cls; hits[i].err = hits[i].time - ann[j].time; taken.add(j);
  }
  return { hits, annots: ann.length };
}

export const f1 = (c: Counts) => {
  const p = c.tp / Math.max(1, c.tp + c.fp), r = c.tp / Math.max(1, c.tp + c.fn);
  return { p, r, f: p + r ? (2 * p * r) / (p + r) : 0 };
};
export const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };

/** onset counts, timing error and, over KD/SD/HH/CY/TT hits, a confusion (annotation class x predicted kind) */
export function summarize(hits: Hit[], annots: number, pred: (h: Hit) => DrumHit = (h) => h.rule) {
  const m = hits.filter((h) => h.cls), conf: Record<string, Record<string, number>> = {};
  for (const c of ANNOT_CLASSES) conf[c] = Object.fromEntries(HITS.map((k) => [k, 0]));
  for (const h of m) conf[h.cls!][pred(h)]++;
  const four = m.filter((h) => TARGET[h.cls!]);
  const classF = HITS.map((k) => {
    const tp = four.filter((h) => TARGET[h.cls!] === k && pred(h) === k).length;
    const fp = four.filter((h) => TARGET[h.cls!] !== k && pred(h) === k).length, fn = four.filter((h) => TARGET[h.cls!] === k && pred(h) !== k).length;
    return f1({ tp, fp, fn }).f;
  });
  const abs = m.map((h) => Math.abs(h.err));
  return {
    onset: { tp: m.length, fp: hits.length - m.length, fn: annots - m.length } as Counts,
    medErr: quantile(m.map((h) => h.err), 0.5), medAbs: quantile(abs, 0.5), p90Abs: quantile(abs, 0.9),
    conf, n: four.length, acc: four.filter((h) => TARGET[h.cls!] === pred(h)).length / Math.max(1, four.length),
    macroF: classF.slice(0, 3).reduce((s, x) => s + x, 0) / 3, classF,
  };
}
