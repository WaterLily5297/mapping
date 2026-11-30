/**
 * Zip a folder (release packages for Windows): node scripts/lib/make-zip.mjs <dir> <out.zip>
 * Entries are stored under the folder's own name; .ps1 and .cmd files get Windows line endings.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { zipSync } from 'fflate';

const [dir, out] = process.argv.slice(2);
if (!dir || !out) { console.error('usage: make-zip.mjs <dir> <out.zip>'); process.exit(1); }
const files = {};
const walk = (d) => {
  for (const name of readdirSync(d).sort()) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    let data = readFileSync(p);
    if (/\.(ps1|cmd)$/i.test(name)) data = Buffer.from(data.toString('utf8').replace(/\r?\n/g, '\r\n'));
    files[`${basename(dir)}/${relative(dir, p).split('\\').join('/')}`] = [new Uint8Array(data), { level: /\.(png|ico|gz|zip|webp)$/i.test(name) ? 0 : 6 }];
  }
};
walk(dir);
writeFileSync(out, zipSync(files));
console.log(`${out}: ${Object.keys(files).length} files`);
