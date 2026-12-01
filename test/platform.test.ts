import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { checkPlatform, checkBrowserPlatform } from '../src/platform';
import { onPath, venvPython, scriptCommand, installerCommand, IS_WINDOWS, RELEASE_ASSET } from '../src/paths';

describe('supported systems', () => {
  it('accepts Linux and Windows', () => {
    expect(checkPlatform('linux', 'Linux version 6.12.0-amd64 (debian-kernel@lists.debian.org)', {})).toEqual({ ok: true });
    expect(checkPlatform('win32')).toEqual({ ok: true });
  });
  it('refuses other systems, and points WSL and Cygwin to the Windows version', () => {
    for (const p of ['cygwin', 'darwin', 'freebsd']) expect(checkPlatform(p).ok, p).toBe(false);
    const wsl = checkPlatform('linux', 'Linux version 5.15.153.1-microsoft-standard-WSL2', {});
    expect(!wsl.ok && wsl.reason).toMatch(/Windows version/);
    expect(checkPlatform('linux', '', { WSL_DISTRO_NAME: 'Debian' }).ok).toBe(false);
  });
  it('the browser app runs on Windows and Linux browsers', () => {
    expect(checkBrowserPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/140.0', platform: 'Win32' }).ok).toBe(true);
    expect(checkBrowserPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0', platform: 'Linux x86_64' }).ok).toBe(true);
  });
  it('this system passes the real check', async () => {
    const { checkThisSystem } = await import('../src/platform-node');
    expect(checkThisSystem().ok).toBe(true);
  });
  it('every entry point checks it', () => {
    const cli = readFileSync('src/cli.ts', 'utf8');
    // three independent server/CLI checks: start-up, server start, every API request
    expect(cli.match(/checkThisSystem\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(readFileSync('index.html', 'utf8')).toContain('/src/ui/boot.ts');
    for (const f of ['install.sh', 'scripts/setup-mapperatorinator.sh', 'scripts/setup-mug-diffusion.sh', 'scripts/setup-separation.sh', 'scripts/release.sh']) expect(readFileSync(f, 'utf8'), f).toContain('linux-only.sh');
    expect(JSON.parse(readFileSync('package.json', 'utf8')).os).toEqual(['linux', 'win32']);
  });
});

describe('Linux and Windows paths', () => {
  it('finds the engine Python where uv puts it', () => {
    expect(venvPython('E').replace(/\\/g, '/')).toBe(IS_WINDOWS ? 'E/.venv/Scripts/python.exe' : 'E/.venv/bin/python');
  });
  it('runs the setup script for this system', () => {
    const s = scriptCommand('S', 'setup-mapperatorinator', ['--cpu']);
    if (IS_WINDOWS) {
      expect(s.cmd).toBe('powershell.exe');
      expect(s.args.slice(-2)).toEqual([expect.stringMatching(/setup-mapperatorinator\.ps1$/), '--cpu']);
    } else expect(s).toEqual({ cmd: 'bash', args: [expect.stringMatching(/setup-mapperatorinator\.sh$/), '--cpu'] });
    expect(installerCommand('A').args.join(' ')).toMatch(IS_WINDOWS ? /install\.ps1$/ : /install\.sh$/);
    expect(RELEASE_ASSET.test(IS_WINDOWS ? 'maniamap-1.6.0-windows.zip' : 'maniamap-1.6.0-linux.tar.gz')).toBe(true);
  });
  it('reads PATH the way the system writes it', () => {
    if (IS_WINDOWS) {
      expect(onPath('C:\\Users\\a\\AppData\\Local\\maniamap\\bin', 'C:\\Windows;c:\\users\\a\\appdata\\local\\maniamap\\bin\\')).toBe(true);
    } else {
      expect(onPath('/home/a/.local/bin', '/usr/bin:/home/a/.local/bin/')).toBe(true);
      expect(onPath('/home/a/.local/bin', '/usr/bin:/home/a/.local/binx')).toBe(false);
    }
  });
  it('every Linux setup script has a Windows version, and the Windows package has its installer', () => {
    for (const f of ['install', 'scripts/setup-mapperatorinator', 'scripts/setup-mug-diffusion', 'scripts/setup-separation', 'scripts/lib/ensure-uv']) {
      expect(existsSync(`${f}.sh`), `${f}.sh`).toBe(true);
      expect(existsSync(`${f}.ps1`), `${f}.ps1`).toBe(true);
    }
    expect(existsSync('install.cmd')).toBe(true);
    expect(existsSync('assets/maniamap.ico')).toBe(true);
    const rel = readFileSync('scripts/release.sh', 'utf8');
    for (const f of ['install.ps1', 'install.cmd', 'setup-mapperatorinator.ps1', 'setup-mug-diffusion.ps1', 'setup-separation.ps1', 'scripts/sep', 'ensure-uv.ps1', 'windows.zip']) expect(rel, f).toContain(f);
  });
  it('the Windows scripts are plain ASCII (Windows PowerShell 5.1 reads files without a BOM as ANSI)', () => {
    for (const f of ['install.ps1', 'install.cmd', 'scripts/setup-mapperatorinator.ps1', 'scripts/setup-mug-diffusion.ps1', 'scripts/setup-separation.ps1', 'scripts/lib/ensure-uv.ps1']) {
      expect(/^[\x00-\x7f]*$/.test(readFileSync(f, 'utf8')), f).toBe(true);
    }
  });
});

describe('fetching charts with irregular timing', async () => {
  const { timingComplexity, matches } = await import('../src/data/fetch');
  const chart = (lines: string[]) => `[General]\nMode: 3\n\n[TimingPoints]\n${lines.join('\n')}\n\n[HitObjects]\n`;
  it('tells odd meters, many tempo changes and wide BPM ranges from a steady 4/4', () => {
    expect(timingComplexity(chart(['0,500,4,1,0,60,1,0', '10000,-100,4,1,0,60,0,0'])).complex).toBe(false);
    expect(timingComplexity(chart(['0,500,7,1,0,60,1,0'])).meters).toEqual([7]);
    expect(timingComplexity(chart(['0,500,4,1,0,60,1,0', '9000,375,4,1,0,60,1,0'])).complex).toBe(true); // 120 -> 160 BPM
    expect(timingComplexity(chart(Array.from({ length: 9 }, (_, i) => `${i * 1000},${500 + (i % 2)},4,1,0,60,1,0`))).redLines).toBe(9);
  });
  it('a listed set is always taken (mania only); otherwise complex timing is required when asked', () => {
    const b = { beatmapset_id: 2629180, mode: 3, diff_size: 4, difficultyrating: 5, count_normal: 1, count_slider: 0, approved: 1, content: chart(['0,500,4,1,0,60,1,0']) } as never;
    expect(matches(b, { setIds: [2629180], keys: [7], complexTiming: true })).toBe(true);
    expect(matches({ ...(b as object), beatmapset_id: 1 } as never, { complexTiming: true })).toBe(false);
    expect(matches({ ...(b as object), mode: 0 } as never, { setIds: [2629180] })).toBe(false);
  });
});

describe('the AI runs offline once its model is downloaded', async () => {
  const { hfModelCached, OFFLINE_MISS } = await import('../src/ai/mapperatorinator');
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  it('finds a cached model in HF_HUB_CACHE / HF_HOME, and not one that is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'hf-'));
    mkdirSync(join(root, 'hub', 'models--OliBomby--Mapperatorinator-v32', 'snapshots', 'abc'), { recursive: true });
    expect(hfModelCached('OliBomby/Mapperatorinator-v32', { HF_HOME: root })).toBe(true);
    expect(hfModelCached('OliBomby/Mapperatorinator-v32', { HF_HUB_CACHE: join(root, 'hub') })).toBe(true);
    expect(hfModelCached('OliBomby/Mapperatorinator-v32-mini', { HF_HUB_CACHE: join(root, 'hub') }, root)).toBe(false);
  });
  it('recognises an offline run that misses a file (so it runs again online)', () => {
    expect(OFFLINE_MISS.test("huggingface_hub.errors.LocalEntryNotFoundError: Cannot find the requested files in the disk cache and outgoing traffic has been disabled. To enable hf.co look-ups and downloads online, set 'local_files_only' to False.")).toBe(true);
    expect(OFFLINE_MISS.test('RuntimeError: CUDA out of memory')).toBe(false);
  });
});
