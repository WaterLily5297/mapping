/**
 * Node worker threads for the Vibe Mapping v2 frame pipeline (pipeline.ts).
 *
 * A small pool of persistent workers (unref'd, so they never keep the process alive) runs stage A
 * on all but one worker and stage B on the last. The engine keeps its synchronous API: it blocks on
 * shared memory while the workers run ahead. When workers cannot be started (no worker script next
 * to this module, a bundler without it, too few cores) the factory returns null and the engine
 * computes every frame itself, with the same results.
 *
 * Node only: browser builds never import this module.
 */
import { existsSync } from 'node:fs';
import { availableParallelism, cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createPipelineJob, feedOf, type FrameFeedFactory, type PipelineParams } from './pipeline';

/** Worker script candidates next to this module: the bundled CLI ships `vibe-worker.mjs`. */
const WORKER_FILES = ['./vibe-worker.mjs', './pipeline-worker.ts'];

let pool: Worker[] | null = null;
let poolFailed = false;

function workerUrl(): URL | null {
  for (const f of WORKER_FILES) {
    const u = new URL(f, import.meta.url);
    try {
      if (u.protocol === 'file:' && existsSync(fileURLToPath(u))) return u;
    } catch {
      /* not a file URL */
    }
  }
  return null;
}

/**
 * A bundled worker (.mjs) starts as is. Running from TypeScript sources (tsx), a worker thread does
 * not inherit tsx's loader, so a one-line bootstrap registers it before importing the worker.
 */
function workerEntry(url: URL): URL | null {
  if (!url.pathname.endsWith('.ts')) return url;
  let api: string;
  try {
    api = import.meta.resolve('tsx/esm/api');
  } catch {
    return null;
  }
  const code = `import { register } from ${JSON.stringify(api)}; register(); await import(${JSON.stringify(url.href)});`;
  return new URL('data:text/javascript,' + encodeURIComponent(code));
}

function cores(): number {
  try {
    return availableParallelism();
  } catch {
    return cpus().length;
  }
}

/** Worker threads used by the pipeline (0 = sequential). Override with VIBE_WORKERS. */
export function pipelineWorkers(): number {
  const env = Number(process.env.VIBE_WORKERS);
  if (Number.isFinite(env) && process.env.VIBE_WORKERS !== '') return Math.max(0, Math.min(8, Math.floor(env)));
  // main thread + one stage-B worker + the rest for stage A, keeping one core in reserve on big machines
  return Math.max(0, Math.min(4, cores() - 1));
}

function getPool(): Worker[] | null {
  if (pool) return pool;
  if (poolFailed) return null;
  const n = pipelineWorkers();
  const url = n >= 2 ? workerUrl() : null;
  if (!url) {
    poolFailed = true;
    return null;
  }
  try {
    const entry = workerEntry(url);
    if (!entry) {
      poolFailed = true;
      return null;
    }
    pool = Array.from({ length: n }, () => {
      const w = new Worker(entry);
      w.unref();
      w.on('error', () => {
        poolFailed = true;
        pool = null;
      });
      return w;
    });
    return pool;
  } catch {
    poolFailed = true;
    return null;
  }
}

/** Frame-feed factory backed by Node worker threads (null when workers are unavailable). */
export const nodeFrameFeed: FrameFeedFactory = (L: Float32Array, R: Float32Array, params: PipelineParams) => {
  const workers = getPool();
  if (!workers) return null;
  const job = createPipelineJob(L, R, params);
  for (let i = 0; i < workers.length; i++) workers[i].postMessage({ role: i === workers.length - 1 ? 'B' : 'A', job });
  return feedOf(job);
};

/** Start the worker threads ahead of the first song (e.g. while audio is being decoded). */
export function warmFramePipeline(): boolean {
  return getPool() !== null;
}

/** Stop the pool (tests and long-lived hosts that want their threads back). */
export async function closeFramePipeline(): Promise<void> {
  const p = pool;
  pool = null;
  poolFailed = false;
  if (p) await Promise.all(p.map((w) => w.terminate()));
}
