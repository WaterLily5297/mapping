/**
 * Memory and runtime stress check for an installed maniamap command (desktop package or release).
 *
 *   node scripts/desktop/stress.mjs --cmd <maniamap launcher> [--minutes 6] [--work DIR]
 *       [--budgets scripts/desktop/stress-budgets.json] [--json OUT]
 *
 * Writes a long, dense synthetic stereo song (44.1 kHz, deterministic: tones, chords, holds and
 * noise bursts across the stereo field), then runs real workloads through the launcher, each in its
 * own process with a capped V8 heap (`--max-old-space-size`), so running out of memory fails loudly
 * instead of swapping. A preload probe (NODE_OPTIONS=--require) records each process's wall time
 * and peak resident memory (process.resourceUsage().maxRSS) at exit. ffmpeg child processes are
 * not counted.
 *
 * Every workload must exit 0, produce its output and stay within its budget (wall seconds and peak
 * RSS in MB, per OS, in stress-budgets.json). The editor workload starts the server, sends it 200
 * requests, quits it through its API and checks it exits.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, request } from 'node:http';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const cmd = opt('--cmd');
if (!cmd) { console.error('usage: stress.mjs --cmd <maniamap launcher> [--minutes 6] [--work DIR] [--json OUT]'); process.exit(1); }
const minutes = Number(opt('--minutes', '6'));
const work = resolve(opt('--work', join(process.env.RUNNER_TEMP ?? HERE, 'maniamap-stress')));
const budgets = JSON.parse(readFileSync(resolve(opt('--budgets', join(HERE, 'stress-budgets.json'))), 'utf8'));
const os = process.platform === 'win32' ? 'windows' : 'linux';
const WIN = os === 'windows';
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

// --- the probe: written at exit by every maniamap process ---------------------------------------
const probe = join(work, 'probe.cjs');
writeFileSync(probe, `
const t0 = Date.now();
process.on('exit', (code) => {
  const out = process.env.MANIAMAP_PROBE_OUT;
  if (!out) return;
  const u = process.resourceUsage();
  require('fs').writeFileSync(out, JSON.stringify({ code, wallMs: Date.now() - t0, maxRssMb: u.maxRSS / 1024, heapMb: process.memoryUsage().heapUsed / 1048576 }));
});
`);

// --- a long dense stereo song ---------------------------------------------------------------------
function writeSong(path, seconds) {
  const sr = 44100, n = Math.round(seconds * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const add = (t0, len, f, pan, amp, noise) => {
    const th = ((pan + 1) * Math.PI) / 4, gl = Math.cos(th), gr = Math.sin(th);
    const s0 = Math.round(t0 * sr), m = Math.round(len * sr), a = 0.003 * sr, rel = 0.03 * sr;
    for (let i = 0; i < m && s0 + i < n; i++) {
      const env = Math.min(1, i / a, (m - i) / rel) * (noise ? Math.exp(-i / (0.04 * sr)) : 1);
      const v = noise ? amp * env * (rnd() * 2 - 1)
        : amp * env * (Math.sin((2 * Math.PI * f * i) / sr) + 0.4 * Math.sin((4 * Math.PI * f * i) / sr) + 0.2 * Math.sin((6 * Math.PI * f * i) / sr));
      L[s0 + i] += gl * v; R[s0 + i] += gr * v;
    }
  };
  const beat = 60 / 174;
  for (let t = 0.2; t < seconds - 1; t += beat / 4) {
    // a busy 16th-note texture: drums every 16th, melody notes, chords on beats, holds every bar
    add(t, 0.08, 0, rnd() * 2 - 1, 0.12, true);
    if (rnd() < 0.7) add(t + (rnd() - 0.5) * 0.01, 0.06 + rnd() * 0.15, 220 * 2 ** (Math.floor(rnd() * 36) / 12), rnd() * 2 - 1, 0.08, false);
    if (Math.abs((t / beat) % 1) < 0.01) for (const k of [0, 4, 7]) add(t, 0.25, 110 * 2 ** ((k + Math.floor(rnd() * 12)) / 12), rnd() * 1.6 - 0.8, 0.05, false);
    if (Math.abs((t / (4 * beat)) % 1) < 0.01) add(t, 4 * beat * 0.9, 55 * 2 ** (Math.floor(rnd() * 12) / 12), 0, 0.1, false);
  }
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  const clip = (x) => Math.max(-32768, Math.min(32767, Math.round(x * 32767 * 0.8)));
  for (let i = 0; i < n; i++) { buf.writeInt16LE(clip(L[i]), 44 + i * 4); buf.writeInt16LE(clip(R[i]), 46 + i * 4); }
  writeFileSync(path, buf);
}

// --- running the command --------------------------------------------------------------------------
const q = (s) => (WIN && /[\s&()^]/.test(s) ? `"${s}"` : s);
function run(id, argv, heapMb, { background = false } = {}) {
  const probeOut = join(work, `${id}.probe.json`);
  // NODE_OPTIONS reads backslashes in quoted values as escapes: give it forward slashes (fine on Windows)
  const env = { ...process.env, MANIAMAP_PROBE_OUT: probeOut, NODE_OPTIONS: `--require "${probe.replace(/\\/g, '/')}" --max-old-space-size=${heapMb}` };
  // a .cmd launcher needs the shell on Windows
  const child = spawn(WIN ? q(cmd) : cmd, WIN ? argv.map(q) : argv, { env, shell: WIN, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const done = new Promise((ok) => child.on('close', (code) => {
    let p = null;
    try { p = JSON.parse(readFileSync(probeOut, 'utf8')); } catch { /* the process died before exit */ }
    ok({ code, probe: p, log });
  }));
  return background ? { child, done } : done;
}

const http = (method, port, path) => new Promise((ok, fail) => {
  const req = (method === 'GET' ? get : request)({ host: '127.0.0.1', port, path, method, headers: { 'x-maniamap': '1' }, timeout: 5000 }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => ok({ status: res.statusCode, body }));
  });
  req.on('error', fail);
  req.on('timeout', () => req.destroy(new Error('timeout')));
  if (method !== 'GET') req.end();
});
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const results = [];
const failures = [];
function check(id, r, outputs = []) {
  const b = budgets[id]?.[os];
  const row = { id, exit: r.code, wallS: r.probe ? r.probe.wallMs / 1000 : null, rssMb: r.probe ? Math.round(r.probe.maxRssMb) : null, budget: b ?? null, ok: true, notes: [] };
  if (r.code !== 0) row.notes.push(`exit ${r.code}`);
  if (!r.probe) row.notes.push('no probe report (crashed or killed?)');
  for (const o of outputs) if (!existsSync(o) || statSync(o).size === 0) row.notes.push(`missing output ${o}`);
  if (b && r.probe) {
    if (row.wallS > b.wallS) row.notes.push(`wall ${row.wallS.toFixed(1)} s > ${b.wallS} s`);
    if (row.rssMb > b.rssMb) row.notes.push(`peak RSS ${row.rssMb} MB > ${b.rssMb} MB`);
  }
  row.ok = row.notes.length === 0;
  if (!row.ok) { failures.push(`${id}: ${row.notes.join('; ')}`); console.log(r.log.split('\n').slice(-15).join('\n')); }
  results.push(row);
  console.log(`${row.ok ? 'ok  ' : 'FAIL'} ${id.padEnd(16)} ${row.wallS?.toFixed(2) ?? '?'} s  ${row.rssMb ?? '?'} MB${b ? `  (budget ${b.wallS} s, ${b.rssMb} MB)` : ''}${row.notes.length ? '  ' + row.notes.join('; ') : ''}`);
}

const song = join(work, 'stress-song.wav');
const t0 = Date.now();
writeSong(song, minutes * 60);
console.log(`wrote ${song} (${minutes} min, ${(statSync(song).size / 1048576).toFixed(0)} MB) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

const heap = budgets.heapMb ?? 1536;
check('version', await run('version', ['version'], heap));
check('doctor', await run('doctor', ['doctor'], heap));
const vibe7 = join(work, 'vibe7.osz'), trace = join(work, 'vibe7.trace.json');
check('vibe-7k', await run('vibe-7k', ['vibe', song, '--keys', '7', '-o', vibe7, '--trace', trace], heap), [vibe7, trace]);
const vibe18 = join(work, 'vibe18.osz');
check('vibe-18k-44k', await run('vibe-18k-44k', ['vibe', song, '--keys', '18', '--rate', '44100', '-o', vibe18], heap), [vibe18]);
const auto = join(work, 'auto7.osz');
check('automap-rules', await run('automap-rules', ['automap', song, '--engine', 'rules', '--keys', '7', '--stars', '4', '-o', auto], heap), [auto]);
check('feel', await run('feel', ['feel', auto], heap));
check('sr', await run('sr', ['sr', auto], heap));

// the editor: start, 200 requests, quit through the API, must exit
{
  const port = 4300 + Math.floor(Math.random() * 500);
  const ed = run('editor', ['editor', '--port', String(port), '--no-open'], heap, { background: true });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await http('GET', port, '/')).status === 200; } catch { await sleep(500); } }
  const lat = [];
  if (up) {
    for (let i = 0; i < 200; i++) {
      const s = performance.now();
      const r = await http('GET', port, i % 2 ? '/api/doctor' : '/');
      lat.push(performance.now() - s);
      if (r.status !== 200) { failures.push(`editor: request ${i} answered ${r.status}`); break; }
    }
    await http('POST', port, '/api/quit').catch(() => {});
  } else failures.push('editor: did not answer within 30 s');
  const timer = setTimeout(() => ed.child.kill(), 15000);
  const r = await ed.done;
  clearTimeout(timer);
  check('editor', r);
  lat.sort((a, b) => a - b);
  if (lat.length) {
    const p95 = lat[Math.floor(lat.length * 0.95)];
    console.log(`     editor requests: median ${lat[lat.length >> 1].toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
    results[results.length - 1].p95Ms = Math.round(p95 * 10) / 10;
  }
}

const md = [
  `## Desktop package stress check (${os}, ${minutes}-minute dense stereo song, heap cap ${heap} MB)`, '',
  '| workload | exit | wall | peak RSS | budget | result |', '|---|---:|---:|---:|---|---|',
  ...results.map((r) => `| ${r.id} | ${r.exit} | ${r.wallS?.toFixed(2) ?? '?'} s | ${r.rssMb ?? '?'} MB | ${r.budget ? `${r.budget.wallS} s, ${r.budget.rssMb} MB` : '-'} | ${r.ok ? 'ok' : r.notes.join('; ')} |`),
  '', failures.length ? `**${failures.length} failure(s)**` : 'All workloads passed.', '',
].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, md, { flag: 'a' });
const jsonOut = opt('--json');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ os, minutes, heapMb: heap, cmd, results, failures }, null, 2));
rmSync(song, { force: true });
if (failures.length) { console.error(`\n${failures.length} failure(s):\n  ${failures.join('\n  ')}`); process.exit(1); }
