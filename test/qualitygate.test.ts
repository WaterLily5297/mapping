/**
 * The multi-metric quality gate for LoRA datasets: decisions with reasons, fail-closed on missing
 * metrics, precomputed `feel --batch-csv` scores, and the dataset builder keeping or dropping whole
 * original charts (and their converted copies) without changing any note.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBeatmap, makeNote, sortNotes, writeOsu, parseOsu, type Beatmap, type Note } from '../src/core/beatmap';
import {
  chartMetrics, checkGate, gateActive, gateFromArgs, metricsCsvRow, parseMetricsCsv, chartKey, METRICS_CSV_HEADER, type ChartMetrics,
} from '../src/analysis/qualitygate';
import { buildDataset, type QualityDecision } from '../src/lora/dataset';

function chart(keys: number, rowCols: (i: number) => number[], step: number, version: string, rows = 200): Beatmap {
  const notes: Note[] = [];
  for (let i = 0; i < rows; i++) for (const c of rowCols(i)) notes.push(makeNote(1000 + i * step, c));
  const m = createBeatmap({ keys, bpm: 136, offset: 1000, title: 'Gate Song', artist: 'Tester', creator: 'mapper', version, audioFilename: 'audio.mp3' });
  m.notes = sortNotes(notes);
  return m;
}
const smooth = (keys = 4) => chart(keys, (i) => [[0, 2, 1, 3, 1, 2][i % 6] % keys], 110, 'Smooth');
const jacks = (keys = 4) => chart(keys, (i) => Array.from({ length: keys }, (_, c) => c).filter((c) => ((i >> 3) % 2 ? c < keys - 1 : c > 0)), 70, 'Jacks');

describe('quality gate decisions', () => {
  const good = chartMetrics(smooth()), bad = chartMetrics(jacks());

  it('scores read-only and separate a smooth chart from a punishing one', () => {
    const m = smooth(), before = writeOsu(m);
    chartMetrics(m);
    expect(writeOsu(m)).toBe(before);
    expect(good.feel).toBeGreaterThan(80);
    expect(bad.feel).toBeLessThan(20);
  });

  it('passes or fails each threshold with a reason', () => {
    expect(checkGate(good, { minFeel: 70, minAlign: 60 })).toEqual({ pass: true, reasons: [] });
    const r = checkGate(bad, { minFeel: 70, maxMsd: 30 });
    expect(r.pass).toBe(false);
    expect(r.reasons.some((x) => x.startsWith('feel'))).toBe(true);
    expect(r.reasons.some((x) => x.startsWith('MSD') && x.includes('>'))).toBe(true);
  });

  it('fails closed when a metric was not measured (sync without audio)', () => {
    expect(good.sync).toBeUndefined();
    expect(checkGate(good, { minSync: 50 })).toEqual({ pass: false, reasons: ['audio sync not measured'] });
    expect(checkGate(undefined, { minFeel: 1 }).reasons).toEqual(['feel not measured']);
  });

  it('is off unless a threshold is set', () => {
    expect(gateActive({})).toBe(false);
    expect(gateActive(gateFromArgs(() => undefined))).toBe(false);
    const g = gateFromArgs((k) => (k === 'min-kinematics' ? 75 : undefined));
    expect(g.minKinematics).toBe(75);
    expect(gateActive(g)).toBe(true);
  });
});

describe('feel --batch-csv rows', () => {
  it('round-trip through the CSV, names with commas, quotes and backslashes included', () => {
    const x: ChartMetrics = { keys: 7, notes: 812, xxySr: 4.21, msd: 19.5, dominantSkillset: 'stream', feel: 77.3, align: 81.2, band: 'Ranked-Grade', kinematics: 90.1, flow: 95, mod: 88.8, sync: 91.4, rankedSim: 63.5 };
    const names = ['Set A/Insane.osu', 'C:\\maps\\Set, B\\Hard "x".osu', 'Pack.osz:Expert.osu'];
    const text = [METRICS_CSV_HEADER, ...names.map((n) => metricsCsvRow(n, x)), metricsCsvRow('No sync.osu', { ...x, sync: undefined })].join('\n');
    const rows = parseMetricsCsv(text);
    for (const n of names) expect(rows.get(n)).toEqual(x);
    expect(rows.get('No sync.osu')!.sync).toBeUndefined();
    expect(() => parseMetricsCsv('a,b\n1,2')).toThrow(/feel --batch-csv/);
  });

  it('name charts the same way across tools', () => {
    expect(chartKey('/home/u/maps/123 Artist - Song/Hard.osu')).toBe('123 Artist - Song/Hard.osu');
    expect(chartKey('C:\\maps\\123 Artist - Song\\Hard.osu')).toBe('123 Artist - Song/Hard.osu');
    expect(chartKey('123 Artist - Song.osz:Hard.osu')).toBe('123 Artist - Song/Hard.osu');
  });
});

describe('lora-dataset with the quality gate', () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'mm-gate-'));
    const set = join(root, 'in', 'Gate Set');
    mkdirSync(set, { recursive: true });
    writeFileSync(join(set, 'audio.mp3'), new Uint8Array([1, 2, 3]));
    writeFileSync(join(set, 'Smooth.osu'), writeOsu(smooth()));
    writeFileSync(join(set, 'Jacks.osu'), writeOsu(jacks()));
    return { root, input: join(root, 'in'), out: join(root, 'out') };
  };

  it('keeps passing charts unchanged, drops the rest with reasons, and converts only what passed', () => {
    const { root, input, out } = setup();
    try {
      const decisions: QualityDecision[] = [];
      const entries = buildDataset({ inputs: [input], out, gate: { minFeel: 60 }, convertKeys: [7], decisions, autoTags: false });
      expect(Object.fromEntries(decisions.map((d) => [d.key, [d.pass, d.scoredFrom]]))).toEqual({ 'Gate Set/Smooth.osu': [true, 'computed'], 'Gate Set/Jacks.osu': [false, 'computed'] });
      expect(entries.map((e) => [e.Version, e.Source])).toEqual([['Smooth', 'original'], ['Smooth (7K)', 'convert 4K->7K']]);
      // the kept chart's notes are written as they were
      const dir = join(out, 'data', entries[0].BeatmapSetFolder);
      expect(parseOsu(readFileSync(join(dir, entries[0].BeatmapFile), 'utf8')).notes).toEqual(smooth().notes);
      const report = readFileSync(join(out, 'quality-report.csv'), 'utf8').trim().split('\n');
      expect(report[0]).toBe(`${METRICS_CSV_HEADER},decision,scored_from,reasons`);
      expect(report.find((l) => l.includes('Jacks'))).toMatch(/left out,computed,"feel \d+\.\d < 60"/);
      const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
      expect(manifest.quality).toMatchObject({ judged: 2, kept: 1, report: 'quality-report.csv', gate: { minFeel: 60 } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('uses precomputed scores from feel --batch-csv and scores the charts the CSV lacks', () => {
    const { root, input, out } = setup();
    try {
      // the CSV says Jacks is fine: the gate trusts the given scores for that chart
      const fake: ChartMetrics = { ...chartMetrics(smooth()), feel: 95 };
      const scores = new Map([[chartKey('/elsewhere/Gate Set/Jacks.osu'), fake]]);
      const decisions: QualityDecision[] = [];
      buildDataset({ inputs: [input], out, gate: { minFeel: 60 }, scores, decisions, autoTags: false });
      const byKey = Object.fromEntries(decisions.map((d) => [d.key, d]));
      expect(byKey['Gate Set/Jacks.osu']).toMatchObject({ pass: true, scoredFrom: 'csv' });
      expect(byKey['Gate Set/Smooth.osu']).toMatchObject({ pass: true, scoredFrom: 'computed' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('decodes the song only when the gate asks for sync, and a chart without it fails closed', () => {
    const { root, input, out } = setup();
    try {
      let decoded = 0;
      const decisions: QualityDecision[] = [];
      buildDataset({ inputs: [input], out, gate: { minFeel: 60 }, decodeAudio: () => { decoded++; return null; }, decisions, autoTags: false });
      expect(decoded).toBe(0);
      decisions.length = 0;
      const entries = buildDataset({ inputs: [input], out, gate: { minSync: 50 }, decodeAudio: () => { decoded++; return null; }, decisions, autoTags: false });
      expect(decoded).toBe(1);
      expect(entries).toEqual([]);
      expect(decisions.every((d) => !d.pass && d.reasons[0] === 'audio sync not measured')).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('without thresholds behaves as before: everything kept, no report', () => {
    const { root, input, out } = setup();
    try {
      const entries = buildDataset({ inputs: [input], out, autoTags: false });
      expect(entries.length).toBe(2);
      expect(existsSync(join(out, 'quality-report.csv'))).toBe(false);
      expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).quality).toBeUndefined();
      expect(readdirSync(join(out, 'data')).length).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
