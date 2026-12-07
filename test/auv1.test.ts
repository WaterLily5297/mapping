import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  barRangeMs,
  barStarts,
  base64ToInt32,
  decodeEvents,
  encodeEvents,
  int32ToBase64,
  mockCandidates,
  nearestBar,
  outsideUnchanged,
  replaceRange,
} from '../src/ai/auv1';
import { handleAuv1Api, mockEngine } from '../src/ai/auv1server';
import { builtinLensTexts } from '../src/ui/lensstore';
import { readEvents, type StreamEvent } from '../src/ui/sseclient';

const timing = [{ time: 0, beatLength: 500, meter: 4 }, { time: 10_000, beatLength: 400, meter: 3 }];

describe('auv1 protocol helpers', () => {
  it('lists bars per red line, restarting at each one', () => {
    expect(barStarts(timing, 12_400)).toEqual([0, 2000, 4000, 6000, 8000, 10_000, 11_200, 12_400]);
    expect(nearestBar(barStarts(timing, 12_400), 3000)).toBe(1);
    expect(barRangeMs(barStarts(timing, 12_400), [1, 3])).toEqual([2000, 6000]);
    expect(barRangeMs(barStarts(timing, 12_400), [6, 8])).toEqual([11_200, 13_600]);
    expect(() => barRangeMs([0, 2000], [1, 1])).toThrow(/outside/);
    expect(() => barStarts([{ time: 0, beatLength: 0, meter: 4 }], 1000)).toThrow(/beat length/);
  });

  it('round-trips notes through one base64 Int32Array', () => {
    const notes = [{ time: 100, column: 0 }, { time: 250, column: 3, endTime: 600 }];
    const b64 = int32ToBase64(encodeEvents(notes));
    expect(decodeEvents(base64ToInt32(b64), 4)).toEqual(notes);
    expect(() => decodeEvents(new Int32Array([0, 4, -1]), 4)).toThrow(/lane/);
    expect(() => decodeEvents(new Int32Array([10, 0, 10]), 4)).toThrow(/release/);
  });

  it('replaces only the range and keeps everything outside identical', () => {
    const before = [{ time: 0, column: 0 }, { time: 1000, column: 1 }, { time: 1500, column: 2, endTime: 3500 }, { time: 3000, column: 3 }];
    const after = replaceRange(before, 1000, 3000, [{ time: 2000, column: 0 }]);
    expect(after.map((n) => n.time)).toEqual([0, 2000, 3000]);
    expect(after[0]).toBe(before[0]);
    expect(outsideUnchanged(before, after, 1000, 3000)).toBe(true);
    expect(outsideUnchanged(before, after, 0, 3000)).toBe(true);
    expect(outsideUnchanged(before, after, 1000, 2500)).toBe(true);
    expect(outsideUnchanged(before, [], 1000, 3000)).toBe(false);
    expect(() => replaceRange(before, 1000, 3000, [{ time: 3000, column: 0 }])).toThrow(/outside the range/);
  });

  it('mock candidates are deterministic and stay inside the range', () => {
    const req = { timing, keys: 7, seed: 42, candidates: 3 };
    const a = mockCandidates(req, 2000, 6000);
    expect(mockCandidates(req, 2000, 6000)).toEqual(a);
    for (const c of a) {
      for (const n of decodeEvents(base64ToInt32(c.events), 7)) expect(n.time >= 2000 && n.time < 6000).toBe(true);
    }
  });
});

describe('/api/auv1 routes', () => {
  let server: Server | null = null;
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    if (server) await once(server, 'close');
    server = null;
  });

  const sendJson = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };
  const start = async (mock: boolean) => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      void handleAuv1Api(req, res, path, { readBody, sendJson, engine: mock ? mockEngine() : { problem: 'auv1 is not set up here (MANIAMAP_AUV1_ROOT is not set).' } }).then((handled) => { if (!handled) sendJson(res, 404, { error: 'not found' }); });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('reports available:false with a reason and refuses generation without an engine', async () => {
    const base = await start(false);
    const status = await (await fetch(`${base}/api/auv1/status`)).json();
    expect(status.available).toBe(false);
    expect(status.problem).toMatch(/not set up/);
    const r = await fetch(`${base}/api/auv1/regenerate`, post({}));
    expect(r.status).toBe(503);
  });

  it('streams song preparation and candidates over SSE with the mock engine', async () => {
    const base = await start(true);
    expect((await (await fetch(`${base}/api/auv1/status`)).json()).device).toBe('mock');
    const events: StreamEvent[] = [];
    await readEvents(`${base}/api/auv1/songs`, post({ audioName: 'a.mp3', audioBase64: Buffer.from('fake audio').toString('base64'), durationMs: 20_000 }), (e) => { events.push(e); return e.event === 'song'; });
    const song = JSON.parse(events.at(-1)!.data).song as string;
    expect(song).toMatch(/^[0-9a-f]{64}$/);

    const lens = builtinLensTexts()[0][1];
    const req = { song, timing, keys: 4, lens, seed: 7, candidates: 3, range: [1, 3], context: int32ToBase64(encodeEvents([])) };
    const seen: StreamEvent[] = [];
    const last = await readEvents(`${base}/api/auv1/regenerate`, post(req), (e) => { seen.push(e); return e.event === 'done' || e.event === 'error'; });
    expect(last?.event).toBe('done');
    expect(seen.map((e) => e.event)).toEqual(['request', 'candidate', 'candidate', 'candidate', 'done']);
    for (const e of seen.filter((x) => x.event === 'candidate')) {
      for (const n of decodeEvents(base64ToInt32(JSON.parse(e.data).events), 4)) expect(n.time >= 2000 && n.time < 6000).toBe(true);
    }
    expect(JSON.parse(seen.at(-1)!.data).ref_applied).toBeUndefined();

    const withRef = await readEvents(`${base}/api/auv1/generate`, post({ ...req, ref: { osu_text: 'osu file format v14\n', strength: 2 } }), (e) => e.event === 'done' || e.event === 'error');
    expect(JSON.parse(withRef!.data)).toMatchObject({ done: true, ref_applied: true, ref_strength: 2, ref_dropped_bars: 0 });
  });

  it('validates requests before running (lens, song, range)', async () => {
    const base = await start(true);
    const lens = builtinLensTexts()[0][1];
    const ok = { song: 'a'.repeat(64), timing, keys: 4, lens, seed: 1, candidates: 2, range: [0, 1], context: '' };
    const err = async (body: unknown) => (await (await fetch(`${base}/api/auv1/regenerate`, post(body))).json()).error as string;
    expect(await err(ok)).toMatch(/not been prepared/);
    await readEvents(`${base}/api/auv1/songs`, post({ audioName: 'b', audioBase64: Buffer.from('x').toString('base64'), durationMs: 8000 }), (e) => e.event === 'song');
    const song = '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'; // sha256("x")
    expect(await err({ ...ok, song, lens: lens.replace('"candidates": 8', '"candidates": 99') })).toMatch(/candidates/);
    expect(await err({ ...ok, song, range: [0, 9] })).toMatch(/outside/);
    expect(await err({ ...ok, song, keys: 0 })).toMatch(/keys/);
    expect(await err({ ...ok, song, tension: '{}' })).toMatch(/format/);
    const osu_text = 'osu file format v14\n[Difficulty]\nCircleSize:4\n';
    expect(await err({ ...ok, song, ref: { osu_path: '/etc/passwd' } })).toMatch(/ref\.osu_path is not a known field/);
    expect(await err({ ...ok, song, ref: { osu_text: ' ' } })).toMatch(/osu_text/);
    expect(await err({ ...ok, song, ref: { osu_text, bar_range: [4, 4] } })).toMatch(/bar_range/);
    expect(await err({ ...ok, song, ref: { osu_text, bar_range: [0.5, 4] } })).toMatch(/bar_range/);
    expect(await err({ ...ok, song, ref: { osu_text, strength: 3.5 } })).toMatch(/strength/);
    const cancel = await fetch(`${base}/api/auv1/cancel`, post({ request: 'nope' }));
    expect(cancel.status).toBe(404);
  });
});
