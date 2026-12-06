/**
 * Server-Sent Events (text/event-stream) over node:http, with no dependencies.
 * The local app server pushes job progress through these instead of being polled;
 * the UI reads them with src/ui/sseclient.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

const EVENT_NAME = /^[\w-]+$/;

/** One SSE frame. JSON.stringify never emits a raw newline, so the payload fits on one data line. */
export function sseFrame(event: string, data: unknown): string {
  if (!EVENT_NAME.test(event)) throw new Error(`invalid event name: ${JSON.stringify(event)}`);
  const json = JSON.stringify(data);
  if (json === undefined) throw new Error(`event ${event} has no JSON payload`);
  return `event: ${event}\ndata: ${json}\n\n`;
}

/** Start an event stream on any response (a GET subscription or the reply to a POST). */
export function openEventStream(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  return {
    send: (event: string, data: unknown) => { if (!res.writableEnded) res.write(sseFrame(event, data)); },
    end: () => { if (!res.writableEnded) res.end(); },
  };
}

/**
 * Fans one job's events out to every open stream. A stream that joins late gets the latest frame first,
 * so a subscriber never misses the current state; after `end`, joining streams get the final frame and close.
 */
export class EventChannel {
  private readonly streams = new Set<ReturnType<typeof openEventStream>>();
  private last: string | null = null;
  private ended = false;

  get closed() { return this.ended; }

  /** `first` replaces the latest frame for this stream, e.g. a log backlog from the position it asks for */
  subscribe(req: IncomingMessage, res: ServerResponse, first?: { event: string; data: unknown }) {
    const stream = openEventStream(res);
    if (first) stream.send(first.event, first.data);
    else if (this.last) res.write(this.last);
    if (this.ended) { stream.end(); return; }
    this.streams.add(stream);
    req.on('close', () => this.streams.delete(stream));
  }

  /** Send to every stream; a frame identical to the last one is skipped. */
  publish(event: string, data: unknown) {
    if (this.ended) return;
    const frame = sseFrame(event, data);
    if (frame === this.last) return;
    this.last = frame;
    for (const stream of this.streams) stream.send(event, data);
  }

  /** Send the final frame and close every stream. Later calls do nothing. */
  end(event: string, data: unknown) {
    if (this.ended) return;
    this.publish(event, data);
    this.ended = true;
    for (const stream of this.streams) stream.end();
    this.streams.clear();
  }
}
