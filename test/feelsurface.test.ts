/**
 * Read-only Feel-Scoring surfaces (Editor, Generate report, CLI generators) and the leak-free
 * grouping used by scripts/bench/train-feel-model.ts.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, writeOsu, type Beatmap, type Note } from '../src/core/beatmap';
import { scoreFeel, DEFAULT_FEEL_PARAMS } from '../src/analysis/feel';
import { feelSummary, feelBand, feelColor, feelLine } from '../src/analysis/feelsummary';
import { leakFreeGroups, heldOutGroups, splitLeaks, replayWindows, spearman, hashStr } from '../src/analysis/feelsplit';
import { report } from '../src/ui/report';
import type { NoteResult } from '../src/tools/judge';

const root = join(__dirname, '..');

function stream(keys: number, rows = 120, step = 90, jacky = false): Beatmap {
  const notes: Note[] = [];
  for (let i = 0; i < rows; i++) notes.push(makeNote(500 + i * step, jacky ? (i >> 2) % keys : i % keys));
  const m = createBeatmap({ keys, bpm: 170, offset: 500, title: `s${keys}`, creator: 'tester' });
  m.notes = sortNotes(notes);
  return m;
}

describe('read-only feel summary', () => {
  it('matches scoreFeel and leaves the chart untouched', () => {
    for (const K of [4, 7, 10]) {
      const m = stream(K);
      const before = writeOsu(m);
      const s = feelSummary(m);
      expect(writeOsu(m)).toBe(before);
      expect(s.readOnly).toBe(true);
      expect(s.score).toBe(scoreFeel(m).score);
      expect(s.keys).toBe(K);
      expect(s.band).toBe(feelBand(s.score));
      expect(s.windows.length).toBeGreaterThan(0);
      expect(s.hotspots.length).toBeLessThanOrEqual(8);
      expect(s.model.seed).toBe(DEFAULT_FEEL_PARAMS.provenance.seed);
      expect(feelLine(s)).toContain('read-only');
    }
  });

  it('bands and colours are total over any input', () => {
    expect(feelBand(90)).toBe('smooth');
    expect(feelBand(60)).toBe('fair');
    expect(feelBand(40)).toBe('awkward');
    expect(feelBand(10)).toBe('rough');
    expect(feelBand(NaN)).toBe('fair');
    for (const v of [-5, 0, 25, 50, 75, 100, 140, NaN]) expect(feelColor(v)).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(feelColor(100)).toBe('rgb(143,214,164)');
    expect(feelColor(0)).toBe('rgb(241,108,108)');
  });

  it('the Generate report carries the feel summary of exactly the chart it reports', () => {
    const m = stream(7, 160, 80, true);
    const before = writeOsu(m);
    const r = report(m);
    expect(r.osu).toBe(before);
    expect(r.feel.score).toBe(feelSummary(m).score);
    expect(r.feel.readOnly).toBe(true);
    // an empty chart still reports (neutral score, nothing to point at)
    const empty = createBeatmap({ keys: 4, bpm: 120, offset: 0 });
    expect(report(empty).feel.hotspots).toEqual([]);
  });

  it('no generator or Strict Vibe module imports the feel model (display only, never picks notes)', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!p.endsWith('.ts')) continue;
        if (/from\s+['"][^'"]*analysis\/feel/.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    for (const d of ['src/automap', 'src/ai', 'src/vibe']) walk(join(root, d));
    expect(offenders).toEqual([]);
  });
});

describe('leak-free song / recording / mapper grouping', () => {
  it('unions charts transitively over shared song, recording or mapper', () => {
    const g = leakFreeGroups([
      { song: 'A::One', recording: 'set:1', mapper: 'alice' },
      { song: 'B::Two', recording: 'set:2', mapper: 'Alice ' }, // same mapper (normalized)
      { song: 'c::three', recording: 'set:3', mapper: 'bob' },
      { song: 'C::Three', recording: 'set:4', mapper: 'carol' }, // same song as #2 (case)
      { song: 'D::Four', recording: 'set:3', mapper: 'dave' }, // same recording as #2
      { song: 'E::Five', recording: 'set:5', mapper: 'erin' },
      { group: 'ref-song-0-alt' },
    ]);
    expect(g[0]).toBe(g[1]);
    expect(g[2]).toBe(g[3]);
    expect(g[2]).toBe(g[4]);
    expect(g[0]).not.toBe(g[2]);
    expect(new Set([g[0], g[2], g[5]]).size).toBe(3);
    expect(g[6]).toBe('ref-song-0-alt');
    // ids do not depend on input order
    const rev = leakFreeGroups([
      { song: 'B::Two', recording: 'set:2', mapper: 'alice' },
      { song: 'A::One', recording: 'set:1', mapper: 'alice' },
    ]);
    expect(rev[0]).toBe(rev[1]);
    expect(rev[0]).toBe(g[0]);
  });

  it('"unknown" mapper does not merge unrelated charts', () => {
    const g = leakFreeGroups([{ song: 'x', mapper: 'unknown' }, { song: 'y', mapper: 'unknown' }]);
    expect(g[0]).not.toBe(g[1]);
  });

  it('every split of leak-free groups has no shared identity key; a bad split is caught', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ song: `s${i % 20}`, recording: `r${i}`, mapper: `m${i % 7 === 0 ? 'x' : i}` }));
    const groups = leakFreeGroups(items);
    for (const seed of [1, 2, 42, 99]) {
      const val = heldOutGroups(groups, seed);
      expect(splitLeaks(items, groups.map((g) => val.has(g)))).toEqual([]);
    }
    // splitting by chart instead of by group leaks songs
    expect(splitLeaks(items, items.map((_, i) => i % 2 === 0)).length).toBeGreaterThan(0);
  });

  it('keeps the split rule the shipped parameters were trained with', () => {
    const groups = Array.from({ length: 30 }, (_, i) => `ref-song-${i % 5}-${['a', 'b', 'c', 'd', 'e', 'f'][Math.floor(i / 5)]}`);
    const val = heldOutGroups(groups, 42);
    expect([...val].sort()).toEqual(groups.filter((g) => hashStr(`42:${g}`) % 5 === 0).sort());
    expect(heldOutGroups(['a', 'b'], 7).size).toBeGreaterThan(0);
  });
});

describe('replay windows and rank correlation', () => {
  it('per-window accuracy from judged results', () => {
    const res: NoteResult[] = [];
    for (let i = 0; i < 40; i++) res.push({ time: i * 100, lane: 0, error: 0, judgement: 'MAX' });
    for (let i = 0; i < 40; i++) res.push({ time: 8000 + i * 100, lane: 0, error: i % 2 ? null : 0, judgement: i % 2 ? 'miss' : 'MAX' });
    const w = replayWindows(res, 8000, 24);
    expect(w).toHaveLength(2);
    expect(w[0].accuracy).toBe(1);
    expect(w[1].accuracy).toBeCloseTo(0.5);
    expect(w[1].misses).toBe(20);
    expect(replayWindows([], 8000)).toEqual([]);
  });

  it('spearman handles ties and degenerate input', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1);
    expect(spearman([1, 1, 1], [1, 2, 3])).toBe(0);
    expect(spearman([1, 2], [1, 2])).toBe(0);
  });
});

describe('training script with charts and replays (synthetic inputs, pipeline check only)', () => {
  it('groups by song/recording/mapper, matches replays by MD5 and reports per key family', () => {
    const dir = mkdtempSync(join(tmpdir(), 'feel-train-'));
    try {
      const charts = join(dir, 'charts'), osr = join(dir, 'osr');
      mkdirSync(charts, { recursive: true });
      mkdirSync(osr, { recursive: true });
      // LZMA compressor for writing test replays (the app only ships the decoder)
      const holder: Record<string, unknown> = {};
      new Function(readFileSync(join(root, 'node_modules/lzma/src/lzma-c-min.js'), 'utf8')).call(holder);
      const LZ = holder.LZMA as { compress(s: string, mode: number): number[] };
      const enc = new TextEncoder();
      const str = (x: string) => { const b = enc.encode(x); return [0x0b, b.length, ...b]; };
      const i16 = (v: number) => [v & 255, v >> 8];
      const i32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
      const mappers = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gina', 'hal'];
      let n = 0;
      for (let s = 0; s < 10; s++) {
        for (const K of [4, 7]) {
          const m = stream(K, 220, 85 + s, s % 3 === 0);
          m.metadata.set('Title', `song${s}`);
          m.metadata.set('Creator', mappers[(s * 3 + K) % mappers.length]);
          const text = writeOsu(m);
          const file = join(charts, `c${n}.osu`);
          writeFileSync(file, text);
          const md5 = createHash('md5').update(readFileSync(file)).digest('hex');
          // a replay: on time in the first half, late in the second
          const half = m.notes[m.notes.length >> 1].time;
          const ev = m.notes.flatMap((x) => { const t = x.time + (x.time > half ? 60 : 2); return [[t, 1 << x.column], [t + 25, 0]] as [number, number][]; }).sort((a, b) => a[0] - b[0]);
          let t = 0;
          const frames = ['0|0|0|0', ...ev.map(([tm, bits]) => { const f = `${tm - t}|${bits}|0|0`; t = tm; return f; }), '-12345|0|0|0'];
          const comp = LZ.compress(frames.join(','), 1);
          const bytes = Uint8Array.from([3, ...i32(20240101), ...str(md5), ...str('synthetic'), ...str('h'), ...i16(0), ...i16(0), ...i16(0), ...i16(0), ...i16(0), ...i16(0), ...i32(0), ...i16(0), 1, ...i32(0), 0, ...new Array(8).fill(0), ...i32(comp.length), ...comp.map((b) => b & 255), ...new Array(8).fill(0)]);
          writeFileSync(join(osr, `c${n}.osr`), bytes);
          n++;
        }
      }
      const out = execFileSync(process.execPath, [
        join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/bench/train-feel-model.ts',
        '--out', join(dir, 'p.json'), '--charts', charts, '--osr', osr, '--no-builtin', '--epochs', '60',
      ], { cwd: root, encoding: 'utf8' });
      const r = JSON.parse(out);
      expect(r.sources.external).toBe(20);
      expect(r.groups.leaks).toBe(0);
      expect(r.groups.total).toBeLessThan(20); // shared mappers merge songs into fewer groups
      expect(r.replayValidation.files.matched).toBe(20);
      expect(r.replayValidation.files.unmatched).toBe(0);
      expect(r.sources.replaySegs).toBeGreaterThan(0);
      const p = JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8'));
      expect(p.provenance.method).toContain('random-init');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
