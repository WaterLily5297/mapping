/**
 * Song sections from the audio: the measures' sound vectors (retrieval.ts measureVectors) form a
 * self-similarity matrix; a checkerboard kernel along its diagonal gives a novelty curve whose peaks
 * are where the music changes (verse -> chorus, drop, break). Sections that sound alike get the same
 * label, so a repeated chorus can get a repeated pattern.
 */
import type { Analysis } from './analysis';
import { measureVectors } from './retrieval';

export interface Section { from: number; to: number; label: number }
export interface SectionAnalysis {
  /** measure start times (ms) */
  starts: number[];
  /** cosine self-similarity between measures, row-major n*n */
  ssm: Float32Array;
  /** novelty per measure (0..1) */
  novelty: number[];
  /** measure index ranges [from, to) */
  sections: Section[];
}

const norm = (v: number[]) => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1; return v.map((x) => x / n); };

export function analyzeSections(a: Analysis, bpm: number, offset: number, opts: { kernel?: number; minLen?: number; similar?: number } = {}): SectionAnalysis {
  const beat = 60000 / bpm, len = beat * 4;
  const dur = a.rms.length * a.frameDur * 1000;
  let off = offset % len; if (off < 0) off += len;
  const starts: number[] = [];
  for (let t = off; t < dur - beat; t += len) starts.push(t);
  const vs = measureVectors(a, starts, starts.map(() => beat)).map(norm);
  const n = vs.length;
  const ssm = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
    let d = 0;
    for (let k = 0; k < vs[i].length; k++) d += vs[i][k] * vs[j][k];
    ssm[i * n + j] = d; ssm[j * n + i] = d;
  }
  // checkerboard kernel (Foote): similarity within the past and future blocks minus across them
  const L = opts.kernel ?? 4;
  const raw = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let u = -L; u < L; u++) for (let v = -L; v < L; v++) {
      const x = i + u, y = i + v;
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const sign = (u < 0) === (v < 0) ? 1 : -1;
      const w = Math.exp(-((u + 0.5) ** 2 + (v + 0.5) ** 2) / (2 * (L / 2) ** 2));
      s += sign * w * ssm[x * n + y]; c += w;
    }
    raw[i] = c ? s / c : 0;
  }
  const mx = Math.max(1e-9, ...raw.map(Math.abs));
  const novelty = raw.map((x) => Math.max(0, x / mx));
  // boundaries: novelty peaks above the song's typical level, at least minLen measures apart
  const minLen = opts.minLen ?? 4;
  const sorted = [...novelty].sort((x, y) => x - y);
  const thr = sorted[Math.floor(sorted.length * 0.75)] ?? 0;
  const peaks: number[] = [];
  for (let i = 1; i < n - 1; i++) if (novelty[i] >= thr && novelty[i] >= novelty[i - 1] && novelty[i] >= novelty[i + 1]) peaks.push(i);
  const bounds: number[] = [0];
  for (const p of peaks.sort((x, y) => novelty[y] - novelty[x])) if (bounds.every((b) => Math.abs(b - p) >= minLen) && n - p >= minLen) bounds.push(p);
  bounds.sort((x, y) => x - y);
  const ranges = bounds.map((b, i) => ({ from: b, to: bounds[i + 1] ?? n }));
  // labels: sections whose mean vectors are alike share a label
  const mean = (r: { from: number; to: number }) => norm(vs[0].map((_, k) => vs.slice(r.from, r.to).reduce((s, v) => s + v[k], 0)));
  const means = ranges.map(mean);
  const similar = opts.similar ?? 0.9;
  const labels: number[] = [];
  means.forEach((m, i) => {
    let lab = -1;
    for (let j = 0; j < i && lab < 0; j++) if (m.reduce((s, x, k) => s + x * means[j][k], 0) >= similar) lab = labels[j];
    labels.push(lab >= 0 ? lab : Math.max(-1, ...labels) + 1);
  });
  return { starts, ssm, novelty, sections: ranges.map((r, i) => ({ ...r, label: labels[i] })) };
}
