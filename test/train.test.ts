import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { confirmed, datasetPlan, loraPlan, parseDevHistory, summarizeQualityReport, v33Plan } from '../src/train/plan';
import { handleTrainApi, v33Results, expandPath } from '../src/train/server';
import { readEvents } from '../src/ui/sseclient';

describe('dataset plan', () => {
  it('passes every value exactly, in the lora-dataset syntax', () => {
    const p = datasetPlan({
      inputs: ['/maps/a.osz', ' /maps/b '], out: '/out', keys: '4, 7', tags: 'jack,stream', year: '2021', convertKeys: '7',
      lnAug: ['hybrid'], gate: { 'min-feel': '0.6', 'max-msd': '30' }, dryRun: true,
    });
    expect(p.args).toEqual(['lora-dataset', '/maps/a.osz', '/maps/b', '-o', '/out', '--keys', '4,7', '--tags', 'jack,stream', '--year', '2021',
      '--convert-keys', '7', '--ln-aug', 'hybrid', '--min-feel', '0.6', '--max-msd', '30', '--dry-run']);
    expect(p.warnings.filter((w) => w.level === 'confirm')).toEqual([]);
  });
  it('leaves empty fields to the command default', () => {
    const p = datasetPlan({ inputs: ['/a'], out: '/o' });
    expect(p.args).toEqual(['lora-dataset', '/a', '-o', '/o']);
  });
  it('warns about odd values but keeps them', () => {
    const p = datasetPlan({ inputs: ['/a'], out: '/o', keys: '4,99', gate: { 'min-msd': '30', 'max-msd': '10' } });
    expect(p.args).toContain('4,99');
    expect(p.args).toContain('30');
    expect(p.warnings.map((w) => w.level)).toContain('confirm');
    expect(p.warnings.some((w) => /no chart can pass/.test(w.message))).toBe(true);
  });
});

describe('LoRA plan', () => {
  const ctx = { hasGpu: true, existingLoras: ['old'] };
  it('maps the form to lora-train options as typed', () => {
    const p = loraPlan({ dataset: '/d', name: 'mine', preset: 'gpu', steps: '500', batch: '2', gradAcc: '16', rank: '32', lr: '1e-4', saveEvery: '50', precision: 'fp16' }, ctx);
    expect(p.args).toEqual(['lora-train', '/d', '--name', 'mine', '--preset', 'gpu', '--steps', '500', '--batch', '2', '--grad-acc', '16', '--rank', '32',
      '--lr', '1e-4', '--save-every', '50', '--precision', 'fp16']);
    expect(p.warnings).toEqual([]);
  });
  it('asks before replacing an installed LoRA and warns on GPU preset without GPU', () => {
    const p = loraPlan({ dataset: '/d', name: 'old', preset: 'gpu' }, { hasGpu: false, existingLoras: ['old'] });
    expect(p.warnings.filter((w) => w.level === 'confirm').length).toBe(2);
    expect(p.args).toContain('gpu');
  });
  it('keeps an unusual learning rate and says so', () => {
    const p = loraPlan({ dataset: '/d', name: 'x', lr: '0.5' }, ctx);
    expect(p.args).toContain('0.5');
    expect(p.warnings.some((w) => w.field === 'lr')).toBe(true);
  });
});

describe('V33 plan', () => {
  const base = { repo: '/r', dataset: '/d', work: '/w' };
  it('only sets the variables the user filled in', () => {
    const p = v33Plan({ ...base, settings: { STEPS: '200', REGRESSION_LIMIT: '' } }, { done: [] }, { windows: false });
    expect(p.env).toEqual({ DATASET: '/d', W: '/w', STEPS: '200' });
    expect(p.args).toEqual(['experiments/v33/run_all.sh']);
    expect(p.display).toBe('cd /r && DATASET=/d W=/w STEPS=200 bash experiments/v33/run_all.sh');
  });
  it('asks before a regression limit that differs after dev results exist, and keeps it', () => {
    const p = v33Plan({ ...base, settings: { REGRESSION_LIMIT: '0.1' } }, { done: ['env', 'arm-arr-dec'], previous: { regression_limit: 0.05 } }, { windows: false });
    expect(p.env.REGRESSION_LIMIT).toBe('0.1');
    const w = p.warnings.find((x) => x.field === 'REGRESSION_LIMIT')!;
    expect(w.level).toBe('confirm');
    expect(w.message).toMatch(/Dev results already exist/);
  });
  it('does not warn when the default equals the saved value', () => {
    const p = v33Plan({ ...base }, { done: ['arm-full-all'], previous: { regression_limit: 0.05, steps: 300, keys: '4,7' } }, { windows: false });
    expect(p.warnings).toEqual([]);
  });
  it('FINAL needs confirmation and is never set unless ticked', () => {
    expect(v33Plan(base, { done: [] }, { windows: false }).env.FINAL).toBeUndefined();
    const p = v33Plan({ ...base, final: true }, { done: [] }, { windows: false });
    expect(p.env.FINAL).toBe('1');
    expect(p.warnings.some((w) => w.field === 'final' && w.level === 'confirm')).toBe(true);
  });
  it('confirmed() needs every confirm warning acknowledged', () => {
    const p = v33Plan({ ...base, final: true }, { done: [] }, { windows: false });
    expect(confirmed(p.warnings, [])).toBe(false);
    expect(confirmed(p.warnings, p.warnings.map((w) => w.message))).toBe(true);
  });
});

describe('result readers', () => {
  it('reads quality-report.csv decisions', () => {
    const csv = 'file,keys,notes,decision,scored_from,reasons\na.osu,4,100,kept,computed,""\nb.osu,4,90,left out,computed,"feel 0.41 < 0.5; flow 0.2 < 0.3"\nc.osu,7,80,left out,csv,"feel 0.3 < 0.5"\n';
    const s = summarizeQualityReport(csv);
    expect(s).toMatchObject({ total: 3, passed: 1 });
    expect(s.reasons[0]).toEqual(['feel # < #', 2]);
  });
  it('flattens dev_history entries and counts broken lines', () => {
    const h = parseDevHistory('{"step":0,"dev":{"ce_full":2.1,"ce":{"column":1.2}},"minutes":0}\nnot json\n{"step":50,"dev":{"ce_full":2.0,"ce":{"column":1.1}}}\n');
    expect(h.broken).toBe(1);
    expect(h.rows.map((r) => r.metrics['ce.column'])).toEqual([1.2, 1.1]);
  });
  it('summarises a V33 work folder', () => {
    const w = mkdtempSync(join(tmpdir(), 'v33w-'));
    mkdirSync(join(w, '.done')); writeFileSync(join(w, '.done', 'env'), ''); writeFileSync(join(w, '.done', 'audit'), '');
    writeFileSync(join(w, 'settings.json'), JSON.stringify({ regression_limit: 0.05 }));
    mkdirSync(join(w, 'audit')); writeFileSync(join(w, 'audit', 'audit.json'), JSON.stringify({ charts_found: 10, split_warnings: [], ignored: 1 }));
    mkdirSync(join(w, 'tf')); writeFileSync(join(w, 'tf', 'audio-correct.json'), JSON.stringify({ ce_full: 2, ce: { time: 1 }, windows: 4, truncated_windows: 1 }));
    writeFileSync(join(w, 'tf', 'audio-swap.json'), JSON.stringify({ failed: 'swap' }));
    mkdirSync(join(w, 'runs', 'full-dec'), { recursive: true });
    writeFileSync(join(w, 'runs', 'full-dec', 'dev_history.jsonl'), '{"step":0,"dev":{"ce_full":2}}\n');
    writeFileSync(join(w, 'runs', 'full-dec', 'selection.json'), JSON.stringify({ selected_step: 0, untrained_selected: true }));
    const r = v33Results(w);
    expect(r.steps.filter((s) => s.done).map((s) => s.marker)).toEqual(['env', 'audit']);
    expect(r.audit).toEqual({ charts_found: 10, split_warnings: [] });
    expect(r.tf.map((t) => [t.name, t.failed])).toEqual([['audio-correct', false], ['audio-swap', true]]);
    expect(r.runs[0].selection?.selected_step).toBe(0);
  });
  it('expands ~ like a shell', () => {
    expect(expandPath('~/x')).toMatch(/[\\/]x$/);
    expect(expandPath('~/x').startsWith('~')).toBe(false);
  });
});

describe('/api/train endpoints', () => {
  const sendJson = (res: ServerResponse, code: number, body: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const readBody = (req: IncomingMessage) => new Promise<string>((ok) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => ok(s)); });

  it.runIf(process.platform !== 'win32')('runs a V33 checkout\'s run_all.sh with exactly the given variables, only after confirmation', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'v33r-'));
    mkdirSync(join(repo, 'experiments', 'v33'), { recursive: true });
    // a stand-in for run_all.sh that prints what it was given
    writeFileSync(join(repo, 'experiments', 'v33', 'run_all.sh'), '#!/usr/bin/env bash\necho "W=$W DATASET=$DATASET STEPS=${STEPS:-unset} FINAL=${FINAL:-unset} REGRESSION_LIMIT=${REGRESSION_LIMIT:-unset}"\n');
    chmodSync(join(repo, 'experiments', 'v33', 'run_all.sh'), 0o755);
    const ds = mkdtempSync(join(tmpdir(), 'v33d-')); writeFileSync(join(ds, 'manifest.json'), '{"beatmaps":[]}');
    const w = join(mkdtempSync(join(tmpdir(), 'v33w-')), 'work');
    const server = createServer((req, res) => { void handleTrainApi(req, res, (req.url ?? '').split('?')[0], { readBody, sendJson, appRoot: repo }); });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as { port: number }).port;
    const call = async (path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    try {
      const form = { repo, dataset: ds, work: w, final: true, settings: { STEPS: '7' } };
      const refused = await call('/api/train/v33/start', { form });
      expect(refused.status).toBe(412);
      const ack = refused.body.warnings.filter((x: { level: string }) => x.level === 'confirm').map((x: { message: string }) => x.message);
      const started = await call('/api/train/v33/start', { form, acknowledged: ack });
      expect(started.status).toBe(200);
      // follow the job's event stream until the process exits (the server closes it then)
      const views: { state: string; log: string[] }[] = [];
      const closed = await readEvents(`http://127.0.0.1:${port}/api/train/jobs/${started.body.id}/events?since=0`, {}, (e) => { views.push(JSON.parse(e.data)); return false; });
      expect(closed).toBeNull();
      expect(views.at(-1)!.state).toBe('done');
      expect(views.flatMap((v) => v.log).join('\n')).toContain(`W=${w} DATASET=${ds} STEPS=7 FINAL=1 REGRESSION_LIMIT=unset`);
      // the one-shot GET still answers with the whole log
      const view = (await call(`/api/train/jobs/${started.body.id}`)).body;
      expect(view.state).toBe('done');
      expect(view.log.join('\n')).toContain(`W=${w} DATASET=${ds} STEPS=7 FINAL=1 REGRESSION_LIMIT=unset`);
      const st = await call('/api/train/status');
      expect(st.body.defaults.v33Repo).toBe(repo);
    } finally { server.close(); }
  });
});
