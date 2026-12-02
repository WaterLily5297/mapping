/**
 * Worker-thread entry of the Vibe Mapping v2 frame pipeline (Node). Runs stage A or stage B of
 * one song at a time, then helps the engine until the song is done (see pipeline.ts). Results go
 * to shared memory, never through messages.
 */
import { parentPort } from 'node:worker_threads';
import { runStageA, runStageB, type PipelineJob } from './pipeline';

parentPort?.on('message', (m: { role: 'A' | 'B'; job: PipelineJob }) => {
  try {
    if (m.role === 'A') runStageA(m.job);
    else runStageB(m.job);
  } catch {
    /* the stage already flagged the failure in shared memory; the engine falls back */
  }
});
