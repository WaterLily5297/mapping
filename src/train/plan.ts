/**
 * Training GUI: turn the Train tab's forms into the exact commands that the CLI and the V33
 * runbook already use, plus warnings. Nothing here changes a value the user set: a value that
 * looks wrong gets a warning, and an empty field means "the command's own default" (shown as a
 * placeholder in the form). Pure functions, shared by the server (src/train/server.ts) and tests.
 */

export interface Warning {
  /** 'confirm' warnings must be acknowledged before the job starts; the values are still passed as set */
  level: 'info' | 'warn' | 'confirm';
  field?: string;
  message: string;
}

export interface CommandPlan {
  /** arguments after the maniamap CLI entry (dataset / lora jobs), or the script for V33 */
  args: string[];
  /** extra environment variables (V33 only) */
  env: Record<string, string>;
  warnings: Warning[];
  /** the same command as one line, so the user can copy it into a terminal */
  display: string;
}

const isBlank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
const str = (v: unknown) => String(v).trim();
const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function numberField(warnings: Warning[], field: string, v: unknown, opts: { int?: boolean; min?: number; max?: number; label?: string } = {}): string | null {
  if (isBlank(v)) return null;
  const s = str(v);
  const n = Number(s);
  const label = opts.label ?? field;
  if (!Number.isFinite(n)) { warnings.push({ level: 'confirm', field, message: `${label}: "${s}" is not a number; it is passed as typed and the command will probably reject it` }); return s; }
  if (opts.int && !Number.isInteger(n)) warnings.push({ level: 'warn', field, message: `${label}: ${s} is not a whole number` });
  if (opts.min !== undefined && n < opts.min) warnings.push({ level: 'confirm', field, message: `${label}: ${s} is below ${opts.min}` });
  if (opts.max !== undefined && n > opts.max) warnings.push({ level: 'warn', field, message: `${label}: ${s} is above the usual maximum ${opts.max}` });
  return s;
}

function keyList(warnings: Warning[], field: string, v: unknown): string | null {
  if (isBlank(v)) return null;
  const s = str(v).replace(/\s+/g, '');
  const parts = s.split(',').filter(Boolean);
  if (!parts.length || parts.some((p) => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 18)) {
    warnings.push({ level: 'confirm', field, message: `${field}: "${s}" should be key counts 1-18 separated by commas (e.g. 4,7)` });
  }
  return s;
}

// ---------------------------------------------------------------- dataset (maniamap lora-dataset)

export const GATE_FIELDS = ['min-feel', 'min-align', 'min-kinematics', 'min-flow', 'min-mod', 'min-sync', 'min-ranked-sim', 'min-msd', 'max-msd'] as const;
export type GateField = typeof GATE_FIELDS[number];

export interface DatasetForm {
  inputs: string[];
  out: string;
  keys?: string;
  tags?: string;
  noAutoTags?: boolean;
  year?: string | number;
  convertKeys?: string;
  lnAug?: string[];
  gate?: Partial<Record<GateField, string | number>>;
  scores?: string;
  dryRun?: boolean;
}

export function datasetPlan(f: DatasetForm): CommandPlan {
  const w: Warning[] = [];
  const inputs = (f.inputs ?? []).map((x) => x.trim()).filter(Boolean);
  if (!inputs.length) w.push({ level: 'confirm', field: 'inputs', message: 'no maps or folders given' });
  if (isBlank(f.out)) w.push({ level: 'confirm', field: 'out', message: 'no output folder given' });
  const args = ['lora-dataset', ...inputs, '-o', str(f.out ?? '')];
  const keys = keyList(w, 'keys', f.keys);
  if (keys) args.push('--keys', keys);
  if (!isBlank(f.tags)) args.push('--tags', str(f.tags));
  if (f.noAutoTags) { args.push('--no-auto-tags'); w.push({ level: 'info', field: 'noAutoTags', message: 'style tags off: the LoRA will not learn which patterns go with which tag' }); }
  const year = numberField(w, 'year', f.year, { int: true, min: 2007, max: 2030 });
  if (year) args.push('--year', year);
  const ck = keyList(w, 'convertKeys', f.convertKeys);
  if (ck) { args.push('--convert-keys', ck); w.push({ level: 'info', field: 'convertKeys', message: 'converted copies are made by maniamap, not by humans; keep them out of evaluation data' }); }
  const ln = (f.lnAug ?? []).filter((x) => x === 'hybrid' || x === 'full');
  if (ln.length) args.push('--ln-aug', ln.join(','));
  for (const g of GATE_FIELDS) {
    const v = numberField(w, g, f.gate?.[g]);
    if (v !== null) args.push(`--${g}`, v);
  }
  if (!isBlank(f.gate?.['min-msd']) && !isBlank(f.gate?.['max-msd']) && Number(f.gate!['min-msd']) > Number(f.gate!['max-msd'])) {
    w.push({ level: 'confirm', field: 'max-msd', message: 'min-msd is above max-msd: no chart can pass' });
  }
  if (!isBlank(f.scores)) args.push('--scores', str(f.scores));
  if (f.dryRun) args.push('--dry-run');
  return { args, env: {}, warnings: w, display: 'maniamap ' + args.map(shq).join(' ') };
}

// ---------------------------------------------------------------- style LoRA (maniamap lora-train)

export interface LoraForm {
  dataset: string;
  name: string;
  preset?: '' | 'cpu' | 'gpu';
  steps?: string | number;
  batch?: string | number;
  gradAcc?: string | number;
  rank?: string | number;
  lr?: string | number;
  saveEvery?: string | number;
  precision?: '' | 'auto' | 'bf16' | 'fp16' | 'no';
  resume?: boolean;
}

/** the presets of `maniamap lora-train` (cli.ts), shown as placeholders */
export const LORA_PRESETS = {
  cpu: { steps: 300, batch: 1, gradAcc: 4, rank: 16 },
  gpu: { steps: 300, batch: 4, gradAcc: 8, rank: 64 },
} as const;

export function loraPlan(f: LoraForm, ctx: { hasGpu: boolean; existingLoras: string[] }): CommandPlan {
  const w: Warning[] = [];
  if (isBlank(f.dataset)) w.push({ level: 'confirm', field: 'dataset', message: 'no dataset folder given' });
  const name = str(f.name ?? '');
  if (!/^[\w.-]+$/.test(name)) w.push({ level: 'confirm', field: 'name', message: 'the name may use letters, digits, . _ - only' });
  if (ctx.existingLoras.includes(name) && !f.resume) w.push({ level: 'confirm', field: 'name', message: `a LoRA named "${name}" already exists and will be replaced (tick Resume to continue it instead)` });
  if (f.resume && !ctx.existingLoras.includes(name)) w.push({ level: 'warn', field: 'resume', message: `Resume is ticked but no LoRA "${name}" is installed yet; the trainer resumes only from its own checkpoints` });
  const args = ['lora-train', str(f.dataset ?? ''), '--name', name];
  if (f.preset) args.push('--preset', f.preset);
  const preset = f.preset || (ctx.hasGpu ? 'gpu' : 'cpu');
  if (preset === 'gpu' && !ctx.hasGpu) w.push({ level: 'confirm', field: 'preset', message: 'GPU preset chosen but no NVIDIA GPU was found (nvidia-smi)' });
  const steps = numberField(w, 'steps', f.steps, { int: true, min: 1, max: 5000 });
  const batch = numberField(w, 'batch', f.batch, { int: true, min: 1, max: 64 });
  const ga = numberField(w, 'gradAcc', f.gradAcc, { int: true, min: 1, max: 256, label: 'grad-acc' });
  const rank = numberField(w, 'rank', f.rank, { int: true, min: 1, max: 512 });
  const lr = numberField(w, 'lr', f.lr, { min: 0 });
  const se = numberField(w, 'saveEvery', f.saveEvery, { int: true, min: 1, label: 'save-every' });
  if (steps) args.push('--steps', steps);
  if (batch) args.push('--batch', batch);
  if (ga) args.push('--grad-acc', ga);
  if (rank) args.push('--rank', rank);
  if (lr) { args.push('--lr', lr); if (Number(lr) > 1e-2) w.push({ level: 'warn', field: 'lr', message: `lr ${lr} is very high for LoRA (the trainer's default is 4e-4)` }); }
  if (se) args.push('--save-every', se);
  if (f.precision) args.push('--precision', f.precision);
  if (f.resume) args.push('--resume');
  if (preset === 'cpu' && batch && Number(batch) > 1) w.push({ level: 'warn', field: 'batch', message: 'batch > 1 on CPU needs a lot of RAM (batch 4 did not fit in 15 GB)' });
  if (se && steps && Number(se) > Number(steps)) w.push({ level: 'warn', field: 'saveEvery', message: 'save-every is larger than steps: only the final LoRA is saved' });
  return { args, env: {}, warnings: w, display: 'maniamap ' + args.map(shq).join(' ') };
}

// ---------------------------------------------------------------- V33 experiment (experiments/v33/run_all.sh)

/** run_all.sh settings, by environment variable, with the script's own defaults (for placeholders) */
export const V33_SETTINGS = {
  STEPS: '300', MAX_MINUTES: '120', EVAL_EVERY: '50', REGRESSION_LIMIT: '0.05', KEYS: '4,7', PER_KEYS: '8', SEEDS: '1,2,3',
  BATCH: '4', GRAD_ACC: '8', PRECISION: 'bf16', ARRANGER_STEPS: '3000', ARRANGER_ABLATION: '1', PY: '', MAI: '', LAYOUTS: '',
} as const;
export type V33Setting = keyof typeof V33_SETTINGS;

/** the step markers run_all.sh leaves in $W/.done, in order, with a label */
export const V33_STEPS: { marker: string; label: string }[] = [
  { marker: 'env', label: '0 · environment, pinned upstream, software tests' },
  { marker: 'base', label: '1 · pinned V32 weights' },
  { marker: 'audit', label: '2 · audit and split' },
  { marker: 'tf', label: '3 · V32 teacher-forcing diagnostics' },
  { marker: 'pilot', label: '4 · pilot (10 steps)' },
  { marker: 'arm-full-all', label: '5 · arm full-all' },
  { marker: 'arm-full-dec', label: '5 · arm full-dec' },
  { marker: 'arm-arr-dec', label: '5 · arm arr-dec' },
  { marker: 'arranger-arranger', label: '5b · V33 arranger (init V32)' },
  { marker: 'arranger-arranger-randinit', label: '5b · arranger ablation (random init)' },
  { marker: 'gen-dev', label: '6 · generation comparison on dev' },
  { marker: 'gen-final', label: '6 · held-out final comparison (FINAL=1, once)' },
];

export interface V33Form {
  repo: string;
  dataset: string;
  work: string;
  settings?: Partial<Record<V33Setting, string>>;
  final?: boolean;
  tiny?: boolean;
}

/** what is already in the work folder (read by the server) */
export interface V33WorkState {
  done: string[];
  /** $W/settings.json from the previous run, if any */
  previous?: Record<string, unknown>;
}

export function v33Plan(f: V33Form, state: V33WorkState, ctx: { windows: boolean }): CommandPlan {
  const w: Warning[] = [];
  if (isBlank(f.repo)) w.push({ level: 'confirm', field: 'repo', message: 'no V33 checkout given (a clone of the v33 branch with experiments/v33/run_all.sh)' });
  if (isBlank(f.dataset)) w.push({ level: 'confirm', field: 'dataset', message: 'no dataset given (make one in the Dataset panel)' });
  if (isBlank(f.work)) w.push({ level: 'confirm', field: 'work', message: 'no work folder given' });
  if (ctx.windows) w.push({ level: 'confirm', message: 'run_all.sh is a bash script for Linux; on Windows it needs WSL or Git Bash and an NVIDIA GPU visible there' });
  const env: Record<string, string> = { DATASET: str(f.dataset ?? ''), W: str(f.work ?? '') };
  const s = f.settings ?? {};
  for (const k of Object.keys(V33_SETTINGS) as V33Setting[]) {
    const v = s[k];
    if (!isBlank(v)) env[k] = str(v);
  }
  // shape checks (warnings only)
  for (const k of ['STEPS', 'MAX_MINUTES', 'EVAL_EVERY', 'PER_KEYS', 'BATCH', 'GRAD_ACC', 'ARRANGER_STEPS'] as const) {
    numberField(w, k, s[k], { int: true, min: 1 });
  }
  numberField(w, 'REGRESSION_LIMIT', s.REGRESSION_LIMIT, { min: 0, max: 1 });
  keyList(w, 'KEYS', s.KEYS);
  if (!isBlank(s.PRECISION) && !['bf16', 'fp16', 'no'].includes(str(s.PRECISION))) w.push({ level: 'confirm', field: 'PRECISION', message: 'PRECISION is usually bf16, fp16 or no' });
  if (!isBlank(s.ARRANGER_ABLATION) && !['0', '1'].includes(str(s.ARRANGER_ABLATION))) w.push({ level: 'warn', field: 'ARRANGER_ABLATION', message: 'ARRANGER_ABLATION is 1 (run the random-init ablation) or 0' });
  if (!isBlank(s.SEEDS) && !/^\d+(,\d+)*$/.test(str(s.SEEDS).replace(/\s+/g, ''))) w.push({ level: 'confirm', field: 'SEEDS', message: 'SEEDS should be whole numbers separated by commas' });
  if (!isBlank(s.EVAL_EVERY) && !isBlank(s.STEPS) && Number(s.EVAL_EVERY) > Number(s.STEPS)) w.push({ level: 'warn', field: 'EVAL_EVERY', message: 'EVAL_EVERY is larger than STEPS: only step 0 is evaluated, so selection can only pick untrained V32' });

  // the fixed choices of the experiment (HANDOFF.md rules): warn, never change them
  const prev = state.previous ?? {};
  const effective = (k: V33Setting) => (isBlank(s[k]) ? V33_SETTINGS[k] : str(s[k]));
  const devSeen = state.done.some((d) => d.startsWith('arm-') || d.startsWith('arranger-') || d === 'gen-dev');
  if (prev.regression_limit !== undefined && Number(prev.regression_limit) !== Number(effective('REGRESSION_LIMIT'))) {
    w.push({
      level: 'confirm', field: 'REGRESSION_LIMIT',
      message: `REGRESSION_LIMIT ${effective('REGRESSION_LIMIT')} differs from the ${prev.regression_limit} this work folder was started with.${devSeen ? ' Dev results already exist: the experiment rules say not to change it after seeing them.' : ''}`,
    });
  }
  const changed: string[] = [];
  const pairs: [string, V33Setting][] = [['steps', 'STEPS'], ['max_minutes', 'MAX_MINUTES'], ['eval_every', 'EVAL_EVERY'], ['keys', 'KEYS'], ['per_keys', 'PER_KEYS'], ['seeds', 'SEEDS'], ['batch', 'BATCH'], ['grad_acc', 'GRAD_ACC'], ['precision', 'PRECISION']];
  for (const [pk, k] of pairs) {
    if (prev[pk] === undefined) continue;
    if (String(prev[pk]).replace(/\s+/g, '') !== effective(k).replace(/\s+/g, '')) changed.push(`${k} ${prev[pk]} -> ${effective(k)}`);
  }
  if (changed.length && devSeen) {
    w.push({ level: 'confirm', message: `settings differ from the previous run in this work folder (${changed.join(', ')}). Finished steps are skipped, and an interrupted training arm refuses a changed setup; every arm should use the same settings.` });
  } else if (changed.length) {
    w.push({ level: 'warn', message: `settings differ from the previous run in this work folder: ${changed.join(', ')}` });
  }
  if (prev.dataset !== undefined && str(f.dataset ?? '') && String(prev.dataset) !== str(f.dataset) && state.done.includes('audit')) {
    w.push({ level: 'confirm', field: 'dataset', message: `this work folder was audited from ${prev.dataset}; the audit step is already done and is not redone for a different dataset (use a new work folder)` });
  }
  if (f.final) {
    env.FINAL = '1';
    if (state.done.includes('gen-final')) w.push({ level: 'warn', field: 'final', message: 'the final comparison has already run in this work folder; run_all.sh skips it' });
    else w.push({ level: 'confirm', field: 'final', message: 'FINAL=1 runs the held-out final comparison. Do it once, only after every choice is fixed on dev.' });
  }
  if (f.tiny) {
    env.TINY = '1';
    w.push({ level: 'info', field: 'tiny', message: 'TINY=1: software smoke test with a random 1-layer model on CPU; its results mean nothing. Use a separate work folder.' });
  }
  const script = 'experiments/v33/run_all.sh';
  const shown = Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  return { args: [script], env, warnings: w, display: `cd ${shq(str(f.repo ?? ''))} && ${shown} bash ${script}` };
}

/** true when every 'confirm' warning is in the acknowledged list (by message) */
export function confirmed(warnings: Warning[], acknowledged: string[] | undefined): boolean {
  const ack = new Set(acknowledged ?? []);
  return warnings.filter((x) => x.level === 'confirm').every((x) => ack.has(x.message));
}

// ---------------------------------------------------------------- reading results

/** quality-report.csv of a dataset: how many charts passed the gate and the most common reasons */
export function summarizeQualityReport(csv: string): { total: number; passed: number; reasons: [string, number][] } {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { total: 0, passed: 0, reasons: [] };
  const head = splitCsv(lines[0]);
  const pi = head.findIndex((h) => /^(decision|pass)$/i.test(h));
  const ri = head.findIndex((h) => /^reasons?$/i.test(h));
  let passed = 0;
  const reasons = new Map<string, number>();
  for (const l of lines.slice(1)) {
    const c = splitCsv(l);
    if (pi >= 0 && /^(kept|1|true|yes|pass)$/i.test(c[pi] ?? '')) passed++;
    if (ri >= 0) for (const r of (c[ri] ?? '').split(/[;|]/).map((x) => x.trim()).filter(Boolean)) {
      const key = r.replace(/[\d.]+/g, '#');
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
  }
  return { total: lines.length - 1, passed, reasons: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8) };
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** numeric leaves of a dev_history entry's "dev" object, flattened as "ce.column" etc. */
export function flattenNumbers(o: unknown, prefix = '', out: Record<string, number> = {}): Record<string, number> {
  if (typeof o === 'number' && Number.isFinite(o)) { out[prefix] = o; return out; }
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    for (const [k, v] of Object.entries(o)) flattenNumbers(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

/** parse dev_history.jsonl into {step, metrics} rows; broken lines are skipped and counted */
export function parseDevHistory(text: string): { rows: { step: number; minutes?: number; metrics: Record<string, number> }[]; broken: number } {
  const rows: { step: number; minutes?: number; metrics: Record<string, number> }[] = [];
  let broken = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      rows.push({ step: Number(e.step), minutes: typeof e.minutes === 'number' ? e.minutes : undefined, metrics: flattenNumbers(e.dev ?? e) });
    } catch { broken++; }
  }
  return { rows, broken };
}
