/**
 * Browser test of the editor's zoom control, the Analysis tab and the Workbench's parameter card;
 * needs Chromium + Playwright.
 *
 *   npm run build && node dist/cli.mjs editor --port 4197 --no-open &
 *   node scripts/e2e/editor-display.mjs [http://127.0.0.1:4197] [--keys 1,4,18] [--shots DIR]
 *
 * Song (40 s, 120 BPM, synthesized): pad intro (8 bars), then kick + hats with a plucked melody.
 * Checks: the zoom slider, − / +, fit and reset change the spacing, the label follows and the zoom
 * is remembered after a reload; Ctrl+wheel moves the slider; "Analyse everything" fills the
 * Analysis tab (overview, sound character, sections with ceilings, structure, cues, breaks, onsets,
 * instruments) and a time button seeks; a Workbench preview shows the settings used and target vs
 * result; no page errors.
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4197';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number), shots = arg('--shots');

const SR = 22050, LEN = 40, BEAT = 0.5;
let seed = 7;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const out = new Float32Array(LEN * SR);
const kick = (t, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.2 * SR && s0 + i < out.length; i++) out[s0 + i] += a * Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 18); };
const hat = (t, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.05 * SR && s0 + i < out.length; i++) out[s0 + i] += a * noise() * Math.exp(-i / SR * 70); };
const pluck = (t, f, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.35 * SR && s0 + i < out.length; i++) out[s0 + i] += a * Math.sin(2 * Math.PI * f * i / SR) * Math.exp(-i / SR * 7) * Math.min(1, i / (0.002 * SR)); };
for (let i = 0; i < 16 * SR; i++) out[i] += 0.06 * Math.sin(2 * Math.PI * 220 * i / SR) + 0.05 * Math.sin(2 * Math.PI * 330 * i / SR);
const scale = [262, 294, 330, 392, 440, 392, 330, 294];
for (let t = 16; t < LEN - 1; t += BEAT) {
  if (t >= 28 && t < 30) continue; // a drum break
  kick(t, 0.6);
  hat(t + BEAT / 2, 0.25);
  pluck(t + BEAT * 0.75, scale[Math.round(t / BEAT) % 8], 0.25);
}
function wavOf(x) {
  const n = x.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(x[i] * 20000))), 44 + i * 2);
  return buf;
}
function chart(keys, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys);
  const notes = Array.from({ length: 40 }, (_, k) => `${x(k % keys)},192,${16000 + k * 500},1,0,0:0:0:0:`);
  return `osu file format v14\n\n[General]\nAudioFilename: ${audioName}\nMode: 3\n\n[Metadata]\nTitle:Display demo\nArtist:maniamap e2e\nCreator:e2e\nVersion:${keys}K display\n\n[Difficulty]\nHPDrainRate:7\nCircleSize:${keys}\nOverallDifficulty:8\nApproachRate:5\nSliderMultiplier:1.4\nSliderTickRate:1\n\n[Events]\n//Background and Video events\n\n[TimingPoints]\n0,500,4,1,0,60,1,0\n\n[HitObjects]\n${notes.join('\n')}\n`;
}

let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-display-'));
const audioName = 'display demo.wav';
writeFileSync(join(dir, audioName), wavOf(out));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  writeFileSync(join(dir, `d-${keys}k.osu`), chart(keys, audioName));
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', join(dir, `d-${keys}k.osu`));
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });

  // ---------------------------------------------------------------- zoom
  const zoomV = () => page.textContent('#zoom-v');
  const slider = () => page.$eval('#zoom', (e) => Number(e.value));
  check((await zoomV()).startsWith('100%'), `zoom starts at the default: ${await zoomV()}`);
  check(/1\/4 = \d+ px/.test(await zoomV()), 'the label gives the 1/4 spacing in pixels');
  const s0 = await slider();
  await page.click('#zoom-in');
  check((await slider()) > s0 && !(await zoomV()).startsWith('100%'), `+ zooms in: ${await zoomV()}`);
  await page.click('#zoom-out');
  await page.click('#zoom-out');
  check((await slider()) < s0, `− zooms out: ${await zoomV()}`);
  await page.$eval('#zoom', (e) => { e.value = '900'; e.dispatchEvent(new Event('input')); });
  const wide = await zoomV();
  check(Number(wide.split('%')[0]) > 200, `the slider sets the zoom: ${wide}`);
  await page.selectOption('#zoom-fit', '8');
  const fit = await zoomV();
  check(fit !== wide && /s on screen/.test(fit), `fit 8 beats: ${fit}`);
  await page.waitForTimeout(400); // saved after 250 ms
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  check((await zoomV()).split(' ')[0] === fit.split(' ')[0], `the zoom is remembered after a reload: ${await zoomV()}`);
  await page.click('#zoom-reset');
  check((await zoomV()).startsWith('100%'), 'reset goes back to the default');
  const field = await page.locator('#field').boundingBox();
  await page.mouse.move(field.x + field.width / 2, field.y + field.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.waitForTimeout(100);
  check(!(await zoomV()).startsWith('100%'), `Ctrl+wheel moves the slider too: ${await zoomV()}`);
  await page.click('#zoom-reset');
  // reopen the song after the reload
  await page.setInputFiles('#open-map', join(dir, `d-${keys}k.osu`));
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });

  // ---------------------------------------------------------------- Analysis tab
  await page.click('[data-editor-mode="compose"]');
  check(await page.isVisible('#tabs [data-tab="analysis"]'), 'Compose has an Analysis tab');
  await page.click('#tabs [data-tab="analysis"]');
  await page.waitForSelector('#ed-audio-intel:not([hidden])', { timeout: 30000 });
  check(await page.isVisible('#ed-audio-canvas'), 'the Audio intelligence dashboard is in the Analysis tab');
  check(/Overview/.test(await page.textContent('#an-body')), 'the overview shows before the full run');
  await page.click('#an-run');
  await page.waitForFunction(() => /Done|Stopped/.test(document.getElementById('an-status').textContent), null, { timeout: 180000 });
  console.log(`  ${await page.textContent('#an-status')}`);
  const body = await page.textContent('#an-body');
  for (const h of ['Overview', 'Sound character', 'Sections', 'Song structure', 'Cues', 'Drum breaks', 'Onsets', 'Instruments']) check(body.includes(h), `Analysis shows ${h}`);
  check(/120 BPM/.test(body) && new RegExp(`${keys}K`).test(body), 'the overview has tempo and keys');
  check(/MSD/.test(body) && /Chart NPS/.test(body), 'sections show the ceiling and the chart NPS');
  check(!/undefined|NaN/.test(body), 'no undefined / NaN in the analysis');
  check((await page.$$('#an-body svg.viz-bars')).length >= 4, 'sound character, cues and instruments are drawn as bars');
  const rows = await page.$$('#an-body .an-table tbody tr');
  check(rows.length >= 1, `${rows.length} section row(s)`);
  const seek = page.locator('#an-body [data-seek]').last();
  const target = Number(await seek.getAttribute('data-seek'));
  await seek.click();
  await page.waitForTimeout(150);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'analysis-tab.png') });
  check(target >= 0 && errors.length === 0, `a time button seeks (to ${target} ms)`);

  // ---------------------------------------------------------------- Workbench parameters
  await page.click('[data-rp="generate"]');
  await page.selectOption('#gen-scope', 'song');
  check(await page.isVisible('#gen-params-empty'), 'the parameter card explains itself before a preview');
  await page.click('#gen-preview');
  await page.waitForFunction(() => /Preview \d/.test(document.getElementById('gen-note').textContent) || /failed/.test(document.getElementById('status').textContent), null, { timeout: 180000 });
  await page.waitForSelector('#gen-params:not([hidden])', { timeout: 10000 }).catch(() => null);
  const gp = await page.textContent('#gen-params');
  check(/Target vs result/.test(gp) && /Settings used/.test(gp), 'a preview shows target vs result and the settings used');
  check(/★ target/.test(gp) && /wA attack/.test(gp) && /Sensitivity/.test(gp), 'every setting is listed');
  check((await page.$$('#gen-params svg.viz-tva .tv-row')).length >= 2, 'stars and the playability limits are compared');
  check(!/undefined|NaN|Infinity/.test(gp), 'no undefined / NaN in the parameter card');
  if (keys > 1) check(gp.includes(`lane ${keys}`), `notes per lane up to lane ${keys}`);
  if (shots && keys === 4) await page.locator('#rightpanel').screenshot({ path: join(shots, 'workbench-params.png') });
  await page.click('#gen-cancel');
  check(await page.isHidden('#gen-params'), 'Clear hides the parameter card');

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  await page.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
