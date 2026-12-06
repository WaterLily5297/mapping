/**
 * Read a text/event-stream response with fetch (no polling, no dependencies).
 * fetch is used instead of EventSource because the local server requires the x-maniamap header,
 * which EventSource cannot send, and so that a POST reply can stream events too.
 */
export interface StreamEvent { event: string; data: string }

/** An incremental parser: feed it decoded text in any chunking; it calls onEvent per complete event. */
export function sseParser(onEvent: (e: StreamEvent) => void) {
  let buffer = '';
  let event = '';
  let data: string[] = [];
  const line = (text: string) => {
    if (text === '') {
      if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
      event = '';
      data = [];
      return;
    }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? '' : text.slice(colon + (text[colon + 1] === ' ' ? 2 : 1));
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  return (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.search(/[\r\n]/);
      if (at < 0) return;
      // a lone \r at the end may be the first half of \r\n: wait for the next chunk
      if (buffer[at] === '\r' && at === buffer.length - 1) return;
      line(buffer.slice(0, at));
      buffer = buffer.slice(at + (buffer[at] === '\r' && buffer[at + 1] === '\n' ? 2 : 1));
    }
  };
}

/**
 * Stream the events of `url` until `onEvent` returns true; that event is returned.
 * Returns null when the server closes the stream first. Throws on an HTTP error.
 */
export async function readEvents(url: string, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }, onEvent: (e: StreamEvent) => boolean): Promise<StreamEvent | null> {
  const r = await fetch(url, { ...init, headers: { ...init.headers, accept: 'text/event-stream' } });
  if (!r.ok) {
    const text = await r.text();
    let reason = `HTTP ${r.status}`;
    if (r.headers.get('content-type')?.includes('json')) reason = (JSON.parse(text) as { error?: string }).error ?? reason;
    throw new Error(reason);
  }
  if (!r.body) throw new Error('the event stream has no body');
  const hit: { stop: StreamEvent | null } = { stop: null };
  const feed = sseParser((e) => { if (!hit.stop && onEvent(e)) hit.stop = e; });
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return hit.stop;
    feed(value);
    if (hit.stop) { await reader.cancel(); return hit.stop; }
  }
}
