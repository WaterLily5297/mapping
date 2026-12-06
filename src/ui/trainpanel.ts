/**
 * Train view (`#view-train`): make a dataset from your own maps and train a style LoRA for the
 * default V32 model (the same `maniamap lora-dataset` / `lora-train` commands), plus an optional
 * panel that runs the V33 experiment's run_all.sh from a checkout you name and shows its results.
 *
 * Values are passed exactly as typed. An empty field means "the command's default" (shown as the
 * placeholder). Values that look wrong get a warning; the ones that matter must be acknowledged
 * before the job starts, but they are never changed.
 */
import { GATE_FIELDS, LORA_PRESETS, V33_SETTINGS, type Warning } from '../train/plan';
import { readEvents } from './sseclient';

const H = { 'x-maniamap': '1', 'content-type': 'application/json' };
const STORE = 'maniamap.train.v1';
type Kind = 'dataset' | 'lora' | 'v33';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const fmtNum = (v: unknown, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(d)) : v === undefined || v === null ? '–' : esc(v));
const fmtSecs = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`);

const GATE_LABEL: Record<string, string> = {
  'min-feel': 'min feel', 'min-align': 'min align', 'min-kinematics': 'min kinematics', 'min-flow': 'min flow', 'min-mod': 'min mod',
  'min-sync': 'min sync (ffmpeg)', 'min-ranked-sim': 'min ranked-sim', 'min-msd': 'min MSD', 'max-msd': 'max MSD',
};
const V33_LABEL: Partial<Record<keyof typeof V33_SETTINGS, string>> = {
  STEPS: 'LoRA steps per arm', MAX_MINUTES: 'minutes per arm (limit)', EVAL_EVERY: 'eval/save every', REGRESSION_LIMIT: 'regression limit (fix before the run)',
  KEYS: 'keys', PER_KEYS: 'songs per key count', SEEDS: 'seeds', BATCH: 'batch', GRAD_ACC: 'grad-acc', PRECISION: 'precision',
  ARRANGER_STEPS: 'arranger steps', ARRANGER_ABLATION: 'arranger ablation (1/0)', PY: 'python (default: maniamap\'s)', MAI: 'upstream checkout (default: W/mai)', LAYOUTS: 'layouts JSON (optional)',
};

function field(id: string, label: string, placeholder = '', extra = '', type = 'text') {
  return `<label class="tr-f"><span>${esc(label)}</span><input id="${id}" type="${type}" placeholder="${esc(placeholder)}" spellcheck="false" ${extra}/></label>`;
}

function template(): string {
  const gates = GATE_FIELDS.map((g) => field(`trd-${g}`, GATE_LABEL[g] ?? g, 'off', 'inputmode="decimal"')).join('');
  const v33 = (Object.keys(V33_SETTINGS) as (keyof typeof V33_SETTINGS)[]).map((k) =>
    field(`trv-${k}`, `${k} · ${V33_LABEL[k] ?? ''}`, V33_SETTINGS[k] || 'default')).join('');
  return `
  <div class="tr-shell">
    <div class="tr-head">
      <div>
        <h2>Train</h2>
        <p class="muted small">Every value is passed exactly as you type it; empty fields use the command's default (shown greyed out).</p>
      </div>
      <div class="chips" id="tr-status"></div>
    </div>

    <section class="card tr-job" id="tr-job" hidden>
      <div class="tr-job-head">
        <strong id="tr-job-title">Job</strong><span class="pill" id="tr-job-state"></span><span class="pill" id="tr-job-time"></span>
        <div class="grow"></div>
        <button class="ghost small" id="tr-job-copy">Copy command</button>
        <button class="secondary small" id="tr-job-stop"><svg class="ic"><use href="#i-x"/></svg>Stop (like Ctrl+C)</button>
      </div>
      <code class="tr-cmd" id="tr-job-cmd"></code>
      <pre class="tr-log" id="tr-job-log" aria-live="polite"></pre>
    </section>

    <div class="tr-grid">
      <section class="card" aria-labelledby="tr-ds-tag">
        <h3 class="section-head" id="tr-ds-tag">1 · Dataset</h3>
        <label class="tr-f wide"><span>Maps: .osz files, map folders or .osu files, one per line (each needs its audio)</span>
          <textarea id="trd-inputs" rows="4" spellcheck="false" placeholder="~/osu/Songs/123456 Artist - Title&#10;~/maps/my-pack.osz"></textarea></label>
        ${field('trd-out', 'Output folder', '~/maniamap-datasets/my-style', 'class="wide-in"')}
        <div class="tr-row">
          ${field('trd-keys', 'Keys', 'all', '')}
          ${field('trd-tags', 'Extra tags', 'none', '')}
          ${field('trd-year', 'Year token', '2023', 'inputmode="numeric"')}
        </div>
        <div class="tr-row">
          ${field('trd-convert', 'Also convert to keys', 'off', '')}
          <label class="tr-f"><span>LN copies of rice maps</span><span class="chips pick"><label><input type="checkbox" id="trd-ln-hybrid"/>hybrid</label><label><input type="checkbox" id="trd-ln-full"/>full</label></span></label>
          <label class="tr-f"><span>Options</span><span class="chips pick"><label><input type="checkbox" id="trd-noauto"/>no auto tags</label><label><input type="checkbox" id="trd-dry"/>dry run</label></span></label>
        </div>
        <details class="tr-more"><summary>Quality gate <span class="hint">keep only charts that pass these scores (reasons in quality-report.csv)</span></summary>
          <div class="tr-row wrap">${gates}</div>
          ${field('trd-scores', 'Precomputed scores (feel --batch-csv)', 'none', 'class="wide-in"')}
        </details>
        <div class="tr-actions">
          <button class="primary" id="trd-start"><svg><use href="#i-layers"/></svg>Build dataset</button>
          <button class="ghost small" id="trd-inspect">Inspect output folder</button>
        </div>
        <div id="trd-info" class="tr-info"></div>
      </section>

      <section class="card" aria-labelledby="tr-lo-tag">
        <h3 class="section-head" id="tr-lo-tag">2 · Style LoRA (V32)</h3>
        ${field('trl-dataset', 'Dataset folder (with metadata.parquet)', '~/maniamap-datasets/my-style', 'class="wide-in"')}
        <div class="tr-row">
          ${field('trl-name', 'LoRA name', 'my-style', '')}
          <label class="tr-f"><span>Preset</span><select id="trl-preset"><option value="">auto (GPU if found)</option><option value="gpu">gpu</option><option value="cpu">cpu</option></select></label>
          <label class="tr-f"><span>Precision</span><select id="trl-precision"><option value="">default (auto)</option><option>auto</option><option>bf16</option><option>fp16</option><option>no</option></select></label>
        </div>
        <div class="tr-row">
          ${field('trl-steps', 'Steps', '', 'inputmode="numeric"')}
          ${field('trl-batch', 'Batch', '', 'inputmode="numeric"')}
          ${field('trl-gradacc', 'Grad-acc', '', 'inputmode="numeric"')}
          ${field('trl-rank', 'Rank', '', 'inputmode="numeric"')}
          ${field('trl-lr', 'Learning rate', '4e-4', 'inputmode="decimal"')}
          ${field('trl-save', 'Save every', '25', 'inputmode="numeric"')}
        </div>
        <label class="tr-check"><input type="checkbox" id="trl-resume"/> Resume an interrupted run (same options)</label>
        <p class="hint">Stop keeps the latest checkpoint as a usable LoRA. No GPU? <code>maniamap lora-notebook</code> makes a free Kaggle/Colab notebook.</p>
        <div class="tr-actions">
          <button class="primary" id="trl-start"><svg><use href="#i-spark"/></svg>Train LoRA</button>
        </div>
        <div id="trl-info" class="tr-info"></div>
      </section>
    </div>

    <details class="card tr-v33" id="tr-v33">
      <summary><span class="section-head">Optional · V33 experiment</span><span class="hint">runs experiments/v33/run_all.sh from a checkout of the v33 branch; V32 and maniamap's default model are not touched</span></summary>
      <div class="tr-row">
        ${field('trv-repo', 'V33 checkout (git clone of the v33 branch)', '~/mapping', 'class="wide-in"')}
        ${field('trv-dataset', 'Dataset (from panel 1)', '~/v33/dataset', 'class="wide-in"')}
        ${field('trv-work', 'Work folder W', '~/v33', 'class="wide-in"')}
      </div>
      <details class="tr-more" open><summary>Settings <span class="hint">empty = run_all.sh's default; every value used is saved to W/settings.json</span></summary>
        <div class="tr-row wrap">${v33}</div>
        <div class="tr-row">
          <label class="tr-check"><input type="checkbox" id="trv-tiny"/> TINY=1 software smoke test (random 1-layer model, CPU; results mean nothing)</label>
          <label class="tr-check"><input type="checkbox" id="trv-final"/> FINAL=1 held-out final comparison (once, after every choice is fixed on dev)</label>
        </div>
      </details>
      <div class="tr-actions">
        <button class="primary" id="trv-start"><svg><use href="#i-chart"/></svg>Run / resume V33</button>
        <button class="ghost small" id="trv-refresh"><svg class="ic"><use href="#i-refresh"/></svg>Refresh results</button>
        <span class="hint" id="trv-repoinfo"></span>
      </div>
      <div id="trv-results" class="tr-results"></div>
    </details>


    <div class="tr-confirm" id="tr-confirm" hidden role="dialog" aria-modal="true" aria-labelledby="tr-confirm-title">
      <div class="card">
        <div class="card-title" id="tr-confirm-title"><svg><use href="#i-alert"/></svg>Check before starting</div>
        <code class="tr-cmd" id="tr-confirm-cmd"></code>
        <ul id="tr-confirm-list"></ul>
        <p class="hint">Your values are used exactly as typed. Change them in the form if a warning is right.</p>
        <div class="tr-actions"><button class="primary" id="tr-confirm-go">Start with these values</button><button class="secondary" id="tr-confirm-cancel">Back</button></div>
      </div>
    </div>
  </div>`;
}

export function initTrainPanel(root: HTMLElement) {
  root.innerHTML = template();
  const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => root.querySelector<T>(`#${id}`)!;
  const val = (id: string) => $(id).value;
  const checked = (id: string) => $(id).checked;

  // ---------------------------------------------------------- remember the form (this browser only)
  const persistIds = [...root.querySelectorAll<HTMLInputElement>('input[id], textarea[id], select[id]')].map((e) => e.id);
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '{}') as Record<string, string | boolean>;
    for (const id of persistIds) {
      const el = $(id) as HTMLInputElement;
      if (!(id in saved)) continue;
      if (el.type === 'checkbox') el.checked = !!saved[id]; else el.value = String(saved[id]);
    }
  } catch { /* storage unavailable */ }
  // FINAL is never remembered: it is a one-time decision
  $('trv-final').checked = false;
  const persist = () => {
    try {
      const o: Record<string, string | boolean> = {};
      for (const id of persistIds) { if (id === 'trv-final') continue; const el = $(id) as HTMLInputElement; o[id] = el.type === 'checkbox' ? el.checked : el.value; }
      localStorage.setItem(STORE, JSON.stringify(o));
    } catch { /* storage unavailable */ }
  };
  root.addEventListener('change', persist);
  root.addEventListener('input', persist);

  // ---------------------------------------------------------- forms -> request bodies
  const datasetForm = () => ({
    inputs: val('trd-inputs').split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
    out: val('trd-out'), keys: val('trd-keys'), tags: val('trd-tags'), year: val('trd-year'), convertKeys: val('trd-convert'),
    lnAug: [checked('trd-ln-hybrid') && 'hybrid', checked('trd-ln-full') && 'full'].filter(Boolean),
    noAutoTags: checked('trd-noauto'), dryRun: checked('trd-dry'), scores: val('trd-scores'),
    gate: Object.fromEntries(GATE_FIELDS.map((g) => [g, val(`trd-${g}`)])),
  });
  const loraForm = () => ({
    dataset: val('trl-dataset'), name: val('trl-name'), preset: $<HTMLSelectElement>('trl-preset').value, precision: $<HTMLSelectElement>('trl-precision').value,
    steps: val('trl-steps'), batch: val('trl-batch'), gradAcc: val('trl-gradacc'), rank: val('trl-rank'), lr: val('trl-lr'), saveEvery: val('trl-save'), resume: checked('trl-resume'),
  });
  const v33Form = () => ({
    repo: val('trv-repo'), dataset: val('trv-dataset'), work: val('trv-work'), final: checked('trv-final'), tiny: checked('trv-tiny'),
    settings: Object.fromEntries(Object.keys(V33_SETTINGS).map((k) => [k, val(`trv-${k}`)])),
  });
  const formFor = (k: Kind) => (k === 'dataset' ? datasetForm() : k === 'lora' ? loraForm() : v33Form());

  // ---------------------------------------------------------- status
  let status: { ai: { available: boolean; problem?: string }; gpu: boolean; windows: boolean; loraDir: string; loras: { name: string }[]; defaults: { v33Repo: string; v33Work: string }; job: JobView | null } | null = null;
  async function refreshStatus() {
    try {
      const r = await fetch('/api/train/status', { headers: H });
      status = await r.json();
    } catch { status = null; }
    const chips = $('tr-status');
    if (!status) { chips.innerHTML = '<span class="chip warn">app server not reachable (open maniamap with <code>maniamap editor</code>)</span>'; return; }
    chips.innerHTML = [
      `<span class="chip ${status.ai.available ? 'ok' : 'warn'}"><svg class="ic"><use href="#i-${status.ai.available ? 'check' : 'alert'}"/></svg>AI engine ${status.ai.available ? 'ready' : 'not set up'}</span>`,
      `<span class="chip ${status.gpu ? 'ok' : ''}">${status.gpu ? 'NVIDIA GPU found' : 'no NVIDIA GPU (CPU preset)'}</span>`,
      `<span class="chip" title="${esc(status.loraDir)}">${status.loras.length} LoRA${status.loras.length === 1 ? '' : 's'} installed</span>`,
    ].join('');
    if (!status.ai.available && status.ai.problem) chips.title = status.ai.problem;
    $('trl-steps').placeholder = String(LORA_PRESETS[status.gpu ? 'gpu' : 'cpu'].steps);
    $('trl-batch').placeholder = String(LORA_PRESETS[status.gpu ? 'gpu' : 'cpu'].batch);
    $('trl-gradacc').placeholder = String(LORA_PRESETS[status.gpu ? 'gpu' : 'cpu'].gradAcc);
    $('trl-rank').placeholder = String(LORA_PRESETS[status.gpu ? 'gpu' : 'cpu'].rank);
    $('trv-repo').placeholder = status.defaults.v33Repo;
    $('trv-work').placeholder = status.defaults.v33Work;
    // a job started earlier (e.g. before the page was reloaded): show it
    if (status.job && !job) { job = status.job; showJob(true); void follow(); }
  }
  // the preset changes the placeholders (the command's own defaults)
  $<HTMLSelectElement>('trl-preset').addEventListener('change', () => {
    const p = ($<HTMLSelectElement>('trl-preset').value || (status?.gpu ? 'gpu' : 'cpu')) as 'cpu' | 'gpu';
    $('trl-steps').placeholder = String(LORA_PRESETS[p].steps); $('trl-batch').placeholder = String(LORA_PRESETS[p].batch);
    $('trl-gradacc').placeholder = String(LORA_PRESETS[p].gradAcc); $('trl-rank').placeholder = String(LORA_PRESETS[p].rank);
  });

  // ---------------------------------------------------------- start with warnings
  async function start(kind: Kind) {
    const form = formFor(kind);
    let plan: { display: string; warnings: Warning[]; error?: string };
    try {
      plan = await (await fetch(`/api/train/${kind}/plan`, { method: 'POST', headers: H, body: JSON.stringify({ form }) })).json();
    } catch (e) { alertBox(kind, `could not reach the app server: ${(e as Error).message}`); return; }
    if (plan.error) { alertBox(kind, plan.error); return; }
    const go = async () => {
      const ack = plan.warnings.filter((w) => w.level === 'confirm').map((w) => w.message);
      const r = await fetch(`/api/train/${kind}/start`, { method: 'POST', headers: H, body: JSON.stringify({ form, acknowledged: ack }) });
      const body = await r.json();
      if (!r.ok) { alertBox(kind, body.error ?? `failed (${r.status})`); return; }
      job = body; showJob(true); void follow();
    };
    if (!plan.warnings.length) { await go(); return; }
    $('tr-confirm-cmd').textContent = plan.display;
    $('tr-confirm-list').innerHTML = plan.warnings.map((w) => `<li class="lvl-${w.level}"><b>${w.level === 'confirm' ? 'Check' : w.level === 'warn' ? 'Warning' : 'Note'}</b>${w.field ? ` <code>${esc(w.field)}</code>` : ''}: ${esc(w.message)}</li>`).join('');
    const dlg = $<HTMLDivElement>('tr-confirm');
    dlg.hidden = false;
    $<HTMLButtonElement>('tr-confirm-go').focus();
    $<HTMLButtonElement>('tr-confirm-go').onclick = () => { dlg.hidden = true; void go(); };
    $<HTMLButtonElement>('tr-confirm-cancel').onclick = () => { dlg.hidden = true; };
  }
  const alertBox = (kind: Kind, msg: string) => {
    const box = kind === 'dataset' ? $('trd-info') : kind === 'lora' ? $('trl-info') : $('trv-results');
    const el = document.createElement('div');
    el.className = 'tr-error';
    el.textContent = msg;
    box.prepend(el);
    setTimeout(() => el.remove(), 15000);
  };
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('tr-confirm').hidden) $('tr-confirm').hidden = true; });
  $<HTMLButtonElement>('trd-start').addEventListener('click', () => void start('dataset'));
  $<HTMLButtonElement>('trl-start').addEventListener('click', () => void start('lora'));
  $<HTMLButtonElement>('trv-start').addEventListener('click', () => void start('v33'));

  // ---------------------------------------------------------- the running job
  interface JobView { id: string; kind: Kind; state: string; exit?: number | null; display: string; target?: string; seconds: number; log: string[]; next: number; dropped: number }
  let job: JobView | null = null;
  let since = 0;
  const logEl = () => $<HTMLPreElement>('tr-job-log');
  function showJob(reset: boolean) {
    if (!job) return;
    $('tr-job').hidden = false;
    $('tr-job-title').textContent = job.kind === 'dataset' ? 'Building dataset' : job.kind === 'lora' ? `Training LoRA ${job.target ?? ''}` : 'V33 experiment';
    $('tr-job-cmd').textContent = job.display;
    if (reset) { logEl().textContent = ''; since = 0; }
  }
  function render(v: JobView) {
    job = v;
    const atBottom = logEl().scrollTop + logEl().clientHeight >= logEl().scrollHeight - 30;
    if (v.dropped) logEl().textContent += `… ${v.dropped} lines not shown (V33 keeps full logs in W/logs/)\n`;
    // each event carries the lines from (next - log.length); skip any this page already shows
    const fresh = v.log.slice(Math.max(0, since - (v.next - v.log.length)));
    if (fresh.length) logEl().textContent += fresh.join('\n') + '\n';
    // keep the page light: the last ~3000 lines
    const lines = logEl().textContent!.split('\n');
    if (lines.length > 3000) logEl().textContent = lines.slice(-3000).join('\n');
    if (atBottom) logEl().scrollTop = logEl().scrollHeight;
    since = Math.max(since, v.next);
    const st = $('tr-job-state');
    st.textContent = v.state === 'running' ? 'running' : v.state === 'done' ? 'finished' : v.state === 'stopped' ? 'stopped' : `failed (exit ${v.exit ?? '?'})`;
    st.className = `pill st-${v.state}`;
    $('tr-job-time').textContent = fmtSecs(v.seconds);
    $<HTMLButtonElement>('tr-job-stop').disabled = v.state !== 'running';
    if (v.kind === 'v33' && Date.now() - lastV33 > 15000) void refreshV33();
  }
  /** follow the current job's output as the server pushes it, until its process exits */
  let following = '';
  async function follow() {
    if (!job || following === job.id) return;
    const id = job.id;
    following = id;
    try {
      // returns when the server closes the stream (the process exited) or a newer job replaced this one
      await readEvents(`/api/train/jobs/${id}/events?since=${since}`, { headers: H }, (e) => {
        if (job?.id !== id) return true;
        render(JSON.parse(e.data) as JobView);
        return false;
      });
    } catch (e) {
      if (job?.id === id) $('tr-job-state').textContent = `lost the app server: ${(e as Error).message}`;
      return;
    } finally {
      if (following === id) following = '';
    }
    if (job?.id !== id) return;
    // the job ended: show what it made
    if (job.kind === 'dataset') { $('trd-out').value ||= job.target ?? ''; void inspectDataset(job.target ?? val('trd-out')); }
    if (job.kind === 'lora') void refreshStatus();
    if (job.kind === 'v33') void refreshV33();
  }
  $<HTMLButtonElement>('tr-job-stop').addEventListener('click', async () => {
    if (!job) return;
    await fetch(`/api/train/jobs/${job.id}/stop`, { method: 'POST', headers: H });
  });
  $<HTMLButtonElement>('tr-job-copy').addEventListener('click', () => { if (job) void navigator.clipboard?.writeText(job.display); });

  // ---------------------------------------------------------- dataset info
  async function inspectDataset(path: string) {
    const box = $('trd-info');
    if (!path.trim()) { box.innerHTML = ''; return; }
    const d = await (await fetch(`/api/train/inspect?kind=dataset&path=${encodeURIComponent(path)}`, { headers: H })).json();
    if (d.error) { box.innerHTML = `<div class="tr-error">${esc(d.error)}</div>`; return; }
    if (!d.exists) { box.innerHTML = `<p class="hint">${esc(d.path)} does not exist yet.</p>`; return; }
    if (!d.manifest) { box.innerHTML = `<p class="hint">${esc(d.path)} has no dataset (manifest.json).</p>`; return; }
    const keys = Object.entries(d.keys).map(([k, n]) => `${k}K ×${n}`).join(', ');
    const src = Object.entries(d.sources).map(([k, n]) => `${esc(k)} ×${n}`).join(', ');
    box.innerHTML = `
      <div class="tr-kv"><span>Folder</span><code>${esc(d.path)}</code>
      <span>Maps</span><b>${d.maps} maps from ${d.songs} songs</b>
      <span>Keys</span><span>${keys || '–'}</span>
      <span>Made from</span><span>${src || '–'}</span>
      <span>Ready to train</span><span>${d.metadata ? 'yes (metadata.parquet)' : 'no metadata.parquet (dry run, or star ratings not computed)'}</span>
      ${d.quality ? `<span>Quality gate</span><span>kept ${d.quality.passed} of ${d.quality.total}${d.quality.reasons.length ? ` · most common reasons: ${d.quality.reasons.map(([r, n]: [string, number]) => `${esc(r)} (${n})`).join(', ')}` : ''}</span>` : ''}</div>
      ${d.maps < 20 ? '<p class="hint warnish">Fewer than 20 maps is very little for a LoRA; 30–200 maps of one style work better.</p>' : ''}
      <div class="tr-actions"><button class="secondary small" id="trd-use-lora" ${d.metadata ? '' : 'disabled'}>Use for LoRA</button><button class="ghost small" id="trd-use-v33">Use for V33</button></div>`;
    $<HTMLButtonElement>('trd-use-lora').onclick = () => { $('trl-dataset').value = d.path; persist(); $('trl-dataset').focus(); };
    $<HTMLButtonElement>('trd-use-v33').onclick = () => { $('trv-dataset').value = d.path; persist(); $<HTMLDetailsElement>('tr-v33').open = true; $('trv-dataset').focus(); };
  }
  $<HTMLButtonElement>('trd-inspect').addEventListener('click', () => void inspectDataset(val('trd-out')));

  // ---------------------------------------------------------- V33 results
  let lastV33 = 0;
  const metricPick: Record<string, string> = {};
  async function refreshV33() {
    lastV33 = Date.now();
    const repo = val('trv-repo') || $('trv-repo').placeholder;
    const work = val('trv-work') || $('trv-work').placeholder;
    const box = $('trv-results');
    if (repo) {
      fetch(`/api/train/inspect?kind=repo&path=${encodeURIComponent(repo)}`, { headers: H }).then((r) => r.json()).then((r) => {
        $('trv-repoinfo').textContent = !r.exists ? `${r.path}: not found` : !r.script ? `${r.path}: no experiments/v33/run_all.sh (wrong branch?)` : `checkout ${r.branch ?? '?'} @ ${r.commit ?? '?'}`;
        $('trv-repoinfo').className = `hint${r.script ? '' : ' warnish'}`;
      }).catch(() => undefined);
    }
    if (!work) { box.innerHTML = ''; return; }
    let r: V33Results;
    try { r = await (await fetch(`/api/train/inspect?kind=work&path=${encodeURIComponent(work)}`, { headers: H })).json(); } catch { return; }
    if (!r.exists) { box.innerHTML = `<p class="hint">Work folder ${esc(r.path)} does not exist yet; the first run creates it.</p>`; return; }
    const render = () => {
      box.innerHTML = v33Html(r, metricPick);
      box.querySelectorAll<HTMLSelectElement>('select[data-run]').forEach((s) => s.addEventListener('change', () => { metricPick[s.dataset.run!] = s.value; render(); }));
    };
    render();
  }
  $<HTMLButtonElement>('trv-refresh').addEventListener('click', () => void refreshV33());
  for (const id of ['trv-repo', 'trv-work']) $(id).addEventListener('change', () => void refreshV33());
  $<HTMLDetailsElement>('tr-v33').addEventListener('toggle', () => { if ($<HTMLDetailsElement>('tr-v33').open) void refreshV33(); });

  void refreshStatus().then(() => { if ($<HTMLDetailsElement>('tr-v33').open) void refreshV33(); });
  if (val('trd-out')) void inspectDataset(val('trd-out'));
  return { refresh: () => { void refreshStatus(); } };
}

// ---------------------------------------------------------------- V33 results rendering

interface V33Results {
  path: string; exists: boolean;
  steps: { marker: string; label: string; done: boolean }[]; otherMarkers: string[];
  settings?: Record<string, unknown>;
  audit?: Record<string, unknown>;
  tf: { name: string; failed: boolean; ce_full?: number; ce?: Record<string, number>; truncated?: number; windows?: number }[];
  runs: { name: string; history: { rows: { step: number; minutes?: number; metrics: Record<string, number> }[]; broken: number }; selection?: Record<string, unknown>; resources?: unknown }[];
  gen: Record<string, { summary?: Record<string, Record<string, unknown>>; songs: number }>;
  archive?: string; blindKit: boolean;
}

function v33Html(r: V33Results, pick: Record<string, string>): string {
  const nextIdx = r.steps.findIndex((s) => !s.done && s.marker !== 'gen-final');
  const steps = `<ol class="tr-steps">${r.steps.map((s, i) => `<li class="${s.done ? 'done' : i === nextIdx ? 'next' : ''}"><svg class="ic"><use href="#i-${s.done ? 'check' : i === nextIdx ? 'arrow-right' : 'minus'}"/></svg>${esc(s.label)}</li>`).join('')}</ol>
    ${r.otherMarkers.length ? `<p class="hint">Other finished markers: ${r.otherMarkers.map(esc).join(', ')}</p>` : ''}`;
  const settings = r.settings ? `<div class="tr-kv">${Object.entries(r.settings).map(([k, v]) => `<span>${esc(k)}</span><code>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</code>`).join('')}</div>` : '<p class="hint">No run yet (W/settings.json).</p>';
  const audit = r.audit ? `<div class="tr-kv">${Object.entries(r.audit).map(([k, v]) => {
    const bad = k === 'split_warnings' && Array.isArray(v) && v.length;
    return `<span>${esc(k)}</span><code class="${bad ? 'warnish' : ''}">${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</code>`;
  }).join('')}</div>` : '<p class="hint">Not audited yet.</p>';
  const cats = [...new Set(r.tf.flatMap((t) => Object.keys(t.ce ?? {})))];
  const correct = r.tf.find((t) => t.name === 'audio-correct');
  const tf = r.tf.length ? `<div class="tr-table-wrap"><table class="tr-table"><thead><tr><th>condition</th><th>CE full</th>${cats.map((c) => `<th>${esc(c)}</th>`).join('')}<th>truncated</th></tr></thead><tbody>
    ${r.tf.map((t) => t.failed ? `<tr><td>${esc(t.name)}</td><td colspan="${cats.length + 2}" class="warnish">failed or empty (kept as a result; see W/logs/tf.txt)</td></tr>` : `<tr><td>${esc(t.name)}</td><td>${fmtNum(t.ce_full)}</td>${cats.map((c) => {
      const v = t.ce?.[c], base = correct?.ce?.[c];
      const d = t !== correct && typeof v === 'number' && typeof base === 'number' ? v - base : null;
      return `<td>${fmtNum(v)}${d !== null ? ` <span class="hint">${d >= 0 ? '+' : ''}${d.toFixed(3)}</span>` : ''}</td>`;
    }).join('')}<td>${t.truncated ?? '–'}/${t.windows ?? '–'}</td></tr>`).join('')}</tbody></table></div>
    <p class="hint">Grey numbers: difference from correct audio. Small rises under shift/swap/silence mean V32 uses the audio little there (hypothesis A).</p>` : '<p class="hint">No diagnostics yet (step 3).</p>';
  const runs = r.runs.length ? r.runs.map((run) => {
    const keys = [...new Set(run.history.rows.flatMap((x) => Object.keys(x.metrics)))].sort();
    const def = keys.includes('ce.column') ? 'ce.column' : keys.includes('column_nll') ? 'column_nll' : keys.find((k) => /nll|ce_full/.test(k)) ?? keys[0];
    const m = pick[run.name] && keys.includes(pick[run.name]) ? pick[run.name] : def;
    const sel = run.selection;
    return `<div class="tr-run"><div class="tr-run-head"><b>${esc(run.name)}</b>
      ${sel ? `<span class="pill">selected step ${esc(sel.selected_step)}${sel.untrained_selected ? ' (untrained V32)' : ''}</span>` : `<span class="pill">${run.history.rows.length ? 'running or interrupted' : 'no dev evaluation yet'}</span>`}
      ${keys.length ? `<select data-run="${esc(run.name)}" aria-label="metric for ${esc(run.name)}">${keys.map((k) => `<option ${k === m ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select>` : ''}</div>
      ${m ? lineChart(run.history.rows.map((x) => [x.step, x.metrics[m]] as [number, number]).filter((p) => Number.isFinite(p[1])), typeof sel?.selected_step === 'number' ? sel.selected_step : undefined, m) : ''}
      ${sel?.rule ? `<p class="hint">rule: ${esc(sel.rule)}</p>` : ''}${run.history.broken ? `<p class="hint warnish">${run.history.broken} unreadable lines in dev_history.jsonl</p>` : ''}</div>`;
  }).join('') : '<p class="hint">No training runs yet (steps 4–5).</p>';
  const gen = Object.entries(r.gen).map(([split, g]) => {
    const rows = Object.entries(g.summary ?? {});
    const mean = (v: unknown) => { const o = v as { mean?: number; ci95?: [number, number] } | undefined; return o && typeof o.mean === 'number' ? `${o.mean.toFixed(3)}${o.ci95 ? ` <span class="hint">[${o.ci95.map((x) => (typeof x === 'number' ? x.toFixed(3) : '–')).join(', ')}]</span>` : ''}` : '–'; };
    return `<h4>${esc(split)} <span class="hint">${g.songs} songs; seeds averaged per song, 95% bootstrap over songs</span></h4>
      <div class="tr-table-wrap"><table class="tr-table"><thead><tr><th>method</th><th>runs</th><th>failed</th><th>violations/run</th><th>onset F1</th><th>exact column</th><th>skeleton exact</th></tr></thead><tbody>
      ${rows.map(([name, s]) => `<tr><td>${esc(name)}</td><td>${esc(s.runs)}</td><td class="${Number(s.failed) ? 'warnish' : ''}">${esc(s.failed)}</td><td>${mean(s.violations)}</td><td>${mean(s.onset_f1)}</td><td>${mean(s.exact_column)}</td><td>${esc(s.skeleton_exact)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }).join('') || '<p class="hint">No generation comparison yet (step 6).</p>';
  return `
    <div class="tr-v33-grid">
      <div><h4>Steps</h4>${steps}<h4>Settings used</h4>${settings}</div>
      <div><h4>Audit</h4>${audit}</div>
    </div>
    <h4>V32 teacher-forcing diagnostics</h4>${tf}
    <h4>Training runs <span class="hint">dev metric by step; the dot marks the selected step (step 0 = untrained V32 can win)</span></h4><div class="tr-runs">${runs}</div>
    <h4>Generation comparison</h4>${gen}
    <p class="hint">${r.archive ? `Results archive (no audio, no charts): <code>${esc(r.archive)}</code>. ` : ''}${r.blindKit ? 'Blind review kit: W/blind-dev/ (contains audio: keep it private; keep blind-dev.key.json away from players). ' : ''}Human evaluation stays pending until players have done a blind review.</p>`;
}

/** a small SVG line chart: x = step, y = metric */
function lineChart(pts: [number, number][], selected: number | undefined, label: string): string {
  if (!pts.length) return '<p class="hint">no values</p>';
  const W = 420, Hh = 130, P = { l: 52, r: 10, t: 10, b: 22 };
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs, x0 + 1);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < 1e-9) { y0 -= 0.5; y1 += 0.5; }
  const pad = (y1 - y0) * 0.08; y0 -= pad; y1 += pad;
  const X = (x: number) => P.l + ((x - x0) / (x1 - x0)) * (W - P.l - P.r);
  const Y = (y: number) => P.t + (1 - (y - y0) / (y1 - y0)) * (Hh - P.t - P.b);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
  const sp = selected !== undefined ? pts.find((p) => p[0] === selected) : undefined;
  const ticks = [y0 + pad, (y0 + y1) / 2, y1 - pad];
  return `<svg class="tr-chart" viewBox="0 0 ${W} ${Hh}" role="img" aria-label="${esc(label)} by step">
    ${ticks.map((t) => `<line x1="${P.l}" x2="${W - P.r}" y1="${Y(t).toFixed(1)}" y2="${Y(t).toFixed(1)}" class="grid"/><text x="${P.l - 6}" y="${(Y(t) + 4).toFixed(1)}" text-anchor="end">${t.toPrecision(4)}</text>`).join('')}
    <text x="${P.l}" y="${Hh - 6}">step ${x0}</text><text x="${W - P.r}" y="${Hh - 6}" text-anchor="end">${x1}</text>
    <path d="${d}" class="line"/>
    ${pts.map((p) => `<circle cx="${X(p[0]).toFixed(1)}" cy="${Y(p[1]).toFixed(1)}" r="2.2" class="pt"><title>step ${p[0]}: ${p[1]}</title></circle>`).join('')}
    ${sp ? `<circle cx="${X(sp[0]).toFixed(1)}" cy="${Y(sp[1]).toFixed(1)}" r="5" class="sel"><title>selected: step ${sp[0]}</title></circle>` : ''}
  </svg>`;
}

