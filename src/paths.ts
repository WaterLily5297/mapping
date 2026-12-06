/**
 * Where maniamap keeps its files, and the few commands that differ between Linux and Windows.
 *
 *              Linux                               Windows
 *   data       ~/.local/share/maniamap             %LOCALAPPDATA%\maniamap        (AI engines, LoRAs, uv)
 *   settings   ~/.config/maniamap                  %APPDATA%\maniamap
 *   logs       ~/.local/state/maniamap             %LOCALAPPDATA%\maniamap\logs
 *   command    ~/.local/bin/maniamap               %LOCALAPPDATA%\maniamap\bin\maniamap.cmd
 *   Python     <engine>/.venv/bin/python           <engine>\.venv\Scripts\python.exe
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

export const IS_WINDOWS = process.platform === 'win32';

/** the default data folder (engines and LoRAs are installed below it) */
export function dataHome(): string {
  return IS_WINDOWS ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'maniamap') : join(homedir(), '.local', 'share', 'maniamap');
}
/** maniamap's own tools folder (uv); MANIAMAP_HOME moves it */
export function toolsHome(): string { return process.env.MANIAMAP_HOME || dataHome(); }
export function configHome(): string {
  return IS_WINDOWS ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'maniamap') : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'maniamap');
}
export function logHome(): string {
  return IS_WINDOWS ? join(dataHome(), 'logs') : join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'maniamap');
}
/** the folder the installer puts the `maniamap` command in */
export function commandDir(): string { return IS_WINDOWS ? join(dataHome(), 'bin') : join(homedir(), '.local', 'bin'); }
/** a program file name (.exe on Windows) */
export const exe = (name: string) => (IS_WINDOWS ? `${name}.exe` : name);
/** the Python of a uv/venv environment in `dir` */
export function venvPython(dir: string): string {
  return IS_WINDOWS ? join(dir, '.venv', 'Scripts', 'python.exe') : join(dir, '.venv', 'bin', 'python');
}
/** is a command on PATH? */
export function hasCommand(cmd: string): boolean {
  const r = IS_WINDOWS ? spawnSync('where', [cmd], { stdio: 'ignore', windowsHide: true }) : spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
  return r.status === 0;
}
/** is `dir` one of the PATH entries? */
export function onPath(dir: string, path = process.env.PATH ?? process.env.Path ?? ''): boolean {
  const norm = (p: string) => (IS_WINDOWS ? p.replace(/[\\/]+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  return path.split(IS_WINDOWS ? ';' : ':').some((p) => p && norm(p) === norm(dir));
}
/** the command line that runs one of maniamap's setup scripts (scripts/<name>.sh or .ps1) */
export function scriptCommand(scriptsDir: string, name: string, args: string[] = []): { cmd: string; args: string[] } {
  return IS_WINDOWS
    ? { cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scriptsDir, `${name}.ps1`), ...args] }
    : { cmd: 'bash', args: [join(scriptsDir, `${name}.sh`), ...args] };
}
/** open a URL in the default browser; false if that could not be started */
export function openUrl(url: string, onError: () => void): void {
  // Windows: `start` is a cmd built-in; the empty "" is the window title
  const [cmd, args] = IS_WINDOWS ? ['cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`]] : ['xdg-open', [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: 'ignore', detached: !IS_WINDOWS, windowsHide: true, windowsVerbatimArguments: IS_WINDOWS }).on('error', onError).unref();
  } catch { onError(); }
}
/** what to tell the user to install a missing system tool */
export function installHint(tool: 'node' | 'ffmpeg' | 'git'): string {
  if (IS_WINDOWS) return { node: 'winget install OpenJS.NodeJS.LTS (version 20 or newer)', ffmpeg: 'winget install Gyan.FFmpeg', git: 'winget install Git.Git' }[tool];
  return { node: 'sudo apt install nodejs (version 20 or newer)', ffmpeg: 'sudo apt install ffmpeg', git: 'sudo apt install git' }[tool];
}
/**
 * stop a child process and everything it started. On Windows `taskkill /T` walks the tree. On Linux a child
 * spawned with `detached: true` leads its own process group and the signal goes to the whole group, so
 * grandchildren (pip, uv, Python workers) stop too; with `killAfterMs`, whatever is still in the group by
 * then gets SIGKILL. A child that leads no group of its own gets the signal alone, as before.
 */
export function killTree(child: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGTERM', killAfterMs?: number): void {
  if (!child) return;
  const pid = child.pid;
  if (IS_WINDOWS && pid) {
    const r = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    if (r.status === 0) return;
  }
  if (!IS_WINDOWS && pid && signalGroup(pid, signal)) {
    if (killAfterMs !== undefined) {
      // a deadline, not a wait: cleared as soon as every process holding the child's output has exited
      const deadline = setTimeout(() => signalGroup(pid, 'SIGKILL'), killAfterMs).unref();
      child.once('close', () => clearTimeout(deadline));
    }
    return;
  }
  try { child.kill(signal); } catch { /* gone */ }
}
/** signal process group `pgid`; false when no such group exists (not a group leader, or all exited) */
function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw e;
  }
}
/** the installer that comes with the app: install.sh on Linux, install.ps1 on Windows */
export function installerCommand(appRoot: string): { cmd: string; args: string[] } {
  return IS_WINDOWS
    ? { cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(appRoot, 'install.ps1')] }
    : { cmd: 'bash', args: [join(appRoot, 'install.sh')] };
}
/** the release package for this system */
export const RELEASE_ASSET = IS_WINDOWS ? /windows\.zip$/ : /linux\.tar\.gz$/;
