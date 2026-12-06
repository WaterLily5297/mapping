/** Start and read a separation job from the local app server. */
import type { SeparationMode } from '../automap/instrumentparts';
import { readEvents } from './sseclient';

export const SEPARATION_HEADERS = { 'x-maniamap': '1', 'content-type': 'application/json' };
export interface SeparationStatus { available: boolean; problem?: string; setup?: string | null }
interface JobStatus { state: string; progress: number; seconds: number; error?: string; parts: string[]; info?: { model?: string; device?: string } }

export async function separationStatus(): Promise<SeparationStatus | null> {
  try {
    const r = await fetch('api/separation/status', { headers: SEPARATION_HEADERS });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

export async function separateSong(song: { name: string; bytes: Uint8Array }, parts: SeparationMode, onStart: (id: string) => void, onProgress: (job: JobStatus) => void) {
  let s = '';
  for (let i = 0; i < song.bytes.length; i += 0x8000) s += String.fromCharCode(...song.bytes.subarray(i, i + 0x8000));
  const r = await fetch('api/separation/jobs', { method: 'POST', headers: SEPARATION_HEADERS, body: JSON.stringify({ audioName: song.name, audioBase64: btoa(s), parts }) });
  const started = await r.json() as { id?: string; error?: string };
  if (!r.ok || !started.id) throw new Error(started.error ?? `HTTP ${r.status}`);
  onStart(started.id);
  const url = `api/separation/jobs/${started.id}`;
  // the server pushes a status event whenever the job changes and closes the stream when it ends
  const last = await readEvents(`${url}/events`, { headers: SEPARATION_HEADERS }, (e) => {
    if (e.event !== 'status') return false;
    const job = JSON.parse(e.data) as JobStatus;
    if (job.state !== 'running') return true;
    onProgress(job);
    return false;
  });
  if (!last) throw new Error('The separation progress stream closed before the job finished.');
  const job = JSON.parse(last.data) as JobStatus;
  if (job.state !== 'done') throw new Error(job.error ?? job.state);
  const files = await Promise.all(job.parts.map(async (part) => {
    const file = await fetch(`${url}/${part}`, { headers: SEPARATION_HEADERS });
    if (!file.ok) throw new Error(`Could not read the ${part} stem (HTTP ${file.status}).`);
    return [part, new Uint8Array(await file.arrayBuffer())] as const;
  }));
  return { files: Object.fromEntries(files), info: job.info };
}
