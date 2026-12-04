/**
 * Stage a native desktop package: the built app plus a pinned, checksummed Node.js runtime, so the
 * package runs without a system Node.js.
 *
 *   node scripts/desktop/stage.mjs <linux-x64|win-x64> <out-dir> [--cache .cache/node-runtime]
 *
 * Needs `npm run build` first (dist/). Writes <out-dir>/maniamap-<version>/ and prints that path:
 *
 *   maniamap-<version>/
 *     app/                  dist/, assets/, runtime scripts, package.json, licences
 *     runtime/node[.exe]    official Node.js build (version and SHA-256 in node-runtime.json)
 *     runtime/LICENSE       Node.js licence
 *     bin/maniamap          (Linux)   launcher shell script
 *     bin/maniamap-desktop  (Linux)   applications-menu launcher (editor, logs to ~/.local/state)
 *     bin/maniamap.cmd      (Windows) launcher for the terminal
 *     maniamap-launch.vbs   (Windows) Start menu launcher without a console window
 *     desktop-package.json  marks a desktop package (version, runtime, commit); `maniamap update` reads it
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : d; };
const cache = resolve(opt('--cache', join(ROOT, '.cache', 'node-runtime')));
const [target, outArg] = args;
if (!['linux-x64', 'win-x64'].includes(target) || !outArg) {
  console.error('usage: stage.mjs <linux-x64|win-x64> <out-dir> [--cache DIR]');
  process.exit(1);
}
const win = target === 'win-x64';
const out = resolve(outArg);
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const rt = JSON.parse(readFileSync(join(ROOT, 'scripts', 'desktop', 'node-runtime.json'), 'utf8'));
const file = rt.files[target];
for (const need of ['dist/cli.mjs', 'dist/web/index.html']) {
  if (!existsSync(join(ROOT, need))) { console.error(`${need} missing: run npm run build first`); process.exit(1); }
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

async function runtimeArchive() {
  mkdirSync(cache, { recursive: true });
  const p = join(cache, file.name);
  if (existsSync(p) && sha256(readFileSync(p)) === file.sha256) return p;
  const url = rt.baseUrl + file.name;
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = new Uint8Array(await r.arrayBuffer());
      const got = sha256(buf);
      if (got !== file.sha256) throw new Error(`SHA-256 mismatch for ${file.name}: ${got} (pinned ${file.sha256})`);
      writeFileSync(p, buf);
      return p;
    } catch (e) {
      last = e;
      if (String(e).includes('mismatch')) break;
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
  throw new Error(`could not get the Node.js runtime from ${url}: ${last}`);
}

const archive = await runtimeArchive();
const name = `maniamap-${pkg.version}`;
const dir = join(out, name);
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, 'runtime'), { recursive: true });
mkdirSync(join(dir, 'bin'), { recursive: true });

// the runtime: only the node binary and its licence (no npm / corepack)
const base = file.name.replace(/\.(tar\.xz|zip)$/, '');
if (win) {
  const z = unzipSync(readFileSync(archive), { filter: (f) => f.name === `${base}/node.exe` || f.name === `${base}/LICENSE` });
  writeFileSync(join(dir, 'runtime', 'node.exe'), z[`${base}/node.exe`]);
  writeFileSync(join(dir, 'runtime', 'LICENSE'), z[`${base}/LICENSE`]);
} else {
  const tmp = join(out, `.runtime-${process.pid}`);
  mkdirSync(tmp, { recursive: true });
  execFileSync('tar', ['-xJf', archive, '-C', tmp, `${base}/bin/node`, `${base}/LICENSE`]);
  cpSync(join(tmp, base, 'bin', 'node'), join(dir, 'runtime', 'node'));
  cpSync(join(tmp, base, 'LICENSE'), join(dir, 'runtime', 'LICENSE'));
  chmodSync(join(dir, 'runtime', 'node'), 0o755);
  rmSync(tmp, { recursive: true, force: true });
}

// the app: the same files the plain release packages carry, minus the Node-based installers
const app = join(dir, 'app');
mkdirSync(join(app, 'scripts', 'lib'), { recursive: true });
for (const f of ['dist', 'assets', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'CHANGELOG.md', 'package.json']) {
  cpSync(join(ROOT, f), join(app, f), { recursive: true });
}
const scripts = win
  ? ['lora', 'mug', 'sep', 'rerank', 'setup-mapperatorinator.ps1', 'setup-mug-diffusion.ps1', 'setup-separation.ps1', 'lib/ensure-uv.ps1']
  : ['lora', 'mug', 'sep', 'rerank', 'lib', 'setup-mapperatorinator.sh', 'setup-mug-diffusion.sh', 'setup-separation.sh'];
for (const s of scripts) cpSync(join(ROOT, 'scripts', s), join(app, 'scripts', s), { recursive: true, filter: (p) => !p.includes('__pycache__') });

let commit = process.env.GITHUB_SHA ?? '';
if (!commit) { try { commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD']).toString().trim(); } catch { commit = 'unknown'; } }
writeFileSync(join(dir, 'desktop-package.json'), JSON.stringify({
  kind: 'maniamap-desktop', version: pkg.version, target, node: rt.version, commit,
}, null, 2) + '\n');

if (win) {
  writeFileSync(join(dir, 'bin', 'maniamap.cmd'), '@echo off\r\n"%~dp0..\\runtime\\node.exe" "%~dp0..\\app\\dist\\cli.mjs" %*\r\n');
  writeFileSync(join(dir, 'maniamap-launch.vbs'), [
    "' maniamap launcher: starts the local editor server without a console window; the app opens in the browser",
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    'd = fso.GetParentFolderName(WScript.ScriptFullName)',
    'logFile = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\\maniamap\\logs\\app.log"',
    'sh.Run """" & d & "\\runtime\\node.exe"" """ & d & "\\app\\dist\\cli.mjs"" editor --log """ & logFile & """", 0, False',
    '',
  ].join('\r\n'));
} else {
  const launcher = join(dir, 'bin', 'maniamap');
  writeFileSync(launcher, [
    '#!/bin/sh',
    '# maniamap launcher: the bundled Node.js runtime runs the bundled app',
    'here="$(dirname "$(readlink -f "$0")")/.."',
    'exec "$here/runtime/node" "$here/app/dist/cli.mjs" "$@"',
    '',
  ].join('\n'));
  chmodSync(launcher, 0o755);
  // the applications-menu entry: no terminal; the app opens in the browser and logs to the user's state folder
  const menu = join(dir, 'bin', 'maniamap-desktop');
  writeFileSync(menu, [
    '#!/bin/sh',
    'here="$(dirname "$(readlink -f "$0")")"',
    'exec "$here/maniamap" editor --log "${XDG_STATE_HOME:-$HOME/.local/state}/maniamap/app.log"',
    '',
  ].join('\n'));
  chmodSync(menu, 0o755);
}
console.log(dir);
