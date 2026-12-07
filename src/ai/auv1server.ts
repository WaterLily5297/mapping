/**
 * `/api/auv1/*` routes of the local server (PHASE_R §4.2), streamed to the Editor as
 * Server-Sent Events (`src/sse.ts`).
 *
 * Engines:
 * - serve.py (`auv1bridge.ts`) when MANIAMAP_AUV1_ROOT points at a checkout with
 *   experiments/auv1/serve.py and its Python;
 * - the deterministic mock from `auv1.ts` when MANIAMAP_AUV1_MOCK=1 (status says device "mock");
 * - otherwise none: status reports `available: false` with the reason, generation answers 503.
 *
 * Requests are validated before anything runs: the lens and tension texts with the strict
 * `maniamap.lens` / `maniamap.tension` rules, the timing, keys, seed, candidates and bar range.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseLens, parseTensionCurve, type ChartLens, type TensionCurveFile } from '../analysis/lensformat';
import { openEventStream } from '../sse';
import {
  AUV1_MAX_CANDIDATES,
  barRangeMs,
  barStarts,
  base64ToInt32,
  mockCandidates,
  refProblem,
  type Auv1Candidate,
  type Auv1Done,
  type Auv1RedLine,
  type Auv1Ref,
  type Auv1Status,
} from './auv1';
import { Auv1Bridge, findAuv1Install, type Frame } from './auv1bridge';

/** A validated generation request, as the engines receive it. */
export interface EngineRequest {
  song: string;
  timing: Auv1RedLine[];
  keys: number;
  seed: number;
  candidates: number;
  lens: ChartLens;
  tension?: TensionCurveFile;
  /** [lo, hi) in ms of all bars of the song */
  extentMs: [number, number];
  /** regenerate only: [lo, hi) in ms of the range and the chart around it (base64 Int32Array) */
  rangeMs?: [number, number];
  context?: string;
  ref?: Auv1Ref;
}

export interface Auv1Engine {
  status(): Promise<Auv1Status>;
  /** Prepare a song's features once; resolves with its SHA-256 id. */
  prepareSong(audio: Buffer, audioName: string, durationMs: number, onProgress: (p: number) => void): Promise<{ song: string; beats: number }>;
  /** Run generate (no rangeMs) or regenerate; candidates are passed on as they arrive. */
  run(req: EngineRequest, onCandidate: (c: Auv1Candidate) => void): { id: string; done: Promise<Omit<Auv1Done, 'done'>> };
  cancel(id: string): Promise<void>;
}

/** The deterministic stand-in (MANIAMAP_AUV1_MOCK=1). */
export function mockEngine(): Auv1Engine {
  const cancelled = new Set<string>();
  let next = 1;
  return {
    status: async () => ({ available: true, device: 'mock', model_revision: 'mock' }),
    prepareSong: async (audio, _name, _duration, onProgress) => {
      onProgress(0);
      const song = createHash('sha256').update(audio).digest('hex');
      onProgress(1);
      return { song, beats: 0 };
    },
    run: (req, onCandidate) => {
      const id = `m${next++}`;
      const t0 = Date.now();
      const [lo, hi] = req.rangeMs ?? req.extentMs;
      const done = Promise.resolve().then(() => {
        for (const c of mockCandidates(req, lo, hi)) {
          if (cancelled.has(id)) throw new Error('cancelled');
          onCandidate(c);
        }
        // the mock does not read the reference; it reports what serve.py would apply by default
        const ref = req.ref ? { ref_applied: true, ref_strength: req.ref.strength ?? req.lens.reference.strength * 2, ref_dropped_bars: 0, ref_style: [0, 0, 0, 0, 0] } : {};
        return { ms: Date.now() - t0, ...ref };
      });
      return { id, done };
    },
    cancel: async (id) => { cancelled.add(id); },
  };
}

/** serve.py over the framed stdio protocol (`auv1bridge.ts`). */
export function bridgeEngine(bridge: Auv1Bridge): Auv1Engine {
  return {
    status: async () => {
      let out: Auv1Status | null = null;
      await bridge.request('status', {}, (f) => {
        if (f.type !== 'status') return false;
        out = {
          available: f.available === true,
          ...(typeof f.problem === 'string' ? { problem: f.problem } : {}),
          device: String(f.device ?? ''),
          model_revision: String(f.model_revision ?? ''),
        };
        return true;
      }).done;
      if (!out) throw new Error('serve.py did not answer the status request');
      return out;
    },
    prepareSong: async (audio, audioName, durationMs, onProgress) => {
      const sha = createHash('sha256').update(audio).digest('hex');
      const dir = mkdtempSync(join(tmpdir(), 'maniamap-auv1-'));
      const path = join(dir, basename(audioName).replace(/[^\w.\- ]/g, '_') || 'audio');
      writeFileSync(path, audio);
      let beats = 0;
      try {
        await bridge.request('songs', { audio_path: path, audio_sha256: sha, duration_ms: durationMs }, (f) => {
          if (f.type === 'progress' && typeof f.progress === 'number') onProgress(f.progress);
          if (f.type !== 'song') return false;
          if (f.song !== sha) throw new Error(`serve.py prepared ${String(f.song)} instead of ${sha}`);
          beats = Number(f.beats ?? 0);
          return true;
        }).done;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      return { song: sha, beats };
    },
    run: (req, onCandidate) => {
      let result: Omit<Auv1Done, 'done'> = { ms: 0 };
      const body: Record<string, unknown> = {
        song: req.song,
        timing: req.timing,
        keys: req.keys,
        lens: req.lens,
        seed: req.seed,
        candidates: req.candidates,
      };
      if (req.tension !== undefined) body.tension = req.tension;
      if (req.ref) body.ref = req.ref;
      if (req.rangeMs) {
        body.range_ms = req.rangeMs;
        body.context = req.context;
      }
      const { id, done } = bridge.request(req.rangeMs ? 'regenerate' : 'generate', body, (f: Frame) => {
        if (f.type === 'candidate') {
          onCandidate({
            k: Number(f.k),
            score: Number(f.score),
            warnings: Array.isArray(f.warnings) ? f.warnings.map(String) : [],
            events: String(f.events ?? ''),
          });
          return false;
        }
        if (f.type !== 'done') return false;
        result = { ms: Number(f.ms ?? 0) };
        if (typeof f.ref_applied === 'boolean') {
          result.ref_applied = f.ref_applied;
          if (typeof f.ref_strength === 'number') result.ref_strength = f.ref_strength;
          if (typeof f.ref_dropped_bars === 'number') result.ref_dropped_bars = f.ref_dropped_bars;
          if (Array.isArray(f.ref_style)) result.ref_style = f.ref_style.map(Number);
        }
        return true;
      });
      return { id, done: done.then(() => result) };
    },
    cancel: (id) => bridge.cancel(id),
  };
}

export type EngineChoice = Auv1Engine | { problem: string };

/** Pick the engine from the environment: the mock, serve.py, or none with the reason. */
export function engineFromEnv(env: NodeJS.ProcessEnv = process.env): EngineChoice {
  if (env.MANIAMAP_AUV1_MOCK === '1') return mockEngine();
  const install = findAuv1Install(env);
  if (!install.available) return { problem: install.problem ?? 'auv1 is not set up here.' };
  return bridgeEngine(new Auv1Bridge(install));
}

export interface Auv1Deps {
  readBody: (req: IncomingMessage, limit?: number) => Promise<string>;
  sendJson: (res: ServerResponse, code: number, body: unknown) => void;
  engine: EngineChoice;
}

/** Songs prepared in this server's lifetime: SHA-256 -> duration in ms (as the Editor decoded it). */
const songs = new Map<string, number>();
/** Bars are listed up to this length; longer songs are refused. */
const MAX_SONG_MS = 60 * 60 * 1000;
/** Open generation requests by the id sent to the Editor, for /cancel. */
const open = new Map<string, { engine: Auv1Engine; engineId: string }>();
let nextRequest = 1;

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

function readRequest(body: Record<string, unknown>, regenerate: boolean): EngineRequest {
  const { song, keys, seed, candidates } = body;
  need(typeof song === 'string' && /^[0-9a-f]{64}$/.test(song), 'song must be the audio SHA-256 returned by /api/auv1/songs');
  need(songs.has(song), 'this song has not been prepared yet (POST /api/auv1/songs first)');
  need(typeof keys === 'number' && Number.isInteger(keys) && keys >= 1 && keys <= 18, 'keys must be an integer 1..18');
  need(typeof seed === 'number' && Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'seed must be an integer 0..2^32-1');
  need(typeof candidates === 'number' && Number.isInteger(candidates) && candidates >= 1 && candidates <= AUV1_MAX_CANDIDATES, `candidates must be an integer 1..${AUV1_MAX_CANDIDATES}`);
  need(typeof body.lens === 'string', 'lens must be maniamap.lens text');
  const lens = parseLens(body.lens).value;
  let tension: TensionCurveFile | undefined;
  if (body.tension !== undefined) {
    need(typeof body.tension === 'string', 'tension must be maniamap.tension text');
    tension = parseTensionCurve(body.tension).value;
  }
  const timing = readTiming(body.timing);
  const starts = barStarts(timing, songs.get(song) as number);
  need(starts.length > 0, 'the timing has no bar inside the song');
  const req: EngineRequest = { song, timing, keys, seed, candidates, lens, tension, extentMs: barRangeMs(starts, [0, starts.length]) };
  if (body.ref !== undefined) {
    const problem = refProblem(body.ref);
    if (problem !== null) throw new BadRequest(problem);
    req.ref = body.ref as Auv1Ref;
  }
  if (regenerate) {
    const range = body.range;
    need(Array.isArray(range) && range.length === 2, 'range must be [bar0, bar1]');
    req.rangeMs = barRangeMs(starts, [Number(range[0]), Number(range[1])]);
    need(typeof body.context === 'string', 'context must be base64 events');
    base64ToInt32(body.context);
    req.context = body.context;
  }
  return req;
}

const unavailable = (problem: string): Auv1Status => ({ available: false, problem, device: 'none', model_revision: '' });

/** Handle `/api/auv1/*`. Returns false when the path is not one of these routes. */
export async function handleAuv1Api(req: IncomingMessage, res: ServerResponse, path: string, deps: Auv1Deps): Promise<boolean> {
  const { sendJson } = deps;
  const choice = deps.engine;
  if (path === '/api/auv1/status' && req.method === 'GET') {
    if ('problem' in choice) sendJson(res, 200, unavailable(choice.problem));
    else {
      let status: Auv1Status;
      try {
        status = await choice.status();
      } catch (err) {
        status = unavailable((err as Error).message);
      }
      sendJson(res, 200, status);
    }
    return true;
  }
  if (path === '/api/auv1/cancel' && req.method === 'POST') {
    const body = JSON.parse((await deps.readBody(req, 4096)) || '{}') as { request?: unknown };
    const r = typeof body.request === 'string' ? open.get(body.request) : undefined;
    if (!r) {
      sendJson(res, 404, { error: 'no such request' });
      return true;
    }
    await r.engine.cancel(r.engineId);
    sendJson(res, 200, { cancelled: true });
    return true;
  }
  const route = /^\/api\/auv1\/(songs|generate|regenerate)$/.exec(path);
  if (!route || req.method !== 'POST') return false;
  if ('problem' in choice) {
    sendJson(res, 503, { error: choice.problem });
    return true;
  }
  const engine = choice;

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
    const durationMs = body.durationMs;
    if (!audio?.length) {
      sendJson(res, 400, { error: 'audioBase64 must hold the audio file' });
      return true;
    }
    if (!(typeof durationMs === 'number' && durationMs > 0 && durationMs <= MAX_SONG_MS)) {
      sendJson(res, 400, { error: `durationMs must be in (0, ${MAX_SONG_MS}]` });
      return true;
    }
    const stream = openEventStream(res);
    try {
      const { song, beats } = await engine.prepareSong(audio, String(body.audioName ?? 'audio'), durationMs, (progress) => stream.send('progress', { progress }));
      songs.set(song, durationMs);
      stream.send('song', { song, beats, features: 'ready' });
    } catch (err) {
      stream.send('error', { error: (err as Error).message });
    }
    stream.end();
    return true;
  }

  let request: EngineRequest;
  try {
    request = readRequest(body, route[1] === 'regenerate');
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
    return true;
  }

  const id = `r${nextRequest++}`;
  const t0 = Date.now();
  const stream = openEventStream(res);
  stream.send('request', { request: id });
  const run = engine.run(request, (c) => stream.send('candidate', c));
  open.set(id, { engine, engineId: run.id });
  // the Editor closed the stream (Esc or a new request): stop the work it no longer reads
  res.on('close', () => {
    if (!open.has(id)) return;
    engine.cancel(run.id).catch((err: Error) => console.error(`auv1: cancelling ${id} failed: ${err.message}`));
  });
  try {
    const result = await run.done;
    stream.send('done', { ...result, done: true, ms: result.ms || Date.now() - t0 });
  } catch (err) {
    stream.send('error', { error: (err as Error).message });
  }
  open.delete(id);
  stream.end();
  return true;
}
