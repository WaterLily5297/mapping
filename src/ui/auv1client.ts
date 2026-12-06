/**
 * Editor side of `/api/auv1/*` (PHASE_R §4.2): reads the server's Server-Sent Events with fetch
 * (`sseclient.ts`), so there is no polling. Cancelling aborts the stream and tells the server.
 */
import {
  base64ToInt32,
  decodeEvents,
  type Auv1Candidate,
  type Auv1GenerateRequest,
  type Auv1Note,
  type Auv1RegenerateRequest,
  type Auv1Status,
} from '../ai/auv1';
import { readEvents, type StreamEvent } from './sseclient';

const HEADERS = { 'content-type': 'application/json', 'x-maniamap': '1' };

export interface DecodedCandidate {
  k: number;
  score: number;
  warnings: string[];
  notes: Auv1Note[];
}

export async function auv1Status(): Promise<Auv1Status> {
  const r = await fetch('api/auv1/status', { headers: HEADERS });
  if (!r.ok) throw new Error(`auv1 status: HTTP ${r.status}`);
  return (await r.json()) as Auv1Status;
}

function parseData<T>(e: StreamEvent): T {
  return JSON.parse(e.data) as T;
}

/** Send the audio once per song; resolves with its SHA-256 id. */
export async function prepareSong(audio: Uint8Array, audioName: string, durationMs: number, onProgress: (p: number) => void): Promise<string> {
  let s = '';
  for (let i = 0; i < audio.length; i += 0x8000) s += String.fromCharCode(...audio.subarray(i, i + 0x8000));
  let song: string | null = null;
  const last = await readEvents('api/auv1/songs', { method: 'POST', headers: HEADERS, body: JSON.stringify({ audioName, audioBase64: btoa(s), durationMs }) }, (e) => {
    if (e.event === 'progress') onProgress(parseData<{ progress: number }>(e).progress);
    if (e.event === 'song') song = parseData<{ song: string }>(e).song;
    return e.event === 'song' || e.event === 'error';
  });
  if (last?.event === 'error') throw new Error(parseData<{ error: string }>(last).error);
  if (!song) throw new Error('the server closed the stream before the song was ready');
  return song;
}

export interface RunHandlers {
  onRequest?: (id: string) => void;
  onCandidate: (c: DecodedCandidate) => void;
  signal?: AbortSignal;
}

async function run(route: 'generate' | 'regenerate', req: Auv1GenerateRequest | Auv1RegenerateRequest, keys: number, h: RunHandlers): Promise<{ ms: number }> {
  let failure: Error | null = null;
  const last = await readEvents(`api/auv1/${route}`, { method: 'POST', headers: HEADERS, body: JSON.stringify(req), signal: h.signal }, (e) => {
    if (e.event === 'request') h.onRequest?.(parseData<{ request: string }>(e).request);
    else if (e.event === 'candidate') {
      const c = parseData<Auv1Candidate>(e);
      try {
        h.onCandidate({ k: c.k, score: c.score, warnings: c.warnings, notes: decodeEvents(base64ToInt32(c.events), keys) });
      } catch (err) {
        failure = new Error(`candidate ${c.k} is malformed: ${(err as Error).message}`);
        return true;
      }
    }
    return e.event === 'done' || e.event === 'error';
  });
  if (failure) throw failure;
  if (!last) throw new Error('the server closed the stream before finishing');
  if (last.event === 'error') throw new Error(parseData<{ error: string }>(last).error);
  return { ms: parseData<{ ms: number }>(last).ms };
}

export const generate = (req: Auv1GenerateRequest, h: RunHandlers) => run('generate', req, req.keys, h);
export const regenerate = (req: Auv1RegenerateRequest, h: RunHandlers) => run('regenerate', req, req.keys, h);

export async function cancelRequest(request: string): Promise<void> {
  const r = await fetch('api/auv1/cancel', { method: 'POST', headers: HEADERS, body: JSON.stringify({ request }) });
  // 404: the request already finished, which is what cancelling wanted
  if (!r.ok && r.status !== 404) throw new Error(`auv1 cancel: HTTP ${r.status}`);
}
