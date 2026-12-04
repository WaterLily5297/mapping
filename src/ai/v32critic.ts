/** Run one teacher-forced Mapperatorinator process for the complete candidate set. */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildArgs, cpuThreadEnv, type AiInstall, type AiOptions } from './mapperatorinator';

const execFileAsync = promisify(execFile);
const CONDITION_ARGS = new Set([
  'keycount', 'difficulty', 'hold_note_ratio', 'scroll_speed_ratio', 'year', 'cfg_scale',
  'device', 'lookback', 'lookahead', 'seed', 'descriptors', 'negative_descriptors',
  'start_time', 'end_time', 'lora_path', 'mapper_id',
]);

/** The scoring prompt uses the same serialized conditions as generation. */
export function v32CriticOverrides(opts: AiOptions, work: string): string[] {
  return buildArgs(opts, work).slice(1).filter((override) => CONDITION_ARGS.has(override.split('=', 1)[0]));
}

export async function scoreV32Candidates(osuTexts: string[], opts: AiOptions, install: AiInstall, o: {
  script: string; range?: { lo: number; hi: number }; signal?: AbortSignal;
}): Promise<number[]> {
  const work = await mkdtemp(join(tmpdir(), 'maniamap-critic-'));
  try {
    const files = osuTexts.map((_, i) => join(work, `candidate-${i + 1}.osu`));
    await Promise.all(files.map((path, i) => writeFile(path, osuTexts[i], 'utf8')));
    const args = [o.script, '--audio', resolve(opts.audioPath), '--model', opts.model ?? 'v32', '--osu', ...files];
    const lo = o.range?.lo ?? opts.startTime;
    const hi = o.range?.hi ?? opts.endTime;
    if (lo !== undefined) args.push('--start', String(Math.ceil(lo)));
    if (hi !== undefined && Number.isFinite(hi)) args.push('--end', String(Math.ceil(hi)));
    for (const override of v32CriticOverrides(opts, work)) args.push('--override', override);
    const { stdout } = await execFileAsync(install.python, args, {
      env: { ...process.env, ...cpuThreadEnv(), MAPPERATORINATOR_DIR: resolve(install.dir), TOKENIZERS_PARALLELISM: 'false' },
      signal: o.signal, timeout: 15 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
    }).catch((error: Error & { stderr?: string }) => {
      const reason = error.stderr?.trim().slice(-2000);
      throw new Error(`V32 critic failed: ${reason || error.message}`, { cause: error });
    });
    return stdout.trim().split(/\r?\n/).map((line, i) => {
      const row = JSON.parse(line) as { mean_relative_surprisal?: unknown; tokens?: unknown };
      if (typeof row.mean_relative_surprisal !== 'number' || typeof row.tokens !== 'number' || row.tokens <= 0) {
        throw new Error(`V32 critic found no scored hit-object or column tokens in candidate ${i + 1}.`);
      }
      return row.mean_relative_surprisal;
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
