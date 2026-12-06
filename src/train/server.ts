/**
 * Training GUI server side: the /api/train/* endpoints of `maniamap editor`.
 *
 * Jobs are the same commands a terminal would run: `maniamap lora-dataset`, `maniamap lora-train`
 * (the default V32 pipeline), and, as an optional extra, the V33 experiment's
 * experiments/v33/run_all.sh from a checkout the user names. One training job at a time; its
 * output is kept in memory (and V33 also writes its own logs into the work folder).
 * Node only.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { IS_WINDOWS, killTree } from '../paths';
import { EventChannel } from '../sse';
import { findAiInstall, listLoras, loraStoreDir } from '../ai/mapperatorinator';
import {
  confirmed, datasetPlan, loraPlan, parseDevHistory, summarizeQualityReport, v33Plan, V33_STEPS,
  type CommandPlan, type DatasetForm, type LoraForm, type V33Form, type V33WorkState,
} from './plan';

type Kind = 'dataset' | 'lora' | 'v33';
interface TrainJob {
  id: string; kind: Kind; state: 'running' | 'done' | 'error' | 'stopped';
  started: number; ended?: number; exit?: number | null; log: string[]; total: number;
  display: string; child?: ChildProcess; target?: string;
  /** each event carries the lines added since the previous one; the streams close when the process exits */
  events: EventChannel;
}
let job: TrainJob | null = null;
const MAX_LOG = 2000;

/** ~ and relative paths as a shell would read them (the GUI shows the resolved path) */
export function expandPath(p: string): string {
  const s = String(p ?? '').trim();
  if (!s) return s;
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(1));
  return resolve(s);
}

let gpuCache: boolean | null = null;
function hasGpu(): boolean {
  if (gpuCache === null) gpuCache = spawnSync('nvidia-smi', ['-L'], { stdio: 'ignore' }).status === 0;
  return gpuCache;
}

function pushLog(j: TrainJob, chunk: Buffer) {
  const before = j.total;
  // progress bars rewrite one line with \r: keep the latest state of each line
  for (const part of chunk.toString('utf8').split('\n')) {
    const line = part.split('\r').filter(Boolean).pop() ?? '';
    if (!line.trim()) continue;
    j.log.push(line.slice(0, 400));
    j.total++;
    if (j.log.length > MAX_LOG) j.log.shift();
  }
  if (j.total > before) j.events.publish('job', jobView(j, before));
}

function startProcess(kind: Kind, plan: CommandPlan, cmd: string, args: string[], cwd: string | undefined, env: Record<string, string>, target?: string): TrainJob {
  const j: TrainJob = { id: Math.random().toString(36).slice(2), kind, state: 'running', started: Date.now(), log: [], total: 0, display: plan.display, target, events: new EventChannel() };
  // its own process group, so Stop reaches python children too (Ctrl+C semantics)
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WINDOWS });
  j.child = child;
  j.log.push(`$ ${plan.display}`); j.total++;
  child.stdout?.on('data', (c: Buffer) => pushLog(j, c));
  child.stderr?.on('data', (c: Buffer) => pushLog(j, c));
  child.on('close', (code) => {
    j.exit = code; j.ended = Date.now();
    if (j.state === 'running') j.state = code === 0 ? 'done' : 'error';
    j.child = undefined;
    j.events.end('job', jobView(j, j.total));
  });
  child.on('error', (e) => {
    const before = j.total;
    j.log.push(String(e)); j.total++; j.state = 'error'; j.ended = Date.now();
    j.events.end('job', jobView(j, before));
  });
  console.log(`training job ${j.id} (${kind}) started from the app`);
  return j;
}

function stopJob(j: TrainJob) {
  if (j.state !== 'running' || !j.child) return;
  j.state = 'stopped';
  // SIGINT like Ctrl+C: lora-train keeps the latest checkpoint as a usable LoRA, run_all.sh resumes later
  if (!IS_WINDOWS && j.child.pid) {
    try { process.kill(-j.child.pid, 'SIGINT'); } catch { killTree(j.child, 'SIGINT'); }
    const pid = j.child.pid;
    setTimeout(() => { if (j.child && j.child.pid === pid) { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } } }, 30_000);
  } else killTree(j.child, 'SIGINT');
}

/** the CLI that is running this server (dist/cli.mjs, or src/cli.ts under tsx) */
function cliCommand(): { cmd: string; pre: string[] } {
  return { cmd: process.execPath, pre: [...process.execArgv, process.argv[1]] };
}

// ---------------------------------------------------------------- reading folders

function readJson(p: string): unknown {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; }
}
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

function inspectDataset(dir: string) {
  const manifest = readJson(join(dir, 'manifest.json')) as { beatmaps?: { BeatmapSetId?: number; Source?: string }[]; quality?: unknown; created?: string } | undefined;
  const beatmaps = manifest?.beatmaps ?? [];
  const keysOf = (b: unknown) => (b as { CircleSize?: number; Keys?: number }).Keys ?? (b as { CircleSize?: number }).CircleSize;
  const keyCounts: Record<string, number> = {};
  for (const b of beatmaps) { const k = keysOf(b); if (k !== undefined) keyCounts[String(k)] = (keyCounts[String(k)] ?? 0) + 1; }
  const sources: Record<string, number> = {};
  for (const b of beatmaps) { const s = b.Source ?? 'original'; sources[s] = (sources[s] ?? 0) + 1; }
  const qr = existsSync(join(dir, 'quality-report.csv')) ? summarizeQualityReport(readFileSync(join(dir, 'quality-report.csv'), 'utf8')) : null;
  return {
    exists: isDir(dir), manifest: !!manifest, created: manifest?.created, maps: beatmaps.length,
    songs: new Set(beatmaps.map((b) => b.BeatmapSetId)).size, keys: keyCounts, sources,
    metadata: existsSync(join(dir, 'metadata.parquet')), quality: qr,
  };
}

function inspectV33Repo(dir: string) {
  const script = join(dir, 'experiments', 'v33', 'run_all.sh');
  let branch: string | undefined, commit: string | undefined;
  if (existsSync(join(dir, '.git'))) {
    branch = spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || undefined;
    commit = spawnSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || undefined;
  }
  return { exists: isDir(dir), script: existsSync(script), branch, commit, runbook: existsSync(join(dir, 'experiments', 'v33', 'RUNBOOK.md')) };
}

function v33WorkState(w: string): V33WorkState {
  let done: string[] = [];
  try { done = readdirSync(join(w, '.done')); } catch { /* not started */ }
  const previous = readJson(join(w, 'settings.json')) as Record<string, unknown> | undefined;
  return { done, previous };
}

/** results of the V33 run in work folder w, as small summaries (no audio, no charts) */
export function v33Results(w: string) {
  const state = v33WorkState(w);
  const audit = readJson(join(w, 'audit', 'audit.json')) as Record<string, unknown> | undefined;
  const auditKeys = ['charts_found', 'admitted_first_scope', 'components_admitted', 'splits_admitted', 'exclusion_reasons', 'split_warnings', 'problems', 'multi_audio_sets', 'charts_with_window_over_2048_map_tokens', 'chord_file_order_ascending'];
  const tf: { name: string; failed: boolean; ce_full?: number; ce?: Record<string, number>; truncated?: number; windows?: number }[] = [];
  try {
    for (const f of readdirSync(join(w, 'tf')).filter((x) => x.endsWith('.json')).sort()) {
      const r = readJson(join(w, 'tf', f)) as Record<string, unknown> | undefined;
      tf.push({ name: f.replace(/\.json$/, ''), failed: !r || !!r.failed || !r.windows, ce_full: r?.ce_full as number, ce: r?.ce as Record<string, number>, truncated: r?.truncated_windows as number, windows: r?.windows as number });
    }
  } catch { /* not yet */ }
  const runs: { name: string; history: ReturnType<typeof parseDevHistory>; selection?: Record<string, unknown>; resources?: unknown }[] = [];
  try {
    for (const name of readdirSync(join(w, 'runs')).sort()) {
      const d = join(w, 'runs', name);
      if (!isDir(d)) continue;
      const hist = existsSync(join(d, 'dev_history.jsonl')) ? parseDevHistory(readFileSync(join(d, 'dev_history.jsonl'), 'utf8')) : { rows: [], broken: 0 };
      runs.push({ name, history: hist, selection: readJson(join(d, 'selection.json')) as Record<string, unknown> | undefined, resources: readJson(join(d, 'resources.json')) });
    }
  } catch { /* not yet */ }
  const gen: Record<string, unknown> = {};
  for (const split of ['dev', 'final']) {
    const m = readJson(join(w, `gen-${split}`, 'metrics.json')) as { summary?: unknown; songs?: unknown[] } | undefined;
    if (m) gen[split] = { summary: m.summary, songs: m.songs?.length ?? 0 };
  }
  return {
    exists: isDir(w), steps: V33_STEPS.map((s) => ({ ...s, done: state.done.includes(s.marker) })),
    otherMarkers: state.done.filter((d) => !V33_STEPS.some((s) => s.marker === d)),
    settings: state.previous,
    audit: audit ? Object.fromEntries(auditKeys.filter((k) => k in audit).map((k) => [k, audit[k]])) : undefined,
    tf, runs, gen,
    archive: existsSync(join(w, 'v33-results.tgz')) ? join(w, 'v33-results.tgz') : undefined,
    blindKit: isDir(join(w, 'blind-dev')),
  };
}

// ---------------------------------------------------------------- the endpoints

export interface TrainApiContext {
  readBody: (req: IncomingMessage) => Promise<string>;
  sendJson: (res: ServerResponse, code: number, body: unknown) => void;
  aiDir?: string;
  /** the app's own folder (a git checkout of the V33 branch may have experiments/v33 here) */
  appRoot: string;
}

function jobView(j: TrainJob, since = 0) {
  const first = j.total - j.log.length;
  const from = Math.max(since, first);
  return {
    id: j.id, kind: j.kind, state: j.state, exit: j.exit, display: j.display, target: j.target,
    seconds: Math.round(((j.ended ?? Date.now()) - j.started) / 1000),
    log: j.log.slice(from - first), next: j.total, dropped: since < first ? first - since : 0,
  };
}

/** handles /api/train/*; returns false for other paths */
export async function handleTrainApi(req: IncomingMessage, res: ServerResponse, path: string, ctx: TrainApiContext): Promise<boolean> {
  if (!path.startsWith('/api/train/')) return false;
  const url = new URL(req.url ?? '', 'http://x');
  const { sendJson } = ctx;

  if (path === '/api/train/status' && req.method === 'GET') {
    const ai = findAiInstall(ctx.aiDir);
    const appV33 = existsSync(join(ctx.appRoot, 'experiments', 'v33', 'run_all.sh'));
    sendJson(res, 200, {
      ai: { available: ai.available, problem: ai.problem, dir: ai.dir },
      gpu: hasGpu(), windows: IS_WINDOWS, home: homedir(),
      loraDir: loraStoreDir(), loras: listLoras().map((l) => ({ name: l.name, info: l.info })),
      defaults: { v33Repo: appV33 ? ctx.appRoot : join(homedir(), 'mapping'), v33Work: join(homedir(), 'v33') },
      job: job && jobView(job, job.total),
    });
    return true;
  }

  if (path === '/api/train/inspect' && req.method === 'GET') {
    const kind = url.searchParams.get('kind');
    const p = expandPath(url.searchParams.get('path') ?? '');
    if (!p) { sendJson(res, 400, { error: 'path is empty' }); return true; }
    if (kind === 'dataset') sendJson(res, 200, { path: p, ...inspectDataset(p) });
    else if (kind === 'repo') sendJson(res, 200, { path: p, ...inspectV33Repo(p) });
    else if (kind === 'work') sendJson(res, 200, { path: p, ...v33Results(p) });
    else if (kind === 'input') sendJson(res, 200, { path: p, exists: existsSync(p), dir: isDir(p) });
    else sendJson(res, 400, { error: 'kind must be dataset, repo, work or input' });
    return true;
  }

  const planFor = (kind: Kind, body: Record<string, unknown>): { plan: CommandPlan; run: () => TrainJob } | { error: string } => {
    if (kind === 'dataset') {
      const f = body.form as DatasetForm;
      const form: DatasetForm = { ...f, inputs: (f.inputs ?? []).map(expandPath), out: expandPath(f.out), scores: f.scores ? expandPath(f.scores) : f.scores };
      const plan = datasetPlan(form);
      for (const i of form.inputs) if (!existsSync(i)) plan.warnings.push({ level: 'confirm', field: 'inputs', message: `not found: ${i}` });
      if (existsSync(join(form.out, 'manifest.json'))) plan.warnings.push({ level: 'confirm', field: 'out', message: `${form.out} already holds a dataset; it will be rebuilt` });
      if (!form.dryRun) {
        const ai = findAiInstall(ctx.aiDir);
        if (!ai.available) plan.warnings.push({ level: 'confirm', message: `the AI engine is not set up (${ai.problem}); only a dry run can work` });
      }
      const cli = cliCommand();
      return { plan, run: () => startProcess('dataset', plan, cli.cmd, [...cli.pre, ...plan.args], undefined, {}, form.out) };
    }
    if (kind === 'lora') {
      const f = body.form as LoraForm;
      const form: LoraForm = { ...f, dataset: expandPath(f.dataset) };
      const plan = loraPlan(form, { hasGpu: hasGpu(), existingLoras: listLoras().map((l) => l.name) });
      if (form.dataset && !existsSync(join(form.dataset, 'metadata.parquet'))) plan.warnings.push({ level: 'confirm', field: 'dataset', message: `${form.dataset} has no metadata.parquet (make the dataset first, not as a dry run)` });
      const ai = findAiInstall(ctx.aiDir);
      if (!ai.available) plan.warnings.push({ level: 'confirm', message: `the AI engine is not set up: ${ai.problem}` });
      const cli = cliCommand();
      return { plan, run: () => startProcess('lora', plan, cli.cmd, [...cli.pre, ...plan.args], undefined, {}, String(form.name ?? '')) };
    }
    const f = body.form as V33Form;
    const form: V33Form = { ...f, repo: expandPath(f.repo), dataset: expandPath(f.dataset), work: expandPath(f.work) };
    const settings = { ...(form.settings ?? {}) };
    for (const k of ['PY', 'MAI', 'LAYOUTS'] as const) if (settings[k]) settings[k] = expandPath(settings[k]!);
    form.settings = settings;
    const plan = v33Plan(form, v33WorkState(form.work), { windows: IS_WINDOWS });
    if (form.repo && !existsSync(join(form.repo, 'experiments', 'v33', 'run_all.sh'))) plan.warnings.push({ level: 'confirm', field: 'repo', message: `${form.repo} has no experiments/v33/run_all.sh (clone the v33 branch there)` });
    if (form.dataset && !existsSync(join(form.dataset, 'manifest.json'))) plan.warnings.push({ level: 'confirm', field: 'dataset', message: `${form.dataset} is not a maniamap dataset (no manifest.json)` });
    return { plan, run: () => startProcess('v33', plan, 'bash', plan.args, form.repo, plan.env, form.work) };
  };

  const pm = /^\/api\/train\/(dataset|lora|v33)\/(plan|start)$/.exec(path);
  if (pm && req.method === 'POST') {
    const body = JSON.parse(await ctx.readBody(req) || '{}');
    const r = planFor(pm[1] as Kind, body);
    if ('error' in r) { sendJson(res, 400, r); return true; }
    if (pm[2] === 'plan') { sendJson(res, 200, { display: r.plan.display, warnings: r.plan.warnings }); return true; }
    if (job?.state === 'running') { sendJson(res, 409, { error: `a ${job.kind} job is already running; stop it first`, job: jobView(job, job.total) }); return true; }
    if (!confirmed(r.plan.warnings, body.acknowledged)) { sendJson(res, 412, { error: 'confirm the warnings first', display: r.plan.display, warnings: r.plan.warnings }); return true; }
    job = r.run();
    sendJson(res, 200, jobView(job));
    return true;
  }

  const jm = /^\/api\/train\/jobs\/(\w+)(\/stop|\/events)?$/.exec(path);
  if (jm) {
    if (!job || job.id !== jm[1]) { sendJson(res, 404, { error: 'no such job' }); return true; }
    if (jm[2] === '/stop' && req.method === 'POST') {
      stopJob(job);
      job.events.publish('job', jobView(job, job.total));
      sendJson(res, 200, jobView(job, job.total));
      return true;
    }
    // the backlog from ?since= first, then every new line as it is written, until the process exits
    if (jm[2] === '/events' && req.method === 'GET') {
      job.events.subscribe(req, res, { event: 'job', data: jobView(job, Number(url.searchParams.get('since') ?? 0)) });
      return true;
    }
    sendJson(res, 200, jobView(job, Number(url.searchParams.get('since') ?? 0)));
    return true;
  }
  sendJson(res, 404, { error: 'unknown endpoint' });
  return true;
}
