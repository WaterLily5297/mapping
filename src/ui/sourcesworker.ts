/// <reference lib="webworker" />
/** Background worker for Editor > Sources: the mix estimate takes seconds on a full song. */
import { mixEstimate } from '../automap/sources';

self.onmessage = (e: MessageEvent<{ pcm: Float32Array; rate: number }>) => {
  const post = (msg: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
  try { post({ ok: true, found: mixEstimate(e.data.pcm, e.data.rate) }); } catch (err) { post({ ok: false, error: (err as Error).message }); }
};
