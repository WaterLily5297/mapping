/**
 * Separate one short song through the local editor and regenerate at every key count.
 *   npx tsx scripts/e2e/editor-instruments.ts SONG [http://127.0.0.1:4197]
 * Needs Playwright and the locally installed Demucs separator. CHROMIUM_PATH is optional.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { basename } from 'node:path';
import { chromium } from 'playwright';
import { createBeatmap, getKeys, parseOsu, writeOsu } from '../../src/core/beatmap';
import { bands, musicEvents, musicRole } from '../../src/automap/musicchart';
import { buildMusicMap, windowAt } from '../../src/automap/musicmap';
import { INSTRUMENT_PARTS, instrumentName } from '../../src/automap/instrumentparts';
import { SYNC_LEAD_MS } from '../../src/automap/sounddriven';

const [song, base = 'http://127.0.0.1:4197'] = process.argv.slice(2);
assert(song, 'pass a short song with an audible bass and lead');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
try {
  await page.goto(`${base}/#editor`);
  await page.setInputFiles('#open-audio', song);
  await page.waitForFunction(() => /loaded/i.test(document.querySelector('#status')!.textContent!));
  assert(await page.locator('#gen-preview').isVisible(), 'the workbench opens with Compose');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#wb-load-stems')]);
  assert(chooser.isMultiple(), 'the workbench opens the shared stem loader');
  const [job] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/separation/jobs') && r.request().method() === 'POST'),
    page.click('#wb-separate', { timeout: 15000 }),
  ]);
  assert(job.ok(), await job.text());
  const { id } = await job.json();
  await page.waitForFunction(() => /^Separated in|^Separation failed/.test(document.querySelector('#status')!.textContent!), null, { timeout: 180000 });
  assert.match((await page.textContent('#status'))!, /^Separated in/);
  assert(await page.locator('#gen-instruments').isChecked(), 'separation enables instrument charting');
  await page.click('#wb-stems > summary');
  assert.equal(await page.locator('#stems-list .stem:visible').count(), 8);
  assert.equal(await page.getByRole('checkbox', { name: /Use .* for chart analysis/ }).count(), 6);
  await page.locator('#stems-list .stem', { hasText: 'bass' }).getByRole('button', { name: 'Solo bass (separated)', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status')!.textContent!.includes('Playing bass (separated)'));
  await page.click('#wb-stems > summary');
  assert(await page.locator('#src-events .src-group').count() >= 3, 'instrument regions in Sources');

  // Decode the actual stems the server returned, using the same browser audio path as the editor.
  const rate = 22050, parts = [];
  for (const name of INSTRUMENT_PARTS) {
    const samples = await page.evaluate(async ({ id, name, rate }) => {
      const r = await fetch(`api/separation/jobs/${id}/${name}`, { headers: { 'x-maniamap': '1' } });
      if (!r.ok) throw new Error(`Missing ${name} stem`);
      const ctx = new AudioContext();
      const buffer = await ctx.decodeAudioData(await r.arrayBuffer());
      const off = new OfflineAudioContext(1, Math.ceil(buffer.duration * rate), rate);
      const source = off.createBufferSource(); source.buffer = buffer; source.connect(off.destination); source.start();
      const bytes = new Uint8Array((await off.startRendering()).getChannelData(0).buffer);
      await ctx.close();
      let encoded = '';
      for (let i = 0; i < bytes.length; i += 0x8000) encoded += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(encoded);
    }, { id, name, rate });
    const bytes = Buffer.from(samples, 'base64');
    parts.push({ pcm: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), rate, instrument: instrumentName(name), source: 'separated' as const });
  }
  const music = buildMusicMap(parts);
  const byTime = new Map<number, ReturnType<typeof musicEvents>>();
  for (const event of musicEvents(music)) {
    const time = Math.round(event.t + SYNC_LEAD_MS);
    const list = byTime.get(time) ?? [];
    list.push(event);
    byTime.set(time, list);
  }
  let holds = 0, leftBass = 0, bass = 0, bandLead = 0, lead = 0;
  await page.click('[data-rp="generate"]');
  await page.locator('#gen-holds').press('End');
  await page.selectOption('#gen-scope', 'song');
  await page.click('#gen-preview');
  await page.locator('#gen-timeline').waitFor({ state: 'visible', timeout: 60000 });
  if (music.suspectedJumps.length) {
    const jump = page.getByRole('button', { name: /Listen to suspected pitch jump/ }).first();
    await jump.waitFor({ state: 'visible', timeout: 60000 });
    await jump.press('Enter');
    await page.waitForFunction(() => (document.querySelector('#play') as HTMLElement).dataset.state === 'playing');
    await page.click('#play');
    console.log('Suspected pitch jump plays from the preview timeline');
  }
  const timbre = page.getByRole('button', { name: /Listen to timbre shift.*brightness.*attack/ }).first();
  if (await timbre.count()) {
    await timbre.press('Enter');
    await page.waitForFunction(() => (document.querySelector('#play') as HTMLElement).dataset.state === 'playing');
    await page.click('#play');
    console.log('Timbre shifts show brightness and attack and play from the preview timeline');
  } else {
    assert.equal(await page.locator('[data-preview-track="timbre"]').textContent(), 'No strong shifts');
  }
  await page.click('#gen-cancel');
  assert(await page.locator('#gen-timeline').isHidden(), 'clearing the preview removes its markers');
  await page.getByText('Generation settings', { exact: true }).click();
  for (let keys = 1; keys <= 18; keys++) {
    const map = createBeatmap({ keys, title: 'Instruments end to end', version: `${keys}K`, audioFilename: basename(song) });
    await page.setInputFiles('#open-map', { name: `${keys}K.osu`, mimeType: 'text/plain', buffer: Buffer.from(writeOsu(map)) });
    await page.waitForFunction((name) => document.querySelector('#status')!.textContent!.startsWith(`Opened ${name}.`), `${keys}K.osu`);
    await page.selectOption('#gen-scope', 'song');
    await page.check('#gen-instruments');
    const learnedLanes = page.locator('#gen-learned-lanes');
    assert.equal(await learnedLanes.isVisible(), keys === 4 || keys === 7);
    if (keys === 4) {
      await learnedLanes.uncheck();
      await page.click('#gen-preview');
      await page.locator('#gen-timeline').waitFor({ state: 'visible', timeout: 60000 });
      await learnedLanes.check();
      assert(await page.locator('#gen-timeline').isHidden(), 'switching layouts clears the prior preview');
    }
    await page.click('#gen-apply');
    await page.waitForFunction(() => /^Regenerated|^Generation failed/.test(document.querySelector('#status')!.textContent!), null, { timeout: 180000 });
    assert.match((await page.textContent('#status'))!, /^Regenerated/);
    const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save-osu')]);
    const stream = await saved.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const result = parseOsu(Buffer.concat(chunks).toString());
    assert.equal(getKeys(result), keys);
    assert(result.notes.length > 10, `${keys}K has music notes`);
    for (const note of result.notes) {
      assert(note.column >= 0 && note.column < keys);
      const events = byTime.get(note.time);
      assert(events?.length, `${keys}K note at ${note.time} matches a part sound or melody start`);
      if (note.endTime !== undefined) {
        assert(events.some((e) => e.end !== undefined && Math.round(e.end + SYNC_LEAD_MS) === note.endTime), `${keys}K hold ends with its event`);
        holds++;
      }
      if (keys === 7 && events.length === 1) {
        const [event] = events;
        const window = windowAt(music, event.t);
        const roles = window?.active.map((inst) => musicRole(window, inst)) ?? [];
        const layout = bands([...roles, event.role], keys);
        const band = layout.get(event.role)!;
        if (event.role === 'bass') { bass++; if (note.column <= Math.max(2, band.hi)) leftBass++; }
        if (event.role === 'main' && roles.includes('bass')) {
          lead++;
          assert([...layout.values()].every((b) => b.hi - b.lo <= band.hi - band.lo));
          if (note.column >= band.lo && note.column <= band.hi) bandLead++;
        }
      }
    }
    console.log(`${keys}K: ${result.notes.length} notes matched`);
  }
  assert(holds > 0, 'checked at least one exact hold end');
  assert(bass > 0 && leftBass === bass, `7K bass left: ${leftBass}/${bass}`);
  assert(lead > 0 && bandLead > lead / 2, `7K lead in the widest band: ${bandLead}/${lead}`);
  assert.match((await page.textContent('#gen-music'))!, /Instrument stems · Lead/);
  await page.click('#wb-stems > summary');
  await page.getByRole('checkbox', { name: 'Use bass (separated) for chart analysis' }).uncheck();
  assert.match((await page.textContent('#gen-music'))!, /Stem selection changed/);
  await page.setViewportSize({ width: 1024, height: 768 });
  assert(await page.locator('#rightpanel').isHidden());
  await page.click('#workbench-toggle');
  assert(await page.locator('#gen-preview').isVisible(), 'the workbench is reachable on a narrow layout');
  assert.deepEqual(errors, []);
  console.log(`${holds} exact hold ends; bass left ${leftBass}/${bass}; lead in widest band ${bandLead}/${lead}`);
} finally { await browser.close(); }
