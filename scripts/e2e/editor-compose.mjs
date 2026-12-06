/**
 * Browser test of the editor's workspaces (Compose / Timing & SV / Design & Replay) with the normal
 * controls; needs Chromium + Playwright.
 *
 *   npm run build && node dist/cli.mjs editor --port 4197 --no-open &
 *   node scripts/e2e/editor-compose.mjs [http://127.0.0.1:4197] [--keys 1,4,18] [--shots DIR]
 *
 * Song (56 s, 120 BPM): pad intro (8 bars), verse (kick + hat, 8 bars), chorus (kick, hats, 12 bars), a plucked melody
 * over the chorus. Checks: each workspace shows its own sidebar tabs; the song bar finds named
 * sections; Sound Priority can be suggested and added; a sound-driven preview and Regenerate change
 * notes only inside the scope (one undoable step); candidates are made and one is used; Feel shows
 * numbers; SV set and ramp make green lines, undoable; a playtest (also started with Ctrl+Enter and
 * stopped with Esc, with editor shortcuts off meanwhile) and an imported .osr become judged
 * runs with a heatmap; a background image and the Compose state travel in the exported .osz.
 */
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4197';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number), shots = arg('--shots');

const SR = 22050, LEN = 56, BEAT = 0.5;
let seed = 13;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const out = new Float32Array(LEN * SR);
const kick = (t, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.2 * SR && s0 + i < out.length; i++) out[s0 + i] += a * Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 18); };
const hat = (t, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.05 * SR && s0 + i < out.length; i++) out[s0 + i] += a * noise() * Math.exp(-i / SR * 70); };
const pluck = (t, f, a) => { const s0 = Math.round(t * SR); for (let i = 0; i < 0.35 * SR && s0 + i < out.length; i++) out[s0 + i] += a * Math.sin(2 * Math.PI * f * i / SR) * Math.exp(-i / SR * 7) * Math.min(1, i / (0.002 * SR)); };
for (let i = 0; i < 16 * SR; i++) out[i] += 0.06 * Math.sin(2 * Math.PI * 220 * i / SR) + 0.05 * Math.sin(2 * Math.PI * 330 * i / SR);
const scale = [262, 294, 330, 392, 440, 392, 330, 294];
for (let t = 16; t < LEN - 1; t += BEAT) {
  const chorus = t >= 32;
  kick(t, chorus ? 0.7 : 0.4);
  hat(t + BEAT / 2, chorus ? 0.3 : 0.15);
  if (chorus) { hat(t + BEAT / 4, 0.2); pluck(t + BEAT * 0.75, scale[Math.round(t / BEAT) % 8], 0.25); }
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
  const notes = Array.from({ length: 64 }, (_, k) => `${x(k % keys)},192,${16000 + k * 500},1,0,0:0:0:0:`);
  return `osu file format v14\n\n[General]\nAudioFilename: ${audioName}\nMode: 3\n\n[Metadata]\nTitle:Compose demo\nArtist:maniamap e2e\nCreator:e2e\nVersion:${keys}K compose\n\n[Difficulty]\nHPDrainRate:7\nCircleSize:${keys}\nOverallDifficulty:8\nApproachRate:5\nSliderMultiplier:1.4\nSliderTickRate:1\n\n[Events]\n//Background and Video events\n\n[TimingPoints]\n0,500,4,1,0,60,1,0\n\n[HitObjects]\n${notes.join('\n')}\n`;
}
/** an osu!mania replay hitting lane 0 notes 10 ms late (LZMA via the lzma package's encoder) */
function osr(keys) {
  const holder = {};
  new Function(readFileSync(new URL('../../node_modules/lzma/src/lzma-c-min.js', import.meta.url), 'utf8')).call(holder);
  const frames = [];
  let last = 0;
  for (let k = 0; k < 64; k += keys) {
    const t = 16000 + k * 500 + 10;
    frames.push(`${t - last}|1|0|0`, '40|0|0|0');
    last = t + 40;
  }
  const comp = holder.LZMA.compress(frames.join(','), 1);
  const s = (x) => { const b = Buffer.from(x); return [0x0b, b.length, ...b]; };
  const i16 = (v) => [v & 255, v >> 8], i32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
  return Buffer.from([3, ...i32(20240101), ...s('abc'), ...s('tester'), ...s('h'), ...i16(1), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...i32(1000), ...i16(1), 1, ...i32(0), 0, ...new Array(8).fill(0), ...i32(comp.length), ...comp.map((b) => b & 255), ...new Array(8).fill(0)]);
}
// a 1x1 PNG
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a7e2f3e10000000049454e44ae426082', 'hex');

let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-compose-'));
const audioName = 'compose demo.wav';
writeFileSync(join(dir, audioName), wavOf(out));
writeFileSync(join(dir, 'bg.png'), PNG);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  writeFileSync(join(dir, `c-${keys}k.osu`), chart(keys, audioName));
  writeFileSync(join(dir, `r-${keys}k.osr`), osr(keys));
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', join(dir, `c-${keys}k.osu`));
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const status = () => page.textContent('#status');
  const notes = () => page.evaluate(() => { const t = localStorage.getItem('maniamap.autosave.v1') ?? ''; return t.slice(t.indexOf('[HitObjects]')).split('\n').slice(1).filter(Boolean).map((l) => { const p = l.split(','); return [Number(p[2]), Number(p[0])]; }); });
  const autosave = () => page.waitForTimeout(1100);

  // workspaces
  const tabs = async () => page.$$eval('#tabs button', (bs) => bs.filter((b) => !b.hidden).map((b) => b.dataset.tab));
  await page.click('[data-editor-mode="timing"]');
  const timingTabs = await tabs();
  await page.click('[data-editor-mode="design"]');
  const designTabs = await tabs();
  await page.click('[data-editor-mode="compose"]');
  const composeTabs = await tabs();
  check(timingTabs.includes('timing') && timingTabs.includes('sv') && !timingTabs.includes('tools'), `Timing & SV shows ${timingTabs.join(', ')}`);
  check(designTabs.includes('song') && designTabs.includes('design') && !designTabs.includes('timing'), `Design & Replay shows ${designTabs.join(', ')}`);
  check(composeTabs.includes('sources') && !composeTabs.includes('timing') && await page.isVisible('#rightpanel'), 'Compose shows charting tabs and the right panel');

  // song bar sections
  await page.click('#songbar-redo');
  await page.waitForFunction(() => /\d+ sections:/.test(document.getElementById('status').textContent), null, { timeout: 30000 });
  const secMsg = await status();
  console.log(`  ${secMsg.split('. Drag')[0]}`);
  check(/Intro/.test(secMsg) && /(Chorus|Drop)/.test(secMsg), 'the song bar finds an intro and a chorus');

  // stems, waveform in the lanes
  await page.click('#wb-stems > summary');
  await page.click('#cw-on');
  check((await page.$$('#stems-list .stem')).length >= 1, 'Stems lists the song');

  // Sound Priority
  await page.click('[data-rp="generate"]');
  await page.click('#pri-suggest');
  await page.waitForFunction(() => /Suggested|No new marks/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  console.log(`  ${await status()}`);
  const box = await page.locator('#songbar').boundingBox();
  await page.mouse.click(box.x + box.width * (36.2 / LEN), box.y + 30); // into the chorus
  await page.waitForTimeout(300);
  await page.selectOption('#pri-focus', 'melody');
  await page.click('#pri-add');
  check((await page.$$('#pri-list .pri')).length >= 1, 'a Sound Priority mark is added for the bar at the cursor');

  // preview and regenerate the bar at the cursor
  const before = await notes();
  await page.click('#gen-preview');
  await page.waitForFunction(() => /Preview \d/.test(document.getElementById('gen-note').textContent) || /failed/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  const note = await page.textContent('#gen-note');
  console.log(`  ${note}`);
  const m = note.match(/Preview (\d+):(\d+\.\d+)–(\d+):(\d+\.\d+)/);
  const lo = (+m[1] * 60 + +m[2]) * 1000, hi = (+m[3] * 60 + +m[4]) * 1000;
  check(Math.abs(lo - 36000) < 600 && Math.abs(hi - lo - 2000) < 50 && /\d+ notes/.test(note), 'the preview covers the bar at the cursor');
  if (keys === 4) {
    await page.getByRole('button', { name: /Listen to dense section/ }).first().click();
    await page.waitForFunction(() => document.querySelector('#play').dataset.state === 'playing');
    await page.click('#play');
    check(await page.isVisible('#gen-timeline'), 'the preview timeline plays from a dense section');
  }
  await page.click('#gen-apply');
  check(await page.isHidden('#gen-timeline'), 'applying the preview clears the timeline');
  await page.waitForFunction(() => /Regenerated/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  await autosave();
  const after = await notes();
  const outside = (ns) => JSON.stringify(ns.filter(([t]) => t < lo - 30 || t > hi + 5));
  check(outside(after) === outside(before) && JSON.stringify(after) !== JSON.stringify(before), 'Regenerate changes notes only inside the scope');
  check(after.every(([, x]) => Math.floor(x * keys / 512) >= 0 && Math.floor(x * keys / 512) < keys), `all notes in ${keys} lanes`);
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+z');
  await autosave();
  check(JSON.stringify(await notes()) === JSON.stringify(before), 'Ctrl+Z undoes it');

  // candidates
  await page.click('[data-rp="patterns"]');
  await page.click('#ps-cands');
  await page.waitForFunction(() => document.querySelectorAll('#ps-list .cand').length === 4 || /Failed/.test(document.getElementById('ps-list').textContent), null, { timeout: 120000 });
  const cands = await page.$$eval('#ps-list .cand .grow', (els) => els.map((e) => e.textContent));
  console.log(`    ${cands.join('\n    ')}`);
  check(cands.length === 4, 'four candidates for the bar');
  await page.click('#ps-list .cand >> nth=1 >> button:text-is("Use")');
  await autosave();
  check(JSON.stringify(await notes()) !== JSON.stringify(before), 'Use puts a candidate in');
  await page.keyboard.press('Control+z');

  // feel
  await page.click('[data-rp="feel"]');
  await page.waitForTimeout(600);
  check(/notes/.test(await page.textContent('#feel-nums')) && /ms/.test(await page.textContent('#feel-nums')), 'Feel shows the numbers for what is on screen');
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'compose.png') });

  // SV
  await page.click('[data-editor-mode="timing"]');
  await page.click('#tabs button[data-tab="sv"]');
  await page.fill('#sv-x', '1.5');
  await page.click('#sv-set');
  await page.evaluate(() => { const e = window; void e; });
  await page.click('[data-editor-mode="compose"]');
  await page.click('#tabs button[data-tab="auto"]');
  await page.click('#range-a');
  await page.mouse.click(box.x + box.width * (44 / LEN), box.y + 30);
  await page.waitForTimeout(200);
  await page.click('#range-b');
  await page.click('[data-editor-mode="timing"]');
  await page.click('#tabs button[data-tab="sv"]');
  await page.fill('#sv-x0', '1'); await page.fill('#sv-x1', '2');
  await page.click('#sv-ramp');
  await page.waitForTimeout(300);
  const svCount = (await page.$$('#sv-list .item')).length;
  check(svCount >= 10 && /SV ramp/.test(await status()), `SV set and ramp make green lines (${svCount})`);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  check((await page.$$('#sv-list .item')).length === 0, 'undo removes them');
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'timing-sv.png') });

  // playtest and replay
  await page.click('[data-editor-mode="design"]');
  await page.click('#tabs button[data-tab="design"]');
  await page.mouse.click(box.x + box.width * (15.6 / LEN), box.y + 30);
  await page.click('#pt-start');
  await page.waitForTimeout(700);
  const layout = await page.inputValue('#layout').catch(() => '');
  await page.keyboard.press((layout || 'd')[0]);
  await page.waitForTimeout(300);
  await page.click('#pt-stop');
  check((await page.$$('#pt-runs .run')).length === 1 && /Playtest 1/.test(await page.textContent('#pt-runs')), 'a playtest becomes a judged run');
  // test play from the keyboard: Ctrl+Enter starts it with editing off, Esc stops it
  await page.mouse.click(box.x + box.width * (15.6 / LEN), box.y + 30);
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(() => document.getElementById('test-play').classList.contains('on'));
  check(/Test play from/.test(await status()) && await page.isVisible('#pt-stop'), 'Ctrl+Enter starts a test play');
  await page.keyboard.press((layout || 'd')[0]);
  await page.keyboard.press('Tab'); // would turn live mapping on if editing were not off
  await page.waitForTimeout(300);
  check(/Test play from/.test(await status()), 'editor shortcuts do nothing during a test play');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('test-play').classList.contains('on'));
  check((await page.$$('#pt-runs .run')).length === 2 && /Playtest 2/.test(await page.textContent('#pt-runs')) && /Test play: [\d.]+%/.test(await status()), 'Esc stops it and the run is judged');
  await page.setInputFiles('#rp-file', join(dir, `r-${keys}k.osr`));
  await page.waitForFunction(() => /Replay of/.test(document.getElementById('status').textContent) || /Could not/.test(document.getElementById('status').textContent));
  const runText = await page.textContent('#pt-runs');
  check(/Replay: tester/.test(runText) && /mean \+10\.0 ms/.test(runText), `the replay is judged: ${runText.match(/Replay: tester[^C]*/)?.[0]}`);
  check(/blue early, red late/.test(await page.textContent('#pt-sum')), 'the heatmap is drawn');
  await page.click('#pt-runs .run >> nth=0 >> button:text-is("Compare")');
  check(/Difference to/.test(await page.textContent('#pt-sum')) || /Replay/.test(await page.textContent('#pt-sum')), 'two runs can be compared');
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'design-replay.png') });

  // background, and the Compose state in the .osz
  await page.setInputFiles('#bg-file', join(dir, 'bg.png'));
  await page.waitForTimeout(300);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-osz')]);
  const osz = join(dir, `c-${keys}k.osz`);
  await dl.saveAs(osz);
  const { unzipSync, strFromU8 } = await import('fflate');
  const files = unzipSync(readFileSync(osz));
  const osuText = strFromU8(files[Object.keys(files).find((n) => n.endsWith('.osu'))]);
  check(!!files['bg.png'] && /0,0,"bg\.png",0,0/.test(osuText), 'the background is in the .osz and the chart');
  check(!!files['maniamap-compose.json'] && JSON.parse(strFromU8(files['maniamap-compose.json'])).marks.length >= 1, 'sections and Sound Priority marks are saved in the .osz');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', osz);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  await page.click('[data-editor-mode="compose"]');
  await page.click('[data-rp="generate"]');
  check((await page.$$('#pri-list .pri')).length >= 1, 'the reopened .osz brings the marks back');
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await page.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
