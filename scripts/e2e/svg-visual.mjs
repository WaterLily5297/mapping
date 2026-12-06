/**
 * Headless check that the SVG icons and charts render (non-zero size, no broken sprite references)
 * and that the Generate screen, the Sections panel, the result card and the editor raise no console
 * or page errors. The AI endpoints are answered by the test, so no model is needed.
 *
 *   node dist/cli.mjs editor --port 4197 --no-open &
 *   node scripts/e2e/svg-visual.mjs [http://127.0.0.1:4197] [--shots DIR]
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4197';
const shotsIdx = process.argv.indexOf('--shots');
const shots = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;

function wav(bpm = 150, seconds = 40, sr = 22050) {
  const n = Math.floor(seconds * sr), pcm = new Int16Array(n), beat = 60 / bpm;
  for (let b = 0; b * beat < seconds; b++) {
    if (b * beat > 16 && b * beat < 20) continue; // a quiet gap the section detector can call a break
    const s0 = Math.floor(b * beat * sr);
    for (let i = 0; i < sr * 0.15 && s0 + i < n; i++) { const t = i / sr; pcm[s0 + i] = Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-t * 30)) * t) * Math.exp(-t * 20) * 18000; }
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  Buffer.from(pcm.buffer).copy(buf, 44);
  return buf;
}
const song = join(mkdtempSync(join(tmpdir(), 'maniamap-svg-')), 'svg test.wav');
writeFileSync(song, wav());
const osu = ['osu file format v14', '', '[General]', 'AudioFilename: svg test.wav', 'Mode: 3', '', '[Metadata]', 'Title:t', 'Artist:a', 'Creator:maniamap', 'Version:AI', '',
  '[Difficulty]', 'CircleSize:4', 'OverallDifficulty:8', 'HPDrainRate:8', '', '[TimingPoints]', '0,400,4,2,0,70,1,0', '', '[HitObjects]',
  ...Array.from({ length: 180 }, (_, i) => `${[64, 192, 320, 448][(i * 3) % 4]},192,${i * 200},${i % 9 === 0 ? 128 : 1},0,${i % 9 === 0 ? `${i * 200 + 300}:` : ''}0:0:0:0:`)].join('\n');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
await page.route('**/api/ai/status', (r) => r.fulfill({ json: { available: true, dir: '/fake', loras: [] } }));
await page.route('**/api/ai/jobs', (r) => r.fulfill({ json: { id: 'j1' } }));
// the app follows AI jobs over SSE: answer with the final status event (the stream then closes)
const sseStatus = (status) => `event: status\ndata: ${JSON.stringify(status)}\n\n`;
await page.route(/\/api\/ai\/jobs\/j\d+\/events$/, (r) => r.fulfill({ contentType: 'text/event-stream', body: sseStatus({ state: 'done', seconds: 1, log: [], osu, stars: 2.4, styleCheck: [], issues: [
  { code: 'min-gt-max-nps', severity: 'warn', stage: 'post-process', params: ['minNps', 'maxNps'], message: 'Min NPS is above Max NPS.', resolution: 'Max wins.' },
] }) }));
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`ok  ${m}`); };
const shot = async (name, sel) => { if (shots) await (sel ? page.locator(sel) : page).screenshot({ path: join(shots, `${name}.png`) }); };

/** every visible SVG under a root: icons resolve to a sprite symbol, charts have a real size */
async function checkSvgs(root, label) {
  const r = await page.evaluate((root) => {
    const out = { icons: 0, charts: 0, broken: [], tiny: [] };
    for (const svg of document.querySelectorAll(`${root} svg`)) {
      const box = svg.getBoundingClientRect();
      if (!box.width && !box.height) continue; // hidden
      const use = svg.querySelector(':scope > use');
      if (use) {
        out.icons++;
        const id = (use.getAttribute('href') ?? '').slice(1);
        if (!document.getElementById(id)) out.broken.push(id);
      } else if (svg.classList.contains('viz')) {
        out.charts++;
        if (box.width < 40 || box.height < 20) out.tiny.push(`${svg.getAttribute('class')} ${box.width}x${box.height}`);
      }
    }
    return out;
  }, root);
  ok(r.broken.length === 0, `${label}: ${r.icons} icons all resolve${r.broken.length ? ` (missing ${r.broken.join(', ')})` : ''}`);
  ok(r.tiny.length === 0, `${label}: ${r.charts} charts have a real size${r.tiny.length ? ` (${r.tiny.join('; ')})` : ''}`);
  return r;
}

await page.goto(`${url}/#generate`);
await page.setInputFiles('#st-file', song);
await page.waitForFunction(() => !document.getElementById('st-generate').disabled, null, { timeout: 60000 });
await page.click('#st-engine button[data-engine="ai"]');
await page.click('#st-keys .keychip:text-is("4K")');
await checkSvgs('#view-studio', 'Generate settings');
ok((await page.locator('#st-keys-hands svg.viz').count()) === 1, 'the key picker shows the hand split');
ok((await page.locator('.stage-chip').count()) > 4, 'stage chips are filled in');
await shot('generate-settings');

// Part by part
await page.click('#st-gen-mode button[data-mode="parts"]');
await page.waitForSelector('#st-sections-panel:not([hidden])');
await page.click('#st-sec-auto');
await page.waitForFunction(() => document.querySelectorAll('#st-sec-timeline [data-sec]').length > 0, null, { timeout: 20000 });
const nSec = await page.locator('#st-sec-timeline [data-sec]').count();
ok(nSec > 0, `the section timeline draws ${nSec} sections`);
await page.locator('#st-sec-timeline [data-sec]').first().click();
await page.waitForFunction(() => document.querySelector('#st-sec-preview svg.viz-pattern'), null, { timeout: 5000 });
ok(true, 'the pattern preview is an SVG');
// a contradiction: Min NPS above Max NPS
await page.fill('#st-sec-min-nps', '14'); await page.dispatchEvent('#st-sec-min-nps', 'input'); await page.dispatchEvent('#st-sec-min-nps', 'change');
await page.fill('#st-sec-max-nps', '6'); await page.dispatchEvent('#st-sec-max-nps', 'input'); await page.dispatchEvent('#st-sec-max-nps', 'change');
await page.waitForFunction(() => /NPS/.test(document.getElementById('st-sec-issues')?.textContent ?? ''), null, { timeout: 5000 });
ok(true, `the section shows the Min/Max NPS conflict: "${(await page.textContent('#st-sec-issues')).trim().slice(0, 90)}"`);
for (const k of [7, 12, 18]) {
  await page.click(`#st-keys .keychip:text-is("${k}K")`);
  await page.waitForTimeout(150);
  const lanes = await page.locator('#st-sec-preview .pv-lane').count();
  ok(lanes === k, `${k}K preview has ${lanes} lanes${k > 10 ? ' and a co-op divider' : ''}`);
  if (k > 10) ok(await page.locator('#st-sec-preview .pv-coop').count() === 1, `${k}K co-op divider`);
}
await checkSvgs('#st-sections-panel', 'Sections panel');
await shot('sections-panel', '#st-sections-panel');
await page.click('#st-keys .keychip:text-is("4K")');

// whole-song result
await page.click('#st-gen-mode button[data-mode="whole"]');
await page.click('#st-generate');
await page.waitForFunction(() => document.getElementById('st-busy').hidden && !document.getElementById('st-result').hidden, null, { timeout: 120000 });
ok(await page.locator('#r-graph svg.viz').count() === 1, 'the difficulty curve is an SVG');
ok(await page.locator('#r-targets svg.viz').count() >= 1, 'target vs result is drawn');
ok(/Min NPS/.test(await page.textContent('#r-issues')), 'the result lists the resolved conflicts');
await page.locator('#r-graph svg').hover({ position: { x: 200, y: 40 } });
ok(((await page.textContent('#r-graph-readout')) ?? '').trim().length > 0, 'hovering the curve shows a readout');
await checkSvgs('#st-result', 'Result');
await shot('result', '#st-result');

// editor
await page.click('#r-editor');
await page.waitForSelector('#view-editor:not([hidden])');
await page.waitForTimeout(800);
await checkSvgs('#view-editor', 'Editor');
ok(await page.locator('#play').getAttribute('data-state') === 'paused', 'the play button carries its state');
await shot('editor');

ok(errors.length === 0, `no console or page errors${errors.length ? ':\n  ' + errors.join('\n  ') : ''}`);
await browser.close();
console.log('svg visual e2e: ok');
