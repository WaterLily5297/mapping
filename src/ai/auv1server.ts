/**
 * `/api/auv1/*` routes of the local server (PHASE_R §4.2), streamed as Server-Sent Events.
 *
 * The real inference bridge (`experiments/auv1/serve.py` over stdio) is not connected yet, so
 * `GET /api/auv1/status` reports `available: false` with the reason, and the generation routes
 * answer 503 with the same reason. Started with MANIAMAP_AUV1_MOCK=1, the server uses the
 * deterministic mock from `auv1.ts` instead (its status says `device: "mock"`), so the Editor's
 * workbench can be tested end to end without a model.
 *
 * Requests are validated before anything runs: the lens and tension texts with the strict
 * `maniamap.lens` / `maniamap.tension` rules, the timing, keys, seed, candidates and bar range.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseLens, parseTensionCurve } from '../analysis/lensformat';
import { openEventStream } from '../sse';
import {
  AUV1_MAX_CANDIDATES,
  barRangeMs,
  barStarts,
  base64ToInt32,
  mockCandidates,
  type Auv1RedLine,
  type Auv1Status,
} from './auv1';

export interface Auv1Deps {
  readBody: (req: IncomingMessage, limit?: number) => Promise<string>;
  sendJson: (res: ServerResponse, code: number, body: unknown) => void;
  /** true when MANIAMAP_AUV1_MOCK=1 (tests and UI development) */
  mock: boolean;
}

const NOT_CONNECTED = 'auv1 is not installed here: the inference bridge (experiments/auv1/serve.py) is not connected yet.';

/** Songs prepared in this server's lifetime: SHA-256 -> duration in ms (as the Editor decoded it). */
const songs = new Map<string, number>();
/** Bars are listed up to this length; longer songs are refused. */
const MAX_SONG_MS = 60 * 60 * 1000;
/** Open generation requests, so /cancel and a closed connection can stop them. */
const open = new Map<string, { cancelled: boolean }>();
let nextRequest = 1;

export function auv1Status(mock: boolean): Auv1Status {
  return mock
    ? { available: true, device: 'mock', model_revision: 'mock' }
    : { available: false, problem: NOT_CONNECTED, device: 'none', model_revision: '' };
}

class BadRequest extends Error {}

function need(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new BadRequest(msg);
}

function readTiming(v: unknown): Auv1RedLine[] {
  need(Array.isArray(v) && v.length > 0 && v.length <= 10_000, 'timing must be a non-empty list of red lines');
  return v.map((r, i) => {
    const o = r as Record<string, unknown>;
    const time = o?.time, beatLength = o?.beatLength, meter = o?.meter;
    need(typeof time === 'number' && Number.isFinite(time), `timing[${i}].time must be a number`);
    need(typeof beatLength === 'number' && beatLength > 0 && Number.isFinite(beatLength), `timing[${i}].beatLength must be > 0`);
    need(typeof meter === 'number' && Number.isInteger(meter) && meter >= 1 && meter <= 64, `timing[${i}].meter must be an integer 1..64`);
    return { time, beatLength, meter };
  });
}

interface CommonRequest {
  song: string;
  timing: Auv1RedLine[];
  keys: number;
  seed: number;
  candidates: number;
}

function readCommon(body: Record<string, unknown>): CommonRequest {
  const { song, keys, seed, candidates } = body;
  need(typeof song === 'string' && /^[0-9a-f]{64}$/.test(song), 'song must be the audio SHA-256 returned by /api/auv1/songs');
  need(songs.has(song), 'this song has not been prepared yet (POST /api/auv1/songs first)');
  need(typeof keys === 'number' && Number.isInteger(keys) && keys >= 1 && keys <= 18, 'keys must be an integer 1..18');
  need(typeof seed === 'number' && Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'seed must be an integer 0..2^32-1');
  need(typeof candidates === 'number' && Number.isInteger(candidates) && candidates >= 1 && candidates <= AUV1_MAX_CANDIDATES, `candidates must be an integer 1..${AUV1_MAX_CANDIDATES}`);
  need(typeof body.lens === 'string', 'lens must be maniamap.lens text');
  parseLens(body.lens);
  if (body.tension !== undefined) {
    need(typeof body.tension === 'string', 'tension must be maniamap.tension text');
    parseTensionCurve(body.tension);
  }
  return { song, timing: readTiming(body.timing), keys, seed, candidates };
}

/** Handle `/api/auv1/*`. Returns false when the path is not one of these routes. */
export async function handleAuv1Api(req: IncomingMessage, res: ServerResponse, path: string, deps: Auv1Deps): Promise<boolean> {
  const { sendJson } = deps;
  if (path === '/api/auv1/status' && req.method === 'GET') {
    sendJson(res, 200, auv1Status(deps.mock));
    return true;
  }
  if (path === '/api/auv1/cancel' && req.method === 'POST') {
    const body = JSON.parse((await deps.readBody(req, 4096)) || '{}') as { request?: unknown };
    const r = typeof body.request === 'string' ? open.get(body.request) : undefined;
    if (!r) {
      sendJson(res, 404, { error: 'no such request' });
      return true;
    }
    r.cancelled = true;
    sendJson(res, 200, { cancelled: true });
    return true;
  }
  const route = /^\/api\/auv1\/(songs|generate|regenerate)$/.exec(path);
  if (!route || req.method !== 'POST') return false;
  if (!deps.mock) {
    sendJson(res, 503, { error: NOT_CONNECTED });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await deps.readBody(req)) as Record<string, unknown>;
    need(body && typeof body === 'object', 'the request body must be a JSON object');
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
    return true;
  }

  if (route[1] === 'songs') {
    const audio = typeof body.audioBase64 === 'string' ? Buffer.from(body.audioBase64, 'base64') : null;
    if (!audio?.length) {
      sendJson(res, 400, { error: 'audioBase64 must hold the audio file' });
      return true;
    }
    const durationMs = body.durationMs;
    if (!(typeof durationMs === 'number' && durationMs > 0 && durationMs <= MAX_SONG_MS)) {
      sendJson(res, 400, { error: `durationMs must be in (0, ${MAX_SONG_MS}]` });
      return true;
    }
    const stream = openEventStream(res);
    const song = createHash('sha256').update(audio).digest('hex');
    stream.send('progress', { progress: 0 });
    songs.set(song, durationMs);
    stream.send('progress', { progress: 1 });
    stream.send('song', { song, beats: 0, features: 'ready' });
    stream.end();
    return true;
  }

  let common: CommonRequest;
  let lo: number;
  let hi: number;
  try {
    common = readCommon(body);
    const starts = barStarts(common.timing, songs.get(common.song) as number);
    need(starts.length > 0, 'the timing has no bar inside the song');
    if (route[1] === 'regenerate') {
      const range = body.range;
      need(Array.isArray(range) && range.length === 2, 'range must be [bar0, bar1]');
      [lo, hi] = barRangeMs(starts, [Number(range[0]), Number(range[1])]);
      need(typeof body.context === 'string', 'context must be base64 events');
      base64ToInt32(body.context);
    } else {
      [lo, hi] = barRangeMs(starts, [0, starts.length]);
    }
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
    return true;
  }

  const id = `r${nextRequest++}`;
  const state = { cancelled: false };
  open.set(id, state);
  req.on('close', () => { state.cancelled = true; });
  const t0 = Date.now();
  const stream = openEventStream(res);
  stream.send('request', { request: id });
  // the mock is synchronous; a real engine streams candidates as they finish
  for (const c of mockCandidates(common, lo, hi)) {
    if (state.cancelled) break;
    stream.send('candidate', c);
  }
  if (state.cancelled) stream.send('error', { error: 'cancelled' });
  else stream.send('done', { done: true, ms: Date.now() - t0 });
  open.delete(id);
  stream.end();
  return true;
}
