import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { EventChannel, openEventStream, sseFrame } from '../src/sse';
import { readEvents, sseParser, type StreamEvent } from '../src/ui/sseclient';

describe('SSE frames and parser', () => {
  it('writes one JSON data line per event and rejects names that would break the frame', () => {
    expect(sseFrame('status', { a: 'x\ny' })).toBe('event: status\ndata: {"a":"x\\ny"}\n\n');
    expect(() => sseFrame('bad\nname', 1)).toThrow(/invalid event name/);
    expect(() => sseFrame('status', undefined)).toThrow(/no JSON payload/);
  });

  it('parses events split across any chunk boundary, with CRLF, comments and multi-line data', () => {
    const text = ': hello\r\nevent: status\r\ndata: {"p":1}\r\n\r\ndata: a\ndata:b\n\nevent: x\n\ndata: last\r\r\n';
    const whole: StreamEvent[] = [];
    sseParser((e) => whole.push(e))(text);
    expect(whole).toEqual([{ event: 'status', data: '{"p":1}' }, { event: 'message', data: 'a\nb' }, { event: 'message', data: 'last' }]);
    for (let size = 1; size <= 4; size++) {
      const got: StreamEvent[] = [];
      const feed = sseParser((e) => got.push(e));
      for (let i = 0; i < text.length; i += size) feed(text.slice(i, i + size));
      expect(got).toEqual(whole);
    }
  });
});

describe('EventChannel over a real HTTP server', () => {
  let server: Server | null = null;
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    if (server) await once(server, 'close');
    server = null;
  });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('gives a late subscriber the latest state, streams updates in order and closes at the end', async () => {
    const channel = new EventChannel();
    channel.publish('status', { n: 0 });
    channel.publish('status', { n: 1 });
    const base = await listen((req, res) => channel.subscribe(req, res));
    const seen: number[] = [];
    const last = await readEvents(base, {}, (e) => {
      const { n } = JSON.parse(e.data) as { n: number };
      seen.push(n);
      // each update is published only after the previous one arrived: no timers involved
      if (n === 1) channel.publish('status', { n: 2 });
      if (n === 2) channel.publish('status', { n: 2 }); // identical frame: skipped
      if (n === 2) channel.end('status', { n: 3 });
      return false;
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(last).toBeNull();
    expect(channel.closed).toBe(true);
    // joining after the end still yields the final state, then the stream closes
    const after: string[] = [];
    expect(await readEvents(base, {}, (e) => { after.push(e.data); return false; })).toBeNull();
    expect(after).toEqual(['{"n":3}']);
  });

  it('returns the event that stopped reading, streams a POST reply and reports HTTP errors', async () => {
    const base = await listen((req, res) => {
      if (req.method !== 'POST') { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no such job"}'); return; }
      const stream = openEventStream(res);
      stream.send('progress', { p: 0.5 });
      stream.send('done', { ok: true });
    });
    const stop = await readEvents(base, { method: 'POST', body: '{}', headers: { 'x-maniamap': '1' } }, (e) => e.event === 'done');
    expect(stop).toEqual({ event: 'done', data: '{"ok":true}' });
    await expect(readEvents(base, {}, () => true)).rejects.toThrow('no such job');
  });
});
