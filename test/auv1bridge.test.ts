import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { base64ToInt32, decodeEvents, encodeEvents, int32ToBase64 } from '../src/ai/auv1';
import { Auv1Bridge, encodeFrame, findAuv1Install, frameReader, MAX_FRAME_BYTES } from '../src/ai/auv1bridge';
import { bridgeEngine, handleAuv1Api } from '../src/ai/auv1server';
import { builtinLensTexts, parseLens } from '../src/ui/lensstore';
import { readEvents, type StreamEvent } from '../src/ui/sseclient';

/** The stub speaks serve.py's framed protocol (test/fixtures/auv1-stub). */
const STUB_ROOT = fileURLToPath(new URL('./fixtures/auv1-stub', import.meta.url));

function pythonPath(): string {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error('these tests need Python 3 on PATH (python3 or python)');
}
const PYTHON = pythonPath();
const LENS = parseLens(builtinLensTexts()[0][1]).value;
const stubEnv = { MANIAMAP_AUV1_ROOT: STUB_ROOT, MANIAMAP_AUV1_PYTHON: PYTHON };

describe('auv1 frames', () => {
  it('writes a big-endian uint32 length and reads frames split at any byte', () => {
    const a = encodeFrame({ request: 'q1', type: 'status' });
    expect(a.readUInt32BE(0)).toBe(a.length - 4);
    const both = Buffer.concat([a, encodeFrame({ request: 'q2', text: 'é' })]);
    for (let size = 1; size <= both.length; size += 3) {
      const got: unknown[] = [];
      const feed = frameReader((m) => got.push(m));
      for (let i = 0; i < both.length; i += size) feed(both.subarray(i, i + size));
      expect(got).toEqual([{ request: 'q1', type: 'status' }, { request: 'q2', text: 'é' }]);
    }
  });

  it('refuses a length over the limit', () => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(MAX_FRAME_BYTES + 1);
    expect(() => frameReader(() => undefined)(head)).toThrow(/limit/);
  });

  it('encodes events as little-endian int32 regardless of the machine', () => {
    const b64 = int32ToBase64(new Int32Array([1, -1]));
    expect(Buffer.from(b64, 'base64')).toEqual(Buffer.from([1, 0, 0, 0, 255, 255, 255, 255]));
    expect(Array.from(base64ToInt32(b64))).toEqual([1, -1]);
  });
});

describe('auv1 install discovery', () => {
  it('explains what is missing and accepts only absolute paths', () => {
    expect(findAuv1Install({}).problem).toMatch(/MANIAMAP_AUV1_ROOT/);
    expect(findAuv1Install({ MANIAMAP_AUV1_ROOT: 'relative/dir' }).problem).toMatch(/absolute/);
    expect(findAuv1Install({ ...stubEnv, MANIAMAP_AUV1_ROOT: fileURLToPath(new URL('./fixtures', import.meta.url)) }).problem).toMatch(/serve.py was not found/);
    expect(findAuv1Install({ MANIAMAP_AUV1_ROOT: STUB_ROOT }).problem).toMatch(/No Python interpreter/);
    expect(findAuv1Install({ ...stubEnv, MANIAMAP_AUV1_DEVICE: 'tpu' }).problem).toMatch(/cpu or cuda/);
    const ok = findAuv1Install({ ...stubEnv, MANIAMAP_AUV1_DEVICE: 'cuda', MANIAMAP_AUV1_PHASE_L: STUB_ROOT });
    expect(ok.available).toBe(true);
    expect(ok.args).toEqual(['-m', 'experiments.auv1.serve', '--phase-l', STUB_ROOT, '--device', 'cuda']);
  });
});

describe('auv1 bridge against the framed stub', () => {
  const bridges: Auv1Bridge[] = [];
  let server: Server | null = null;
  afterEach(async () => {
    for (const b of bridges.splice(0)) b.close();
    server?.closeAllConnections();
    server?.close();
    if (server) await once(server, 'close');
    server = null;
  });
  const bridge = (env: Record<string, string> = {}) => {
    const b = new Auv1Bridge(findAuv1Install(stubEnv), env);
    bridges.push(b);
    return b;
  };

  it('routes several requests by id and reports serve.py errors with their reason', async () => {
    const engine = bridgeEngine(bridge());
    const status = await engine.status();
    expect(status).toEqual({ available: true, device: 'cpu', model_revision: 'stub-1' });
    const ok = engine.run({ song: 'a'.repeat(64), timing: [], keys: 4, seed: 1, candidates: 2, lens: LENS, extentMs: [0, 8000], rangeMs: [2000, 4000], context: int32ToBase64(encodeEvents([{ time: 1, column: 0 }])) }, () => undefined);
    const bad = engine.run({ song: 'a'.repeat(64), timing: [], keys: 12, seed: 1, candidates: 2, lens: LENS, extentMs: [0, 8000] }, () => undefined);
    await expect(bad.done).rejects.toThrow(/keys 12 not supported/);
    expect((await ok.done).ms).toBe(7);
  });

  it('fails open requests with the exit reason when serve.py dies', async () => {
    const b = bridge({ AUV1_STUB_EXIT_ON: 'regenerate' });
    await expect(b.request('regenerate', {}, () => false).done).rejects.toThrow(/exited \(code 3\).*exiting on request/);
    // a later request starts a new process
    await expect(bridgeEngine(b).status()).resolves.toMatchObject({ available: true });
  });

  it('cancels a request that is still running', async () => {
    const b = bridge();
    const hang = b.request('hang', {}, () => false);
    await b.cancel(hang.id);
    await expect(hang.done).rejects.toThrow(/cancelled/);
  });

  it('serves the Editor routes end to end over SSE', async () => {
    const engine = bridgeEngine(bridge());
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const readBody = async (r: IncomingMessage) => { const c: Buffer[] = []; for await (const x of r) c.push(x as Buffer); return Buffer.concat(c).toString('utf8'); };
      const sendJson = (r: ServerResponse, code: number, body: unknown) => { r.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
      void handleAuv1Api(req, res, path, { readBody, sendJson, engine });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    expect((await (await fetch(`${base}/api/auv1/status`)).json()).model_revision).toBe('stub-1');
    const prep: StreamEvent[] = [];
    await readEvents(`${base}/api/auv1/songs`, post({ audioName: '../evil name.mp3', audioBase64: Buffer.from('stub audio bytes').toString('base64'), durationMs: 16_000 }), (e) => { prep.push(e); return e.event === 'song'; });
    expect(prep.map((e) => e.event)).toEqual(['progress', 'song']);
    const song = JSON.parse(prep[1].data);
    expect(song.beats).toBe(16);

    const timing = [{ time: 0, beatLength: 500, meter: 4 }];
    const req = { song: song.song, timing, keys: 4, lens: builtinLensTexts()[0][1], seed: 3, candidates: 2, range: [1, 2], context: int32ToBase64(encodeEvents([{ time: 0, column: 0 }, { time: 500, column: 1 }])) };
    const seen: StreamEvent[] = [];
    await readEvents(`${base}/api/auv1/regenerate`, post(req), (e) => { seen.push(e); return e.event === 'done' || e.event === 'error'; });
    expect(seen.map((e) => e.event)).toEqual(['request', 'candidate', 'candidate', 'done']);
    const c1 = JSON.parse(seen[2].data);
    expect(c1.warnings).toEqual(['ctx 2']);
    expect(decodeEvents(base64ToInt32(c1.events), 4)).toEqual([{ time: 2125, column: 1 }, { time: 2375, column: 0, endTime: 2625 }]);
    expect(JSON.parse(seen[3].data)).toMatchObject({ done: true, ms: 7, ref_applied: false });

    // a reference chart travels as `ref` and serve.py's ref_* answer is relayed unchanged
    const osu = (keys: number) => `osu file format v14\n\n[Difficulty]\nCircleSize:${keys}\n`;
    const withRef: StreamEvent[] = [];
    await readEvents(`${base}/api/auv1/generate`, post({ ...req, ref: { osu_text: osu(4), bar_range: [2, 14], strength: 1.5 } }), (e) => { withRef.push(e); return e.event === 'done' || e.event === 'error'; });
    expect(JSON.parse(withRef.at(-1)!.data)).toEqual({ done: true, ms: 7, ref_applied: true, ref_strength: 1.5, ref_dropped_bars: 4, ref_style: [0.1, 0.2, 0.3, 0.4, 0.5] });
    // serve.py's error frame reaches the Editor as it is
    const mismatch = await readEvents(`${base}/api/auv1/generate`, post({ ...req, ref: { osu_text: osu(7) } }), (e) => e.event === 'done' || e.event === 'error');
    expect(mismatch?.event).toBe('error');
    expect(JSON.parse(mismatch!.data).error).toMatch(/ref has 7 keys but the target has 4/);
  });
});
