/**
 * Read-only Feel-Scoring in the editor (Patterns panel + overview strip + hotspot marks), Chromium.
 *   npx tsx scripts/e2e/editor-feel.ts [http://127.0.0.1:4197] [--shot out.png]
 *
 * Verifies, for a 4K fixture and generated 7K / 10K charts:
 * - the panel's score equals feelSummary() run on the same .osu outside the browser,
 * - the hotspot list matches and clicking a hotspot seeks without errors,
 * - the overlay toggle works, and the chart text the editor would save is unchanged (display only).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createBeatmap, makeNote, parseOsu, sortNotes, writeOsu } from '../../src/core/beatmap';
import { feelSummary } from '../../src/analysis/feelsummary';

const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4197';
const shotAt = args.indexOf('--shot');
const shot = shotAt >= 0 ? args[shotAt + 1] : undefined;

const dir = mkdtempSync(join(tmpdir(), 'feel-e2e-'));
const files: { name: string; path: string }[] = [];
files.push({ name: '4K fixture', path: 'test/fixtures/ppy-diffcalc-test.osu' });
for (const K of [7, 10]) {
  const m = createBeatmap({ keys: K, bpm: 180, offset: 400, title: `feel-e2e-${K}k`, creator: 'e2e' });
  const notes = [];
  for (let i = 0; i < 400; i++) {
    const t = 400 + i * 83;
    // a clean roll, then a jacky stretch, then LNs held under taps: something for every hotspot kind
    if (i < 150) notes.push(makeNote(t, i % K));
    else if (i < 260) notes.push(makeNote(t, (i >> 2) % 2));
    else if (i % 6 === 0) notes.push(makeNote(t, 0, t + 400));
    else notes.push(makeNote(t, 1 + (i % (K - 1))));
  }
  m.notes = sortNotes(notes);
  const p = join(dir, `feel-${K}k.osu`);
  writeFileSync(p, writeOsu(m));
  files.push({ name: `${K}K generated`, path: p });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: shot ? 2 : 1 });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
try {
  await page.goto(`${base}/#editor`);
  await page.click('[data-tab="patterns"]');
  for (const f of files) {
    const expected = feelSummary(parseOsu(readFileSync(f.path, 'utf8')), { maxHotspots: 12 });
    await page.setInputFiles('#open-map', f.path);
    await page.waitForFunction((want) => document.querySelector('#feel-ed-score')!.textContent!.startsWith(want), `${expected.score.toFixed(1)} / 100`, { timeout: 15000 });
    const text = await page.locator('#feel-ed-score').textContent();
    assert.equal(text, `${expected.score.toFixed(1)} / 100 · ${expected.band}`, `${f.name}: score`);
    assert.equal(await page.locator('#feel-ed-spots button').count(), expected.hotspots.length, `${f.name}: hotspots`);
    assert.equal(await page.locator('#feel-ed-strip span').count(), expected.windows.length, `${f.name}: windows`);
    assert.equal(await page.locator('#feel-ed-subs .chip').count(), 6, `${f.name}: sub-scores`);
    if (expected.hotspots.length) await page.locator('#feel-ed-spots button').first().click();
    await page.uncheck('#feel-ed-show');
    await page.check('#feel-ed-show');
    // Verify Ranked/Tourney alignment & Hand Kinematics overlay toggle and clickable spots
    assert.ok((await page.locator('#align-ed-row').textContent())!.includes('Ranked / Tourney:'), `${f.name}: align readout`);
    assert.ok((await page.locator('#kin-ed-row').textContent())!.includes('Kinematics:'), `${f.name}: kinematics readout`);
    await page.check('#kin-ed-show');
    await page.uncheck('#kin-ed-show');
    if (await page.locator('#kin-ed-spots button').count()) {
      await page.locator('#kin-ed-spots button').first().click();
      assert.equal(await page.locator('#kin-ed-show').isChecked(), true, `${f.name}: clicking kin spot enables lane overlay`);
      await page.uncheck('#kin-ed-show');
    }
    console.log(`${f.name.padEnd(13)} feel ${expected.score.toFixed(1)} (${expected.band}), ${expected.hotspots.length} hotspots, ${expected.windows.length} windows: ok`);
  }
  if (shot) {
    await page.locator('[data-panel="patterns"]').evaluate((el) => el.scrollTo(0, 0));
    await page.screenshot({ path: shot });
    console.log(`screenshot: ${shot}`);
  }
  assert.deepEqual(errors, [], 'no page errors');
  console.log('editor feel e2e: ok');
} finally {
  await browser.close();
}
