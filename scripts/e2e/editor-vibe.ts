/**
 * Vibe Mapping in the Compose workbench, on the stereo test song with known sounds (vibe-song.ts).
 *   npx tsx scripts/e2e/editor-vibe.ts [http://127.0.0.1:4197]
 * For every key count 1–18 the chart the editor writes must equal the Vibe Mapping generator run on
 * the same samples. The preview must list every sound (start, end and how it was found, left/right,
 * lane), show the collision, and play a sound or a collision when clicked.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createBeatmap, getKeys, parseOsu, writeOsu } from '../../src/core/beatmap';
import { detectAttacks } from '../../src/automap/attacks';
import { generateVibe, VIBE_ATTACKS } from '../../src/automap/vibemapping';
import { vibeTestSong, SR } from '../bench/vibe-song';

const [base = 'http://127.0.0.1:4197'] = process.argv.slice(2);
const song = vibeTestSong();
const { L, R } = song;

// 16-bit stereo WAV; the samples here are the ones the browser decodes
const pcm16 = Buffer.alloc(L.length * 4);
for (let i = 0; i < L.length; i++) {
  pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), i * 4);
  pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), i * 4 + 2);
  L[i] = pcm16.readInt16LE(i * 4) / 32768; R[i] = pcm16.readInt16LE(i * 4 + 2) / 32768;
}
const header = Buffer.alloc(44);
header.write('RIFF', 0); header.writeUInt32LE(36 + pcm16.length, 4); header.write('WAVE', 8);
header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
header.writeUInt32LE(SR, 24); header.writeUInt32LE(SR * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
header.write('data', 36); header.writeUInt32LE(pcm16.length, 40);
const file = join(mkdtempSync(join(tmpdir(), 'vibe-')), 'vibe-song.wav');
writeFileSync(file, Buffer.concat([header, pcm16]));
const mono = L.map((x, i) => (x + R[i]) / 2);
const attacks = detectAttacks(mono, SR, { left: L, right: R, sensitivity: 0.5, ...VIBE_ATTACKS });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
const playing = async () => { await page.waitForFunction(() => document.querySelector('#play')!.textContent === '❚❚'); await page.click('#play'); };
try {
  await page.goto(`${base}/#editor`);
  await page.setInputFiles('#open-audio', file);
  await page.waitForFunction(() => /loaded/i.test(document.querySelector('#status')!.textContent!));
  await page.click('[data-rp="generate"]');
  await page.check('#gen-vibe');
  assert(await page.locator('#gen-vibe-opts').isVisible(), 'Vibe Mapping settings show');
  assert(!(await page.locator('#gen-stars').isVisible()), 'no star target');
  assert(!(await page.locator('#gen-instruments').isChecked()), 'separate from instrument building');
  await page.selectOption('#gen-scope', 'song');

  for (let keys = 1; keys <= 18; keys++) {
    const map = createBeatmap({ keys, title: 'Vibe end to end', version: `${keys}K`, audioFilename: 'vibe-song.wav' });
    await page.setInputFiles('#open-map', { name: `${keys}K.osu`, mimeType: 'text/plain', buffer: Buffer.from(writeOsu(map)) });
    await page.waitForFunction((name) => document.querySelector('#status')!.textContent!.startsWith(`Opened ${name}.`), `${keys}K.osu`);
    assert(!(await page.locator('#gen-learned-lanes').isVisible()), 'no Ranked lane option');
    await page.click('#gen-preview');
    await page.locator('#gen-timeline').waitFor({ state: 'visible', timeout: 120000 });
    const want = generateVibe([{ name: 'mix', attacks, pcm: mono, rate: SR, left: L, right: R }], { keys, holdFromMs: 100, range: { lo: 0, hi: L.length / SR * 1000 } });
    assert.match((await page.textContent('#gen-note'))!, new RegExp(`${want.report.sounds} sounds`));
    const clashes = page.locator('[data-preview-track="collisions"] button');
    assert.equal(await clashes.count(), want.report.collisions, `${keys}K collision markers`);
    const rows = page.locator('#gen-sounds .sound-table button:not(.head)');
    assert.equal(await rows.count(), want.report.sounds, `${keys}K sound rows`);
    if (keys === 4) {
      await page.click('#gen-sounds > summary');
      // a row: start, end (found by), lane, L / R, x, written; clicking plays it
      const hold = want.sounds.find((s) => Math.abs(s.detected - song.collisionHold.t) <= 8)!;
      const cells = await rows.nth(want.sounds.indexOf(hold)).locator('span').allTextContents();
      assert.deepEqual(cells.slice(0, 3), [String(hold.time), `${hold.end} (level)`, '1']);
      assert.equal(cells[3], '100 / 0');
      await rows.nth(want.sounds.indexOf(hold)).click();
      await playing();
      const blocked = want.sounds.find((s) => s.blockedBy && Math.abs(s.detected - song.collision.t) <= 8)!;
      assert(blocked, 'the far-left sound inside the far-left hold is blocked');
      assert.match((await rows.nth(want.sounds.indexOf(blocked)).textContent())!, /no: a hold/);
      assert.match((await clashes.last().getAttribute('aria-label'))!, /lane 1 .*taken by a hold/);
      await clashes.last().click();
      await playing();
      await page.click('#gen-sounds > summary');
    }
    await page.click('#gen-apply');
    await page.waitForFunction(() => /^Regenerated|^Generation failed/.test(document.querySelector('#status')!.textContent!), null, { timeout: 60000 });
    assert.match((await page.textContent('#status'))!, /^Regenerated/);
    const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save-osu')]);
    const chunks: Buffer[] = [];
    for await (const chunk of await saved.createReadStream()) chunks.push(Buffer.from(chunk));
    const result = parseOsu(Buffer.concat(chunks).toString());
    assert.equal(getKeys(result), keys);
    // the browser decodes the same samples with float rounding of its own: a time on a .5 ms edge
    // may round the other way, so starts and ends agree within 1 ms; lanes and holds exactly
    assert.equal(result.notes.length, want.map.notes.length, `${keys}K note count`);
    let off = 0;
    result.notes.forEach((n, i) => {
      const w = want.map.notes[i];
      assert(Math.abs(n.time - w.time) <= 1 && n.column === w.column && (n.endTime === undefined) === (w.endTime === undefined), `${keys}K note ${i}: ${n.time}/${n.column} vs ${w.time}/${w.column}`);
      if (w.endTime !== undefined) assert(Math.abs(n.endTime! - w.endTime) <= 1, `${keys}K hold end ${i}`);
      if (n.time !== w.time || n.endTime !== w.endTime) off++;
    });
    console.log(`${keys}K: ${result.notes.length} notes (${want.report.holds} holds) from ${want.report.sounds} sounds, ${want.report.collisions} collisions listed; saved chart = generator (${off} note${off === 1 ? '' : 's'} 1 ms apart by rounding)`);
  }
  assert.deepEqual(errors, []);
  console.log('Vibe Mapping end to end: ok');
} finally {
  await browser.close();
}
