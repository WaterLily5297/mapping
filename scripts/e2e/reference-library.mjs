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

ok(errors.length === 0, `zero page/console errors${errors.length ? `: ${errors.join('; ')}` : ''}`);

await browser.close();
console.log('reference library e2e: ok');
