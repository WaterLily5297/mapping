/**
 * Browser test of the auv1 workbench in the Editor (Lens tab, tension curve, range regeneration)
 * against the server's mock engine. Needs Chromium + Playwright.
 *
 *   npm run build && MANIAMAP_AUV1_MOCK=1 node dist/cli.mjs editor --port 4196 --no-open &
 *   node scripts/e2e/editor-auv1.mjs [http://127.0.0.1:4196] [--keys 4,7] [--shots DIR]
 *     [--not-installed http://127.0.0.1:4197]   (a second editor started without MANIAMAP_AUV1_MOCK)
 *
 * The same checks run against the serve.py protocol with the framed stub instead of the mock:
 *   MANIAMAP_AUV1_ROOT=$PWD/test/fixtures/auv1-stub MANIAMAP_AUV1_PYTHON=$(command -v python3) node dist/cli.mjs editor --port 4196 --no-open &
 *
 * Checks: the Lens tab lists the built-in lenses; export -> import gives the same bytes; a broken
 * lens is refused with a reason; T toggles tension editing, a double-click adds a target point and
 * Ctrl+Z removes it; "From chart" seeds a curve; G regenerates the range: the candidates are shown
 * as outlines, Tab cycles, Enter adopts as one undoable step, and notes outside the range are
 * unchanged; Esc discards; a reference .osu is sent with its bars and serve.py's answer is shown,
 * a half-filled bar range is refused and Clear stops sending it. With --not-installed, the tab says why auv1 is not available.
 */
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { clickTrack } from './click-track.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4196';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '4,7').split(',').map(Number), shots = arg('--shots'), notInstalled = arg('--not-installed');

let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

const BEAT = 500; // 120 BPM, 4/4: bars every 2000 ms from 0
function chartText(keys, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys);
  const notes = [];
  for (let t = 0; t < 24000; t += BEAT / 2) notes.push(`${x((t / 250) % keys)},192,${t},1,0,0:0:0:0:`);
  return `osu file format v14

[General]
AudioFilename: ${audioName}
Mode: 3

[Metadata]
Title:auv1 demo
Artist:maniamap e2e
Creator:e2e
Version:${keys}K

[Difficulty]
HPDrainRate:7
CircleSize:${keys}
OverallDifficulty:7
ApproachRate:5
SliderMultiplier:1.4
SliderTickRate:1

[TimingPoints]
0,${BEAT},4,1,0,60,1,0

[HitObjects]
${notes.join('\n')}
`;
}
function readNotes(text) {
  const keys = Number(/CircleSize:\s*(\d+)/.exec(text)[1]);
  const body = text.split('[HitObjects]')[1] ?? '';
  return body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const p = l.split(','), type = Number(p[3]);
    return `${p[2]}|${Math.floor(Number(p[0]) * keys / 512)}|${type & 128 ? p[5].split(':')[0] : ''}`;
  });
}

const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-auv1-'));
const { wav } = clickTrack(30);
const audioName = 'auv1 demo.wav';
writeFileSync(join(dir, audioName), wav);

const browser = await chromium.launch();
for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  const osuPath = join(dir, `auv1-${keys}k.osu`);
  writeFileSync(osuPath, chartText(keys, audioName));
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 920 }, acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  const chart = async () => { await page.waitForTimeout(1100); return readNotes(await page.evaluate(() => localStorage.getItem('maniamap.autosave.v1'))); };
  const blur = () => page.evaluate(() => document.activeElement?.blur?.());

  await page.setInputFiles('#open-map', osuPath);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const original = await chart();

  await page.click('[data-editor-mode="compose"]');
  await page.click('[data-tab="lens"]');
  await page.waitForFunction(() => /auv1 ready/.test(document.getElementById('lens-avail').textContent));
  const names = await page.$$eval('#lens-pick option', (os) => os.map((o) => o.textContent));
  check(names.includes('Balanced') && names.includes('Vocal focus, airy'), `built-in lenses listed: ${names.join(', ')}`);

  // export -> import gives the same bytes; a broken lens is refused with a reason
  await page.selectOption('#lens-pick', 'builtin:vocal-airy');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#lens-export')]);
  const exported = readFileSync(await dl.path(), 'utf8');
  check(dl.suggestedFilename() === 'Vocal focus, airy.lens.json', `export file name: ${dl.suggestedFilename()}`);
  await page.setInputFiles('#lens-file', { name: 'x.lens.json', mimeType: 'application/json', buffer: Buffer.from(exported) });
  await page.waitForFunction(() => /Imported/.test(document.getElementById('lens-msg').textContent));
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#lens-export')]);
  check(readFileSync(await dl2.path(), 'utf8') === exported, 'imported lens exports the same bytes');
  await page.setInputFiles('#lens-file', { name: 'bad.lens.json', mimeType: 'application/json', buffer: Buffer.from(exported.replace('"candidates": 8', '"candidates": 8.0')) });
  await page.waitForFunction(() => /Not a valid lens/.test(document.getElementById('lens-msg').textContent));
  check(/candidates/.test(await page.textContent('#lens-msg')), `broken lens refused: ${await page.textContent('#lens-msg')}`);

  // tension curve: T toggles, double-click adds a point, Ctrl+Z removes it
  await blur();
  await page.keyboard.press('t');
  check(/tension edit ON/.test(await page.textContent('#status')), 'T turns tension editing on');
  // the waveform column sits right of the lanes (Editor geometry: colW, fieldX, +8)
  const box = await page.$eval('#field', (c) => { const r = c.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const colW = Math.max(14, Math.min(70, Math.floor((box.w - 40 - 90) / keys)));
  const fieldX = Math.max(20, Math.floor((box.w - (colW * keys + 90)) / 2));
  const waveX = fieldX + colW * keys + 8;
  const count = () => page.textContent('#lens-t-count');
  await page.mouse.dblclick(box.x + waveX + 40, box.y + box.h / 3);
  check(/^1 point$/.test(await count()), `double-click adds a target point (${await count()})`);
  await blur();
  await page.keyboard.press('Control+z');
  check(/no target curve/.test(await count()), 'Ctrl+Z removes it again');
  await page.keyboard.press('t');
  await page.click('#lens-t-seed');
  const seeded = Number((await count()).split(' ')[0]);
  check(seeded >= 10, `"From chart" seeds one point per bar (${seeded})`);
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'the curve never changes the notes');

  // regenerate bars 2..4 (4000..8000 ms): set the range a bit off the bars, 1/4-beat steps of 125 ms
  await page.click('[data-tab="auto"]');
  await blur();
  await page.keyboard.press('Home');
  for (let i = 0; i < 33; i++) await page.keyboard.press('ArrowUp');
  await page.click('#range-a');
  for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowUp');
  await page.click('#range-b');
  await page.click('[data-tab="lens"]');
  await blur();
  await page.keyboard.press('g');
  await page.waitForFunction(() => /candidates in/.test(document.getElementById('lens-status').textContent), null, { timeout: 30000 });
  const range = await page.textContent('#range-out');
  check(range === '0:04.000 → 0:08.000', `the range snaps to bars: ${range}`);
  const st = await page.textContent('#lens-status');
  check(/^8 candidates in \d+ ms · candidate 1\/8/.test(st), `8 candidates shown: ${st}`);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'auv1-candidates.png') });
  await blur();
  await page.keyboard.press('Tab');
  check(/^candidate 2\/8/.test(await page.textContent('#lens-status')), 'Tab shows the next candidate');
  await page.keyboard.press('Enter');
  const after = await chart();
  const outside = (ns) => ns.filter((k) => { const t = Number(k.split('|')[0]); return t < 4000 || t >= 8000; });
  check(JSON.stringify(outside(after)) === JSON.stringify(outside(original)), 'notes outside the range are unchanged');
  const inside = after.filter((k) => { const t = Number(k.split('|')[0]); return t >= 4000 && t < 8000; });
  const before = original.filter((k) => { const t = Number(k.split('|')[0]); return t >= 4000 && t < 8000; });
  check(inside.length > 0 && JSON.stringify(inside) !== JSON.stringify(before), `the range holds the adopted candidate (${before.length} -> ${inside.length} notes)`);
  check(/adopted candidate 2/.test(await page.textContent('#status')), 'adopting is reported');
  await page.keyboard.press('Control+z');
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'Ctrl+Z restores the chart in one step');

  await page.keyboard.press('g');
  await page.waitForFunction(() => /candidates in/.test(document.getElementById('lens-status').textContent));
  await blur();
  await page.keyboard.press('Escape');
  check(/candidates discarded/.test(await page.textContent('#status')) && (await page.textContent('#lens-status')) === '', 'Esc discards the candidates');
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'discarding changes nothing');

  // reference chart: picked in the browser, sent as osu_text, cleared again
  const regen = async () => {
    await page.evaluate(() => { document.getElementById('lens-status').textContent = ''; document.getElementById('lens-msg').hidden = true; });
    await page.keyboard.press('g');
    await page.waitForFunction(() => /candidates in/.test(document.getElementById('lens-status').textContent) || !document.getElementById('lens-msg').hidden, null, { timeout: 30000 });
    const st = await page.textContent('#lens-status');
    await blur();
    await page.keyboard.press('Escape');
    return st;
  };
  await page.setInputFiles('#lens-ref-osu-file', osuPath);
  await page.waitForFunction(() => !document.getElementById('lens-ref-osu-clear').hidden);
  check((await page.textContent('#lens-ref-osu-name')) === basename(osuPath), `reference chart named: ${await page.textContent('#lens-ref-osu-name')}`);
  await page.fill('#lens-ref-osu-from', '2');
  await blur();
  await regen();
  check(/both the start and end bar/.test(await page.textContent('#lens-msg')), `a half-filled bar range is refused: ${await page.textContent('#lens-msg')}`);
  await page.fill('#lens-ref-osu-to', '12');
  await blur();
  const withRef = await regen();
  check(/ · reference applied · strength [\d.]+ · \d+ bars? dropped · style \[/.test(withRef), `the reference result is shown: ${withRef}`);
  await page.click('#lens-ref-osu-clear');
  check((await page.textContent('#lens-ref-osu-name')) === 'no reference chart' && (await page.inputValue('#lens-ref-osu-from')) === '', 'Clear forgets the reference chart and its bars');
  await blur();
  const noRef = await regen();
  check(/candidates in/.test(noRef) && !/reference/.test(noRef), `no reference is sent after Clear: ${noRef}`);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'auv1-lens-tab.png') });
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  await ctx.close();
}

if (notInstalled) {
  console.log('\n== auv1 not installed');
  const page = await browser.newPage();
  await page.goto(`${notInstalled}/#editor`);
  await page.click('[data-editor-mode="compose"]');
  await page.click('[data-tab="lens"]');
  await page.waitForFunction(() => document.getElementById('lens-avail').textContent.length > 0);
  check(/not set up/.test(await page.textContent('#lens-avail')), `the tab says why: ${await page.textContent('#lens-avail')}`);
  check(await page.isDisabled('#lens-run'), 'Regenerate is disabled');
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
