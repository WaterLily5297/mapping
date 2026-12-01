/**
 * Strict audio mode in the Compose workbench, on a stereo test song with known sounds.
 *   npx tsx scripts/e2e/editor-strict.ts [http://127.0.0.1:4197]
 * The song has sounds at irregular milliseconds, panned with the equal-power law to known positions,
 * some long (holds) and one short sound on the left while a left hold rings (a collision). For
 * every key count 1–18 the chart written by the editor must match the strict generator run on the
 * same samples, and each sound must sit in the lane of its position with its measured length.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createBeatmap, getKeys, parseOsu, writeOsu } from '../../src/core/beatmap';
import { detectAttacks } from '../../src/automap/attacks';
import { generateStrict, laneForPan } from '../../src/automap/strictaudio';

const [base = 'http://127.0.0.1:4197'] = process.argv.slice(2);
const SR = 22050, LEN = 12;

// ---- the test song
const L = new Float32Array(LEN * SR), R = new Float32Array(LEN * SR);
const truth: { t: number; len: number; pan: number }[] = [];
function tone(t0: number, len: number, f: number, pan: number, amp = 0.3, record = true) {
  const th = ((pan + 1) * Math.PI) / 4, gl = Math.cos(th), gr = Math.sin(th);
  const s0 = Math.round((t0 * SR) / 1000), n = Math.round((len * SR) / 1000), edge = 0.002 * SR;
  for (let i = 0; i < n && s0 + i < L.length; i++) {
    const env = Math.min(1, i / edge, (n - i) / (10 * edge));
    const v = amp * env * (Math.sin((2 * Math.PI * f * i) / SR) + 0.3 * Math.sin((4 * Math.PI * f * i) / SR));
    L[s0 + i] += gl * v; R[s0 + i] += gr * v;
  }
  if (record) truth.push({ t: t0, len, pan });
}
const pans = [-1, -0.55, -0.15, 0, 0.35, 0.8, 1];
let t = 413;
for (let i = 0; t < 9000; i++) {
  const len = i % 3 === 0 ? 450 : 70;
  tone(t, len, [300, 450, 2600, 3100][i % 4], pans[i % pans.length]);
  t += len + 157 + ((i * 37) % 90);
}
// a collision: a hard-left hold, and a higher hard-left sound while it rings
tone(9500, 1500, 300, -1);
const blocked = 10031;
tone(blocked, 80, 3000, -1, 0.45, false);

// 16-bit stereo WAV (decodes to the same samples in the browser and here)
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
const song = join(mkdtempSync(join(tmpdir(), 'strict-')), 'strict-song.wav');
writeFileSync(song, Buffer.concat([header, pcm16]));

const mono = L.map((x, i) => (x + R[i]) / 2);
const attacks = detectAttacks(mono, SR, { left: L, right: R, sensitivity: 0.5, detect: 'both', timeFrom: 'band', timePoint: 'slope', requireRise: true });

// ---- the editor
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
try {
  await page.goto(`${base}/#editor`);
  await page.setInputFiles('#open-audio', song);
  await page.waitForFunction(() => /loaded/i.test(document.querySelector('#status')!.textContent!));
  await page.click('[data-rp="generate"]');
  await page.check('#gen-strict');
  assert(await page.locator('#gen-strict-opts').isVisible(), 'strict settings show');
  assert(!(await page.locator('#gen-stars').isVisible()), 'no star target in strict mode');
  assert(!(await page.locator('#gen-instruments').isChecked()), 'strict and instrument building are separate choices');
  await page.selectOption('#gen-scope', 'song');

  for (let keys = 1; keys <= 18; keys++) {
    const map = createBeatmap({ keys, title: 'Strict end to end', version: `${keys}K`, audioFilename: 'strict-song.wav' });
    await page.setInputFiles('#open-map', { name: `${keys}K.osu`, mimeType: 'text/plain', buffer: Buffer.from(writeOsu(map)) });
    await page.waitForFunction((name) => document.querySelector('#status')!.textContent!.startsWith(`Opened ${name}.`), `${keys}K.osu`);
    assert(await page.locator('#gen-strict').isChecked());
    assert(!(await page.locator('#gen-learned-lanes').isVisible()), 'the Ranked lane option is not part of strict mode');
    await page.click('#gen-preview');
    await page.locator('#gen-timeline').waitFor({ state: 'visible', timeout: 120000 });
    const expected = generateStrict([{ name: 'mix', attacks, pcm: mono, rate: SR, left: L, right: R }], { keys, holdFromMs: 100, range: { lo: 0, hi: LEN * 1000 } });
    const note = (await page.textContent('#gen-note'))!;
    assert.match(note, new RegExp(`${expected.report.sounds} sounds`), note);
    const clashes = page.locator('[data-preview-track="collisions"] button');
    assert.equal(await clashes.count(), expected.report.collisions, `${keys}K collisions on the timeline`);
    if (keys === 4) {
      // the collision is listed with what took the lane, and plays from just before the hold's start
      assert(expected.collisions.some((c) => Math.abs(c.sound.time - blocked) <= 8 && c.sound.lane === 0));
      const label = (await clashes.first().getAttribute('aria-label'))!;
      assert.match(label, /lane 1 .*taken by a hold/);
      await clashes.first().click();
      await page.waitForFunction(() => document.querySelector('#play')!.textContent === '❚❚');
      await page.click('#play');
      assert.match(note, /1 sound not written/);
    }
    await page.click('#gen-apply');
    await page.waitForFunction(() => /^Regenerated|^Generation failed/.test(document.querySelector('#status')!.textContent!), null, { timeout: 60000 });
    assert.match((await page.textContent('#status'))!, /^Regenerated/);
    const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save-osu')]);
    const chunks: Buffer[] = [];
    for await (const chunk of await saved.createReadStream()) chunks.push(Buffer.from(chunk));
    const result = parseOsu(Buffer.concat(chunks).toString());
    assert.equal(getKeys(result), keys);
    const got = result.notes.map((n) => [n.time, n.column, n.endTime ?? null]);
    const want = expected.map.notes.map((n) => [n.time, n.column, n.endTime ?? null]);
    assert.deepEqual(got, want, `${keys}K chart matches the strict generator`);
    let holds = 0;
    const errs: number[] = [];
    for (const x of truth) {
      const n = result.notes.find((y) => Math.abs(y.time - x.t) <= 8);
      // with few lanes a sound can land in a lane a hold still takes: it is listed, not written
      if (!n && expected.collisions.some((c) => Math.abs(c.sound.time - x.t) <= 8)) continue;
      assert(n, `${keys}K note at ${x.t}`);
      errs.push(Math.abs(n.time - x.t));
      const u = ((x.pan + 1) / 2) * keys, onEdge = x.pan !== 0 && Math.abs(u - Math.round(u)) < 0.015 * keys && Math.round(u) > 0 && Math.round(u) < keys;
      if (onEdge) assert([Math.round(u) - 1, Math.round(u)].includes(n.column), `${keys}K lane at ${x.t}`);
      else assert.equal(n.column, laneForPan(x.pan, keys), `${keys}K lane at ${x.t} (pan ${x.pan})`);
      if (x.len >= 100) { assert(n.endTime !== undefined && Math.abs(n.endTime - (x.t + x.len)) < 15, `${keys}K hold end at ${x.t}`); holds++; }
    }
    errs.sort((a, b) => a - b);
    assert(errs[errs.length >> 1] <= 3, `${keys}K median start error ${errs[errs.length >> 1]} ms`);
    console.log(`${keys}K: ${result.notes.length} notes (start error median ${errs[errs.length >> 1]} ms, max ${errs[errs.length - 1]} ms), ${holds} holds at their length, ${expected.report.collisions} collisions shown, matched`);
  }
  assert.deepEqual(errors, []);
  console.log('strict audio end to end: ok');
} finally {
  await browser.close();
}
