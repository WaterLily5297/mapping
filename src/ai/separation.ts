/**
 * Bridge to voice and background separation (Demucs, MIT; https://github.com/facebookresearch/demucs),
 * for Editor > Sources and `maniamap separate`. Installed separately with scripts/setup-separation.sh
 * (or .ps1); separation runs scripts/sep/separate.py in that environment, on this computer.
 *
 * Output: vocals.flac (the human voice) and background.flac (the mix minus the vocals, so the two add
 * up to the song exactly); with parts "all" also drums, bass and other; "instruments" adds guitar and piano.
 */
import { cpuThreadEnv } from './mapperatorinator';
import { pickDir, readConfig } from '../config';
import { dataHome, venvPython, killTree } from '../paths';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { INSTRUMENT_PARTS, type SeparationMode } from '../automap/instrumentparts';

export interface SeparationInstall { dir: string; python: string; available: boolean; problem?: string }

export function defaultSeparationDir(): string {
  return pickDir(process.env.MANIAMAP_SEPARATION_DIR, readConfig().separationDir, join(dataHome(), 'Separation'));
}

export function findSeparationInstall(dir = defaultSeparationDir()): SeparationInstall {
  const python = venvPython(dir);
  const fix = 'Run: maniamap setup separation   (or set MANIAMAP_SEPARATION_DIR)';
  if (!existsSync(python)) return { dir, python, available: false, problem: `Voice and background separation is not set up (no Python environment in ${dir}). ${fix}` };
  if (!existsSync(join(dir, 'models', 'READY'))) return { dir, python, available: false, problem: `The separation model is not downloaded yet (${join(dir, 'models')}). ${fix}` };
  return { dir, python, available: true };
}

export interface SeparationResult {
  /** written files by part: vocals, background (and drums, bass, other with parts "all") */
  files: Record<string, string>;
  info: { model?: string; device?: string; seconds?: number; duration?: number };
  log: string[];
}
export interface SeparationJob { child: ChildProcess; done: Promise<SeparationResult>; cancel(): void; progress(): number }

/** the lines separate.py prints, read */
export function parseSeparationLine(line: string): { progress?: number; output?: { part: string; path: string }; info?: SeparationResult['info'] } {
  let m = /^SEP-PROGRESS ([\d.]+)$/.exec(line);
  if (m) return { progress: Math.max(0, Math.min(1, Number(m[1]))) };
  m = /^SEP-OUTPUT (.+[\\/]([a-z]+)\.flac)$/.exec(line);
  if (m) return { output: { part: m[2], path: m[1] } };
  m = /^SEP-INFO (\{.*\})$/.exec(line);
  if (m) { try { return { info: JSON.parse(m[1]) }; } catch { return {}; } }
  return {};
}

export function runSeparation(audioPath: string, outDir: string, runner: string, opts: { parts?: SeparationMode; device?: 'auto' | 'cpu' | 'cuda'; onProgress?: (progress: number) => void } = {}, onLog: (line: string) => void = () => {}, install = findSeparationInstall()): SeparationJob {
  if (!install.available) throw new Error(install.problem);
  if (!existsSync(audioPath)) throw new Error(`audio not found: ${audioPath}`);
  const child = spawn(install.python, [runner, audioPath, '--out', outDir, '--parts', opts.parts ?? 'voice', '--device', opts.device ?? 'auto'], {
    env: { ...process.env, ...cpuThreadEnv(), PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const log: string[] = [];
  const files: Record<string, string> = {};
  let info: SeparationResult['info'] = {};
  let progress = 0;
  const take = (raw: string) => {
    const line = raw.trimEnd();
    if (!line) return;
    const p = parseSeparationLine(line);
    if (p.progress !== undefined) { progress = p.progress; opts.onProgress?.(progress); return; }
    if (p.output) files[p.output.part] = p.output.path;
    if (p.info) info = p.info;
    log.push(line);
    if (log.length > 400) log.shift();
    onLog(line);
  };
  for (const input of [child.stdout!, child.stderr!]) createInterface({ input }).on('line', take);
  let cancelled = false;
  const done = new Promise<SeparationResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (cancelled) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error(`separation exited with code ${code}:\n${log.slice(-10).join('\n')}`));
      const expected = opts.parts === 'instruments' ? [...INSTRUMENT_PARTS, 'background'] : opts.parts === 'all' ? ['vocals', 'background', 'drums', 'bass', 'other'] : ['vocals', 'background'];
      const missing = expected.filter((part) => !files[part]);
      if (missing.length) return reject(new Error(`separation did not write ${missing.join(', ')}:\n${log.slice(-8).join('\n')}`));
      resolve({ files, info, log });
    });
  });
  return { child, done, cancel: () => { cancelled = true; killTree(child); }, progress: () => progress };
}
