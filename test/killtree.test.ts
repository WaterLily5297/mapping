import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import { IS_WINDOWS, killTree } from '../src/paths';

/** the first line the child prints (it prints it once its own children are running) */
const firstLine = async (child: ChildProcess) => (await once(createInterface({ input: child.stdout! }), 'line'))[0] as string;
/** resolves when the child and every process holding its stdout/stderr have exited */
const closed = (child: ChildProcess) => once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;

describe.runIf(!IS_WINDOWS)('killTree on Linux', () => {
  it('stops a detached child and what it started (a setup script and its uv/pip)', async () => {
    // the grandchild sleep holds the stdout pipe: 'close' fires only once it is gone too
    const child = spawn('sh', ['-c', 'sleep 30 & echo started; wait'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    expect(await firstLine(child)).toBe('started');
    const done = closed(child);
    killTree(child);
    const [, signal] = await done;
    expect(signal).toBe('SIGTERM');
  });

  it('sends SIGKILL after the deadline to a process that ignores SIGTERM', async () => {
    const child = spawn('sh', ['-c', "sh -c 'trap \"\" TERM; echo ready; sleep 30' & wait"], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    expect(await firstLine(child)).toBe('ready');
    const done = closed(child);
    const t0 = performance.now();
    killTree(child, 'SIGTERM', 300);
    await done;
    // SIGTERM stopped the outer shell only; the sleep that ignores it held the pipe until the SIGKILL
    expect(performance.now() - t0).toBeGreaterThanOrEqual(250);
  });

  it('signals only the child itself when it leads no process group of its own', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    await once(child, 'spawn');
    const done = closed(child);
    killTree(child);
    const [, signal] = await done;
    expect(signal).toBe('SIGTERM');
  });
});
