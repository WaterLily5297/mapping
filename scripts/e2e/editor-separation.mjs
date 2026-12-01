/**
 * Browser test of Editor > Sources > Separate voice and background, with the separation really run
 * (Demucs on this computer). Needs Chromium + Playwright, separation set up, and a song with its true
 * vocal stem (e.g. a MUSDB18-HQ test song: research use only, so it is not part of the repository).
 *
 *   npm run build && node dist/cli.mjs editor --port 4194 --no-open &
 *   node scripts/e2e/editor-separation.mjs [http://127.0.0.1:4194] --song DIR [--keys 1,4,18] [--shots DIR]
 *     [--not-installed http://127.0.0.1:4195]   (a second editor started with MANIAMAP_SEPARATION_DIR=/nonexistent)
 *
 * DIR holds mix22k.f32 and vocals22k.f32 (22.05 kHz mono float32: the mixture and the true voice).
 * A 40 s excerpt where the voice comes and goes is cut from it. Checks: separating gives voice and
 * background regions, labelled as separated; the voice regions agree with the true voice on most
 * 20 ms frames; Listen to switches to the voice only and back at the same position; Save the stems
 * downloads both; nothing changes in the chart; the regions come back from an exported .osz. With
 * --not-installed, the button offers the setup instead.
 */
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4194';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number), shots = arg('--shots'), songDir = arg('--song'), notInstalled = arg('--not-installed');
if (!songDir) { console.error('--song DIR is needed (mix22k.f32 + vocals22k.f32)'); process.exit(2); }

const SR = 22050, LEN = 40, FRAME = 0.02;
const f32 = (p) => { const b = readFileSync(p); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const mixAll = f32(join(songDir, 'mix22k.f32')), voxAll = f32(join(songDir, 'vocals22k.f32'));
const db = (x, i0, n) => { let e = 0; for (let i = i0; i < i0 + n && i < x.length; i++) e += x[i] * x[i]; return 10 * Math.log10(e / n + 1e-12); };
/** the true voice per 20 ms frame: within 35 dB of its loud parts, gaps under 0.6 s bridged */
function truthFrames(v) {
  const n = Math.floor(v.length / (SR * FRAME)), lv = Array.from({ length: n }, (_, f) => db(v, f * SR * FRAME, SR * FRAME));
  const loud = [...lv].sort((a, b) => a - b)[Math.floor(0.95 * (n - 1))];
  const on = lv.map((l) => l >= Math.max(loud - 35, -70));
  for (let i = 0; i < n;) { if (on[i]) { i++; continue; } let j = i; while (j < n && !on[j]) j++; if (i > 0 && j < n && (j - i) * FRAME < 0.6) for (let k = i; k < j; k++) on[k] = true; i = j; }
  return on;
}
// the 40 s excerpt where the voice is on about half the time
const allOn = truthFrames(voxAll), per = LEN / FRAME;
let best = 0, bestScore = Infinity;
for (let s = 0; s + per < allOn.length; s += 50) {
  let k = 0; for (let i = s; i < s + per; i++) k += allOn[i] ? 1 : 0;
  const score = Math.abs(k / per - 0.55);
  if (score < bestScore) { bestScore = score; best = s; }
}
const s0 = best * FRAME * SR;
const mix = mixAll.slice(s0, s0 + LEN * SR), vox = voxAll.slice(s0, s0 + LEN * SR);
const truth = truthFrames(vox);
console.log(`excerpt from ${(best * FRAME).toFixed(1)} s: the voice sings in ${Math.round(truth.filter(Boolean).length / truth.length * 100)}% of it`);

function wavOf(out) {
  const n = out.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[i] * 32767))), 44 + i * 2);
  return buf;
}
function chart(keys, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys);
  const notes = Array.from({ length: 30 }, (_, k) => `${x(k % keys)},192,${1000 + k * 1200},1,0,0:0:0:0:`);
  return `osu file format v14\n\n[General]\nAudioFilename: ${audioName}\nMode: 3\n\n[Metadata]\nTitle:Separation demo\nArtist:maniamap e2e\nCreator:e2e\nVersion:${keys}K separation\n\n[Difficulty]\nHPDrainRate:7\nCircleSize:${keys}\nOverallDifficulty:7\nApproachRate:5\nSliderMultiplier:1.4\nSliderTickRate:1\n\n[TimingPoints]\n0,500,4,1,0,60,1,0\n\n[HitObjects]\n${notes.join('\n')}\n`;
}
let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const parseSpan = (text) => {
  const m = text.match(/(\d+):(\d+\.\d+)–(\d+):(\d+\.\d+)/);
  return m ? [Math.round((+m[1] * 60 + +m[2]) * 1000), Math.round((+m[3] * 60 + +m[4]) * 1000)] : null;
};

const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-sep-'));
const audioName = 'separation demo.wav';
writeFileSync(join(dir, audioName), wavOf(mix));
const browser = await chromium.launch();

if (notInstalled) {
  console.log('\n== not set up');
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${notInstalled}/#editor`);
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.click('[data-tab="sources"]');
  await page.waitForFunction(() => /Set up/.test(document.getElementById('src-sep').textContent));
  check(/one-time download/.test(await page.textContent('#src-sep-note')), `the button offers the setup: "${await page.textContent('#src-sep')}"`);
  await page.close();
}

for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  const osu = join(dir, `sep-${keys}k.osu`);
  writeFileSync(osu, chart(keys, audioName));
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  const chartNow = async () => { await page.waitForTimeout(1100); return await page.evaluate(() => { const t = localStorage.getItem('maniamap.autosave.v1') ?? ''; return t.slice(t.indexOf('[TimingPoints]')); }); };
  await page.setInputFiles('#open-map', osu);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const original = await chartNow();
  await page.click('[data-tab="sources"]');
  await page.waitForFunction(() => /^Separate voice/.test(document.getElementById('src-sep').textContent));
  const t0 = Date.now();
  await page.click('#src-sep');
  await page.waitForFunction(() => /Separating voice and background… \d+%/.test(document.getElementById('src-sep-note').textContent), null, { timeout: 60000 }).catch(() => {});
  await page.waitForFunction(() => /^Separated in|failed/.test(document.getElementById('status').textContent), null, { timeout: 600000 });
  const msg = await page.textContent('#status');
  console.log(`  ${msg} (${Math.round((Date.now() - t0) / 1000)} s)`);
  check(/^Separated in/.test(msg), 'separation finishes');
  const groupRows = async (source) => page.$$eval('#src-events > *', (els, s) => {
    const out = []; let on = false, head = '';
    for (const e of els) {
      if (e.classList.contains('src-group')) { on = e.querySelector('b').textContent === s; if (on) head = e.textContent; }
      else if (on) out.push(e.querySelector('.grow').textContent);
    }
    return { head, rows: out };
  }, source);
  const v = await groupRows('vocals'), b = await groupRows('background');
  console.log(`    voice: ${v.rows.join(' | ')}`);
  check(/separated from the mix \(Demucs htdemucs_ft\)/.test(v.head) && /separated from the mix/.test(b.head), 'voice and background are labelled as separated');
  check(v.rows.length > 0 && b.rows.length > 0, `regions for both (${v.rows.length} voice, ${b.rows.length} background)`);
  // agreement with the true voice, frame by frame
  const found = new Array(truth.length).fill(false);
  for (const r of v.rows.map(parseSpan).filter(Boolean)) for (let i = Math.floor(r[0] / 1000 / FRAME); i < Math.min(truth.length, Math.ceil(r[1] / 1000 / FRAME)); i++) found[i] = true;
  const agree = found.filter((f, i) => f === truth[i]).length / truth.length;
  check(agree >= 0.85, `the voice regions agree with the true voice on ${(agree * 100).toFixed(1)}% of 20 ms frames`);
  check(v.rows.every((r) => /±\d+ ms/.test(r) && +r.match(/(\d+)% sure/)[1] <= 90), 'each region shows its edge uncertainty and a confidence capped below a real stem\'s');

  // listen to the voice only, at the same position, and back
  const target = v.rows[1] ?? v.rows[0];
  await page.locator('#src-events .src-ev .grow', { hasText: target }).first().click(); // seek to a voice region
  const listened = async (v) => {
    await page.selectOption('#src-listen', v);
    await page.waitForFunction((x) => document.getElementById('src-listen').dataset.playing === x, v);
    return page.evaluate(() => ({ ...document.getElementById('src-listen').dataset }));
  };
  const voice = await listened('vocals'), back2 = await listened('background'), song = await listened('song');
  const at = parseSpan(target)[0];
  check(voice.src && voice.src !== back2.src && back2.src !== song.src && [voice, back2, song].every((x) => Math.abs(+x.at - at) <= 25),
    `Listen to: the voice only, the background only and the song each play from the same position (${voice.at} ms)`);
  const got = [];
  const onDl = (dl) => got.push(dl.suggestedFilename());
  page.on('download', onDl);
  await page.click('#src-sep-save');
  await page.waitForTimeout(2000);
  page.off('download', onDl);
  check(got.length === 2 && got.some((n) => /vocals\.flac$/.test(n)) && got.some((n) => /background\.flac$/.test(n)), `Save the stems downloads both (${got.join(', ')})`);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'separation-panel.png') });
  check(await chartNow() === original, 'separating and listening change nothing in the chart');

  // accept a voice region, export, reopen
  await page.click(`#src-events .src-ev >> nth=0 >> button:text-is("Accept")`).catch(() => {});
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-osz')]);
  const osz = join(dir, `sep-${keys}k.osz`);
  await dl.saveAs(osz);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', osz);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  await page.click('[data-tab="sources"]');
  const back = await groupRows('vocals');
  check(back.rows.length === v.rows.length && /separated from the mix/.test(back.head) && (await page.$$('#src-notes .src-an')).length >= 1, 'the reopened .osz brings back the separated regions and the accepted one');
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await page.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
