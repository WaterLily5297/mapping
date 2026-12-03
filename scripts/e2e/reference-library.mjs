/**
 * Headless Chromium E2E test for the Pattern Reference Library (`#view-reference`) and its
 * Editor integration: verifies all built-in SVG cards render with zero broken sprite icons or
 * page errors, tests 1K–18K key adaptation, Good-vs-Bad comparison, Mirror/Shift/Flow toggles,
 * inserting a reference into Editor, finding similar references, and rearranging an Editor
 * selection while preserving timestamps.
 *
 *   node dist/cli.mjs editor --port 4198 --no-open &
 *   node scripts/e2e/reference-library.mjs [http://127.0.0.1:4198] [--shots DIR]
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4198';
const shotsIdx = process.argv.indexOf('--shots');
const shots = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;

const ok = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok  ${msg}`);
};

function audioFixture() {
  const rate = 22050, frames = rate * 12;
  const buffer = Buffer.alloc(44 + 2 * frames);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + frames * 2, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / rate, phase = t % (1 / 3);
    buffer.writeInt16LE(Math.round(20000 * Math.sin(2 * Math.PI * 92 * phase) * Math.exp(-45 * phase)), 44 + 2 * frame);
  }
  return { name: 'reference-clicks.wav', mimeType: 'audio/wav', buffer };
}

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : {},
);
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

await page.goto(`${url}/#reference`);
await page.waitForSelector('#view-reference:not([hidden])');
await page.waitForSelector('#ref-grid .ref-card');

const cardCount = await page.locator('#ref-grid .ref-card').count();
ok(cardCount >= 20, `built-in library renders ${cardCount} reference cards`);

// Verify every visible SVG icon resolves and charts have real dimensions
const svgCheck = await page.evaluate(() => {
  const broken = [];
  let icons = 0;
  let charts = 0;
  for (const svg of document.querySelectorAll('#view-reference svg, #appbar svg')) {
    const box = svg.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    const use = svg.querySelector(':scope > use');
    if (use) {
      icons++;
      const id = (use.getAttribute('href') ?? '').slice(1);
      if (!document.getElementById(id)) broken.push(id);
    } else if (svg.classList.contains('viz')) {
      charts++;
    }
  }
  return { icons, charts, broken };
});
ok(svgCheck.broken.length === 0, `all ${svgCheck.icons} SVG icons resolve cleanly`);
ok(svgCheck.charts >= 20, `${svgCheck.charts} SVG reference diagrams rendered`);

// Switch key counts across 1K, 7K, 14K (co-op), 18K
for (const k of ['1', '7', '14', '18', '4']) {
  await page.selectOption('#ref-keys', k);
  const label = await page.locator('#ref-detail-aliases').textContent();
  ok(label && label.includes(`viewing ${k}K`), `adapted stage diagram cleanly to ${k}K`);
}

// Toggle Good vs Bad modding contrast card
await page.click('#ref-cats button[data-cat="contrast"]');
const contrastCount = await page.locator('#ref-grid .ref-card').count();
ok(contrastCount >= 3, `Good vs Bad category lists ${contrastCount} modding contrasts`);
await page.click('#ref-grid .ref-card >> nth=0');
ok((await page.locator('#ref-stage-svg .ref-compare-pair').count()) === 1, 'Good vs Bad side-by-side comparison renders');
if (shots) await page.screenshot({ path: join(shots, 'reference-contrast.png') });

// Reset to all, toggle mirror & shift, then insert at Editor cursor
await page.click('#ref-cats button[data-cat="all"]');
await page.click('#ref-grid .ref-card >> nth=0');
await page.click('#ref-toggle-mirror');
await page.click('#ref-shift-right');
ok((await page.locator('#ref-shift-v').textContent()) === '+1', 'column shift updated to +1');
if (shots) await page.screenshot({ path: join(shots, 'reference-atlas.png') });

await page.click('#ref-insert-editor');
await page.waitForSelector('#view-editor:not([hidden])');
const statusAfterInsert = await page.locator('#status').textContent();
ok(statusAfterInsert && statusAfterInsert.includes('Inserted'), `inserted reference into Editor (${statusAfterInsert})`);

// In Editor Patterns tab, run "Find similar references" on the inserted selection
await page.click('#tabs button[data-tab="patterns"]');
await page.click('#ed-ref-find');
await page.waitForSelector('#ed-ref-matches .ref-sim-row');
const simCount = await page.locator('#ed-ref-matches .ref-sim-row').count();
ok(simCount >= 3, `Find similar references returned ${simCount} ranked matches`);

// Click "Apply flow" to rearrange selection while preserving timestamps
await page.click('#ed-ref-matches [data-sim-apply] >> nth=0');
const statusAfterFlow = await page.locator('#status').textContent();
ok(statusAfterFlow && statusAfterFlow.includes('Rearranged'), `rearranged selection with reference flow (${statusAfterFlow})`);

await page.click('#ed-ref-audio');
ok(/Load audio/.test(await page.locator('#ed-ref-matches').textContent()), 'audio suggestions handle an empty Editor');
await page.setInputFiles('#open-audio', audioFixture());
await page.waitForFunction(() => /Audio reference-clicks.wav loaded/.test(document.getElementById('status').textContent));
await page.click('#ed-ref-audio');
await page.waitForSelector('#ed-ref-matches .ref-sim-row');
ok(await page.locator('#ed-ref-matches .ref-sim-row').count() === 4, 'Editor suggests four references for the audio under the cursor');
await page.locator('#ed-ref-matches [data-sim-open]').first().click();
await page.waitForSelector('#view-reference:not([hidden])');
await page.click('#ref-suggest-audio');
await page.waitForSelector('#ref-audio-matches .ref-sim-row');
ok(await page.locator('#ref-audio-matches .ref-sim-row').count() === 4, 'the Reference Library suggests the same four patterns');
const suggested = await page.locator('#ref-audio-matches .ref-sim-row b').first().textContent();
await page.fill('#ref-search', 'no matching pattern');
await page.locator('#ref-audio-matches [data-sim-open]').first().click();
ok(await page.locator('#ref-detail-title').textContent() === suggested, 'a suggestion opens even if a library filter excluded it');

await page.click('#appbar .viewtabs button[data-view="studio"]');
await page.setInputFiles('#st-file', audioFixture());
await page.waitForFunction(() => !document.getElementById('st-generate').disabled, null, { timeout: 60000 });
await page.click('#st-gen-mode button[data-mode="parts"]');
ok(!await page.locator('#st-sec-flow-option').isVisible(), 'unpinned sections hide the flow option');
await page.click('#appbar .viewtabs button[data-view="reference"]');
await page.click('#ref-apply-studio');
const flow = page.locator('#st-sec-apply-reference-flow');
ok(await flow.isVisible() && !await flow.isChecked(), 'pinning a reference offers opt-in flow');
await flow.check();
await page.click('#st-engine button[data-engine="builtin"]');
await page.click('#st-generate');
await page.waitForSelector('#st-result:not([hidden])', { timeout: 60000 });
ok(await flow.isChecked(), 'Quick rules generation keeps the selected reference-flow setting');

ok(errors.length === 0, `zero page/console errors${errors.length ? `: ${errors.join('; ')}` : ''}`);

await browser.close();
console.log('reference library e2e: ok');
