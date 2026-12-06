/**
 * Node side of the auv1 inference process (PHASE_R §4.1): `experiments/auv1/serve.py` runs as a
 * long-lived child (`python -m experiments.auv1.serve`), loads the model once, and talks over
 * stdin/stdout in frames: a 4-byte big-endian uint32 length, then that many bytes of UTF-8 JSON
 * (at most 64 MiB). Every request carries `request: <id>`; every reply carries the same
 * `request` and a `type` (`status`, `progress`, `song`, `candidate`, `done`, `cancelled`,
 * `error`), so several requests can be in flight and one can be cancelled. When the process
 * exits, every open request fails with the reason (exit code or signal and the last stderr
 * lines), never silently.
 *
 * The child is spawned with an argument array from validated absolute paths. This module
 * imports nothing from `src/analysis/feel*` or `src/vibe/`.
 *
 * Wire format as described by the serve.py author (2026-12-06); tested here against a framed
 * stub, not against the real serve.py.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { venvPython, killTree } from '../paths';

export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME_BYTES) throw new Error(`frame of ${body.length} bytes is over the ${MAX_FRAME_BYTES} byte limit`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Incremental frame reader: feed it stdout chunks of any size; it calls onFrame per complete frame. */
export function frameReader(onFrame: (message: unknown) => void): (chunk: Buffer) => void {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame length ${len} is over the ${MAX_FRAME_BYTES} byte limit (corrupted stream?)`);
      if (buf.length < 4 + len) return;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      onFrame(JSON.parse(body));
    }
  };
}

// ---------------------------------------------------------------- install discovery

export interface Auv1Install {
  available: boolean;
  problem?: string;
  /** the checkout that holds experiments/auv1/serve.py (the child's working directory) */
  root: string;
  /** the Python interpreter */
  python: string;
  /** serve.py options, one array element each */
  args: string[];
}

const SETUP_HINT = 'Set MANIAMAP_AUV1_ROOT to the folder that holds experiments/auv1/serve.py (and MANIAMAP_AUV1_PYTHON if its Python is not in that folder\'s .venv).';

function isFile(p: string): boolean {
  return existsSync(p) && statSync(p).isFile();
}

function absolute(env: NodeJS.ProcessEnv, name: string): string | null | Error {
  const v = env[name];
  if (!v) return null;
  return isAbsolute(v) ? resolve(v) : new Error(`${name} must be an absolute path (got ${v}).`);
}

/**
 * Find serve.py and its Python from the environment; nothing is guessed outside these paths.
 * MANIAMAP_AUV1_ROOT (required), MANIAMAP_AUV1_PYTHON, MANIAMAP_AUV1_PHASE_L / _PHASE_R
 * (checkpoints), MANIAMAP_AUV1_AUDIO_CACHE (folder), MANIAMAP_AUV1_DEVICE (cpu | cuda).
 */
export function findAuv1Install(env: NodeJS.ProcessEnv = process.env): Auv1Install {
  const none = (problem: string): Auv1Install => ({ available: false, problem, root: '', python: '', args: [] });
  const root = absolute(env, 'MANIAMAP_AUV1_ROOT');
  if (root === null) return none(`auv1 is not set up here. ${SETUP_HINT}`);
  if (root instanceof Error) return none(root.message);
  const py = absolute(env, 'MANIAMAP_AUV1_PYTHON');
  if (py instanceof Error) return none(py.message);
  const python = py ?? venvPython(root);
  const args: string[] = ['-m', 'experiments.auv1.serve'];
  for (const [name, flag] of [['MANIAMAP_AUV1_PHASE_L', '--phase-l'], ['MANIAMAP_AUV1_PHASE_R', '--phase-r'], ['MANIAMAP_AUV1_AUDIO_CACHE', '--audio-cache']] as const) {
    const p = absolute(env, name);
    if (p instanceof Error) return none(p.message);
    if (p) args.push(flag, p);
  }
  const device = env.MANIAMAP_AUV1_DEVICE;
  if (device) {
    if (device !== 'cpu' && device !== 'cuda') return none(`MANIAMAP_AUV1_DEVICE must be cpu or cuda (got ${device}).`);
    args.push('--device', device);
  }
  const script = join(root, 'experiments', 'auv1', 'serve.py');
  if (!isFile(script)) return { ...none(`experiments/auv1/serve.py was not found in ${root}. ${SETUP_HINT}`), root, python };
  if (!isFile(python)) return { ...none(`No Python interpreter at ${python}. ${SETUP_HINT}`), root, python };
  return { available: true, root, python, args };
}

// ---------------------------------------------------------------- the process

export type Frame = Record<string, unknown> & { type?: string; request?: string };

interface Pending {
  onFrame: (frame: Frame) => boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * One serve.py process shared by all requests, started on first use. `request` sends a frame
 * and routes every reply with the same `request` id to `onFrame` until it returns true.
 * A reply of type `error` rejects the request with its reason.
 */
export class Auv1Bridge {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<string, Pending>();
  private stderrTail: string[] = [];
  private nextId = 1;

  constructor(private readonly install: Auv1Install, private readonly env: NodeJS.ProcessEnv = {}) {
    if (!install.available) throw new Error(install.problem);
  }

  private start(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(this.install.python, this.install.args, {
      cwd: this.install.root,
      env: { ...process.env, ...this.env, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const read = frameReader((msg) => this.route(msg as Frame));
    child.stdout?.on('data', (chunk: Buffer) => {
      try {
        read(chunk);
      } catch (err) {
        this.fail(`serve.py sent an unreadable frame: ${(err as Error).message}`);
        killTree(child);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (text: string) => {
      this.stderrTail.push(...text.split(/\r?\n/).filter(Boolean));
      if (this.stderrTail.length > 40) this.stderrTail = this.stderrTail.slice(-40);
    });
    child.stdin?.on('error', (err) => this.fail(`cannot write to serve.py: ${err.message}`));
    child.on('error', (err) => {
      this.child = null;
      this.fail(`serve.py could not start: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      this.child = null;
      this.fail(`serve.py exited (${signal ? `signal ${signal}` : `code ${code}`})${this.stderrTail.length ? `: ${this.stderrTail.slice(-5).join(' | ')}` : ''}`);
    });
    this.child = child;
    return child;
  }

  private route(frame: Frame): void {
    const id = typeof frame?.request === 'string' ? frame.request : null;
    const p = id ? this.pending.get(id) : undefined;
    if (!id || !p) {
      this.stderrTail.push(`reply for an unknown request: ${JSON.stringify(frame).slice(0, 200)}`);
      return;
    }
    if (frame.type === 'error') {
      this.pending.delete(id);
      p.reject(new Error(typeof frame.error === 'string' ? frame.error : 'serve.py reported an error without a reason'));
      return;
    }
    let finished: boolean;
    try {
      finished = p.onFrame(frame);
    } catch (err) {
      this.pending.delete(id);
      p.reject(err as Error);
      return;
    }
    if (finished) {
      this.pending.delete(id);
      p.resolve();
    }
  }

  private fail(reason: string): void {
    const open = [...this.pending.values()];
    this.pending.clear();
    for (const p of open) p.reject(new Error(reason));
  }

  /** Send one request; `done` resolves when `onFrame` says it is finished. */
  request(op: string, body: Record<string, unknown>, onFrame: (frame: Frame) => boolean): { id: string; done: Promise<void> } {
    const child = this.start();
    const id = `q${this.nextId++}`;
    const done = new Promise<void>((resolve, reject) => {
      this.pending.set(id, { onFrame, resolve, reject });
    });
    child.stdin?.write(encodeFrame({ ...body, op, request: id }));
    return { id, done };
  }

  /** Ask serve.py to stop a request; resolves when it confirms. */
  async cancel(target: string): Promise<void> {
    if (!this.pending.has(target)) return;
    await this.request('cancel', { target_request: target }, (f) => f.type === 'cancelled').done;
    const p = this.pending.get(target);
    if (p) {
      this.pending.delete(target);
      p.reject(new Error('cancelled'));
    }
  }

  /** Stop the process; open requests fail with the reason. */
  close(): void {
    if (this.child) killTree(this.child);
  }
}
