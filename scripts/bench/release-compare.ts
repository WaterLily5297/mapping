/**
 * Run the AI post-processing of several releases on the SAME chart and audio, and compare the results.
 * Use it when charts "got worse" after an update: give it a raw V32 output (or any .osu/.osz) and the
 * song, and every release's postprocessAiMap runs on it with the same settings. No GPU or V32 needed.
 *
 *   npx tsx scripts/bench/release-compare.ts CHART.osu|CHART.osz SONG.mp3 \
 *     [--refs v1.12.0,v1.13.0,v1.14.0,HEAD] [--stars 7.3] [--out DIR] [--set sameAudioCounts=true]
 *
 * Each ref is checked out into a temporary git worktree (needs the tags: `git fetch --tags`), shares
 * this checkout's node_modules, and writes its chart to --out (default: ./release-compare-out).
 * The input chart is shown first as "input". Columns: notes, LN, rows, rows with 1/2/3/4+ notes,
 * star rating, bars that only loop, the longest loop, and the post-process steps that changed notes.
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { parseOsu, isLN, getKeys, type Beatmap } from '../../src/core/beatmap';
import { starRating } from '../../src/analysis/difficulty';
import { measureRepetition } from '../../src/automap/repetition';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const pos = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
if (pos.length < 2) {
  console.error('usage: npx tsx scripts/bench/release-compare.ts CHART.osu|CHART.osz SONG.mp3 [--refs a,b,c] [--stars X] [--out DIR] [--set key=value]');
  process.exit(1);
}
const [chartArg, audioArg] = pos.map((p) => resolve(p));
const refs = (opt('refs') ?? 'v1.12.0,v1.13.0,v1.14.0,HEAD').split(',').map((s) => s.trim()).filter(Boolean);
const outDir = resolve(opt('out') ?? 'release-compare-out');
mkdirSync(outDir, { recursive: true });
const extra: Record<string, unknown> = {};
for (let i = 0; i < argv.length; i++) if (argv[i] === '--set') {
  const [k, v] = argv[i + 1].split('=');
  extra[k] = v === 'true' ? true : v === 'false' ? false : Number.isFinite(Number(v)) ? Number(v) : v;
}

// the chart as plain .osu text (first .osu of an .osz)
let chartText: string;
if (chartArg.endsWith('.osz')) {
  const osu = Object.entries(unzipSync(readFileSync(chartArg))).find(([n]) => n.endsWith('.osu'));
  if (!osu) throw new Error(`${chartArg} has no .osu`);
  chartText = strFromU8(osu[1]);
} else chartText = readFileSync(chartArg, 'utf8');
const inputOsu = join(outDir, 'input.osu');
writeFileSync(inputOsu, chartText);

// written into each worktree: only uses APIs that every release since 1.10 has
const RUNNER = `
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseOsu, writeOsu, getKeys } from './src/core/beatmap';
import { postprocessAiMap } from './src/ai/postprocess';
import { analyzeAudioProfile } from './src/automap/audiofeatures';
import { starRating } from './src/analysis/difficulty';
const [osuPath, audioPath, outPath, stars, extraJson] = process.argv.slice(2);
const text = readFileSync(osuPath, 'utf8');
const m0 = parseOsu(text);
const red = m0.timingPoints.find((t) => t.uninherited && t.beatLength > 0);
if (!red) throw new Error('the chart has no red line');
const r = spawnSync('ffmpeg', ['-v', 'error', '-i', audioPath, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
if (r.status !== 0) throw new Error('ffmpeg failed: ' + r.stderr);
const b = r.stdout;
const pcm = new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)).slice();
const bpm = 60000 / red.beatLength;
const audioProfile = analyzeAudioProfile(pcm, 22050, { bpm, offset: red.time });
const p = postprocessAiMap(text, {
  keys: getKeys(m0), stars: Number(stars) || +starRating(m0).stars.toFixed(1),
  audioProfile, bpm, respectCeiling: true, seed: 1, ...JSON.parse(extraJson || '{}'),
});
writeFileSync(outPath, writeOsu(p.map));
const { map, ...rest } = p;
console.log('@@' + JSON.stringify(rest));
`;

interface Row { ref: string; map: Beatmap; steps: string }
const rows: Row[] = [{ ref: 'input', map: parseOsu(chartText), steps: '' }];
const repo = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim();
const tmp = mkdtempSync(join(tmpdir(), 'release-compare-'));
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
for (const ref of refs) {
  const wt = join(tmp, ref.replace(/[^\w.-]/g, '_'));
  const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '--detach', '-f', wt, ref], { encoding: 'utf8' });
  if (add.status !== 0) { console.error(`${ref}: git worktree add failed: ${add.stderr.trim()}`); continue; }
  try {
    if (!existsSync(join(wt, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'), 'junction');
    writeFileSync(join(wt, 'release-compare-runner.ts'), RUNNER);
    const out = join(outDir, `${ref.replace(/[^\w.-]/g, '_')}.osu`);
    const run = spawnSync(tsx, ['release-compare-runner.ts', inputOsu, audioArg, out, opt('stars') ?? '', JSON.stringify(extra)], { cwd: wt, encoding: 'utf8', maxBuffer: 1 << 26 });
    const line = run.stdout.split('\n').find((l) => l.startsWith('@@'));
    if (run.status !== 0 || !line) { console.error(`${ref}: failed\n${run.stderr.slice(-2000)}`); continue; }
    const res = JSON.parse(line.slice(2)) as { trace?: { step: string; status: string; changed: number }[]; [k: string]: unknown };
    const steps = res.trace
      ? res.trace.filter((t) => t.status === 'applied').map((t) => `${t.step} ${t.changed}`).join(', ')
      : Object.entries(res).filter(([k, v]) => typeof v === 'number' && v > 0 && k !== 'errors').map(([k, v]) => `${k} ${v}`).join(', ');
    rows.push({ ref, map: parseOsu(readFileSync(out, 'utf8')), steps });
  } finally {
    spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt]);
  }
}
rmSync(tmp, { recursive: true, force: true });

console.log(`\n${basename(chartArg)} · ${basename(audioArg)}${Object.keys(extra).length ? ` · ${JSON.stringify(extra)}` : ''}`);
console.log('ref'.padEnd(10), 'notes'.padStart(6), 'LN'.padStart(5), 'rows'.padStart(6), ' 1 / 2 / 3 / 4+'.padEnd(22), 'stars'.padStart(6), 'loopBars'.padStart(9), 'longest'.padStart(8), ' changed by');
for (const r of rows) {
  const red = r.map.timingPoints.find((t) => t.uninherited && t.beatLength > 0);
  const byTime = new Map<number, number>();
  for (const n of r.map.notes) byTime.set(n.time, (byTime.get(n.time) ?? 0) + 1);
  const h = [0, 0, 0, 0];
  for (const c of byTime.values()) h[Math.min(4, c) - 1]++;
  const keys = getKeys(r.map);
  const rep = red ? measureRepetition(r.map.notes, { keys, barMs: red.beatLength * Math.max(1, Math.round(red.meter || 4)), offset: red.time }) : undefined;
  console.log(
    r.ref.padEnd(10), String(r.map.notes.length).padStart(6), String(r.map.notes.filter(isLN).length).padStart(5), String(byTime.size).padStart(6),
    ` ${h.join(' / ')}`.padEnd(22), starRating(r.map).stars.toFixed(2).padStart(6),
    String(rep?.overRepeatBars ?? '-').padStart(9), String(rep?.longestLoopBars ?? '-').padStart(8), ` ${r.steps}`,
  );
}
console.log(`\ncharts written to ${outDir}`);
