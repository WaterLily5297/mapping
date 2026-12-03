/**
 * Vibe Mapping v2 in the Compose workbench, on the stereo test song with known sounds (vibe-song.ts).
 *   npx tsx scripts/e2e/editor-vibe.ts [http://127.0.0.1:4197]
 *
 * Verifies:
 * - For every key count 1–18, the chart saved by the editor equals the independent Vibe v2
 *   generator run on the same samples (notes, lanes, holds, lossless round-trip).
 * - The preview lists every sound, displays collisions, opens the per-event inspector on click,
 *   renders Stage-3 musical analysis segments, plays sounds & collisions on click, supports
 *   synced A/B comparison with Previous Vibe v1, and exports the full JSON trace.
 * - Workbench: the synced spectrogram + stereo-pan strip render the song and every sound in view;
 *   collision auditioning plays the blocked sound, the blocking note, both, and the mix in context,
 *   records a verdict and exports it; the Strict-to-Playable draft fork (every key count) leaves no
 *   same-lane problems, saves as a separate difficulty, and leaves Strict v2 byte-identical (its
 *   exported trace before and after match, and the applied chart still equals the generator).
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createBeatmap, getKeys, parseOsu, writeOsu } from '../../src/core/beatmap';
import { playabilityIssues } from '../../src/analysis/playabledraft';
import { findSounds, placeVibe } from '../../src/vibe';
import { vibeTestSong, SR } from '../bench/vibe-song';

const [base = 'http://127.0.0.1:4197'] = process.argv.slice(2);
const song = vibeTestSong();
const { L, R } = song;

// 16-bit stereo WAV; the samples here are the ones the browser decodes
const pcm16 = Buffer.alloc(L.length * 4);
for (let i = 0; i < L.length; i++) {
  pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), i * 4);
  pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), i * 4 + 2);
  L[i] = pcm16.readInt16LE(i * 4) / 32768;
  R[i] = pcm16.readInt16LE(i * 4 + 2) / 32768;
}
const header = Buffer.alloc(44);
header.write('RIFF', 0); header.writeUInt32LE(36 + pcm16.length, 4); header.write('WAVE', 8);
header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
header.writeUInt32LE(SR, 24); header.writeUInt32LE(SR * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
header.write('data', 36); header.writeUInt32LE(pcm16.length, 40);
const file = join(mkdtempSync(join(tmpdir(), 'vibe-')), 'vibe-song.wav');
writeFileSync(file, Buffer.concat([header, pcm16]));

const found = findSounds([{ name: 'vibe-song.wav', rate: SR, left: L, right: R }], 10);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
const download = async (selector: string) => {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  const chunks: Buffer[] = [];
  for await (const chunk of await dl.createReadStream()) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};
const playing = async () => {
  await page.waitForFunction(() => (document.querySelector('#play') as HTMLElement).dataset.state === 'playing');
  await page.click('#play');
};
try {
  await page.goto(`${base}/#editor`);
  await page.setInputFiles('#open-audio', file);
  await page.waitForFunction(() => /loaded/i.test(document.querySelector('#status')!.textContent!));
  await page.click('[data-rp="generate"]');
  await page.check('#gen-vibe');
  assert(await page.locator('#gen-vibe-opts').isVisible(), 'Vibe Mapping settings show');
  assert.equal(await page.locator('#gen-vibe-engine').inputValue(), 'v2', 'Strict Vibe v2 is default');
  assert(!(await page.locator('#gen-stars').isVisible()), 'no star target');
  assert(!(await page.locator('#gen-instruments').isChecked()), 'separate from instrument building');
  await page.selectOption('#gen-scope', 'song');

  for (let keys = 1; keys <= 18; keys++) {
    const map = createBeatmap({ keys, title: 'Vibe v2 end to end', version: `${keys}K`, audioFilename: 'vibe-song.wav' });
    await page.setInputFiles('#open-map', { name: `${keys}K.osu`, mimeType: 'text/plain', buffer: Buffer.from(writeOsu(map)) });
    await page.waitForFunction((name) => document.querySelector('#status')!.textContent!.startsWith(`Opened ${name}.`), `${keys}K.osu`);
    assert(!(await page.locator('#gen-learned-lanes').isVisible()), 'no Ranked lane option');
    await page.click('#gen-preview');
    await page.locator('#gen-timeline').waitFor({ state: 'visible', timeout: 120000 });

    const want = placeVibe(found, { keys, holdFromMs: 100, range: { lo: 0, hi: (L.length / SR) * 1000 } });
    assert(want.trace.exportVerification.ok, `${keys}K generator round-trip ok`);
    assert.match((await page.textContent('#gen-note'))!, new RegExp(`${want.trace.summary.events} sounds`));

    const clashes = page.locator('[data-preview-track="collisions"] button');
    assert.equal(await clashes.count(), want.trace.summary.blocked, `${keys}K collision markers`);
    const rows = page.locator('#gen-sounds .sound-table button:not(.head)');
    assert.equal(await rows.count(), want.trace.summary.events, `${keys}K sound rows`);
    const musicalSegs = page.locator('[data-preview-track="musical"] button');
    assert((await musicalSegs.count()) >= 1, `${keys}K musical analysis segments visible`);

    if (keys === 4) {
      await page.click('#gen-sounds > summary');
      const hold = want.trace.events.find((s) => Math.abs(s.startMs - song.collisionHold.t) <= 8)!;
      const holdIdx = want.trace.events.indexOf(hold);
      const cells = await rows.nth(holdIdx).locator('span').allTextContents();
      assert.equal(cells[0], String(hold.note!.timeMs));
      assert.equal(cells[2], '1');
      assert.equal(cells[3], '100 / 0');
      await rows.nth(holdIdx).click();
      await playing();
      assert(await page.locator('#vibe-inspector').isVisible(), 'per-event inspector opens on row click');
      assert.match((await page.textContent('#vibe-inspector'))!, /Event:.*End reason:.*Stereo:/s);

      const blocked = want.trace.events.find((s) => s.status === 'blocked' && Math.abs(s.startMs - song.collision.t) <= 8)!;
      assert(blocked, 'far-left sound inside far-left hold is blocked');
      assert.match((await rows.nth(want.trace.events.indexOf(blocked)).textContent())!, /no: a hold/);
      assert.match((await clashes.last().getAttribute('aria-label'))!, /lane 1 .*taken by a hold/);
      await clashes.last().click();
      await playing();
      // picking a collision on the timeline selects it for auditioning
      assert(await page.locator('#vibe-audition').isVisible(), 'audition panel opens on a collision marker');
      assert.match((await page.textContent('#aud-title'))!, new RegExp(`^Collision ${want.trace.summary.blocked}/${want.trace.summary.blocked} at .*lane 1`));
      await page.click('#gen-sounds > summary');

      // Verify JSON trace export download
      const [jsonDl] = await Promise.all([page.waitForEvent('download'), page.click('#vibe-export-json')]);
      const jChunks: Buffer[] = [];
      for await (const chunk of await jsonDl.createReadStream()) jChunks.push(Buffer.from(chunk));
      const parsedTrace = JSON.parse(Buffer.concat(jChunks).toString());
      assert.equal(parsedTrace.engine, 'vibe2');
      assert.equal(parsedTrace.events.length, want.trace.events.length);

      // Synced spectrogram + stereo-pan overlay
      assert(await page.locator('#vibe-spectro').isVisible(), 'spectrogram shows for a Strict v2 preview');
      const spec = await page.evaluate(() => {
        const c = document.querySelector<HTMLCanvasElement>('#spec-canvas')!, g = c.getContext('2d')!;
        const px = g.getImageData(0, 0, c.width, c.height).data;
        let lit = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 60) lit++;
        return { cols: Number(c.dataset.cols), lit: lit / (px.length / 4), events: Number(document.querySelector<HTMLCanvasElement>('#spec-pan-strip')!.dataset.events) };
      });
      assert(spec.cols >= 200, `spectrogram columns ${spec.cols}`);
      assert(spec.lit > 0.02, `spectrogram shows energy (${(spec.lit * 100).toFixed(1)}% lit)`);
      assert.equal(spec.events, want.trace.events.filter((e) => e.status !== 'out-of-range').length, 'pan strip shows every sound in the scope');
      await page.selectOption('#spec-mode', 'follow');
      await page.click('#spec-canvas', { position: { x: 40, y: 40 } });
      assert.match((await page.getAttribute('#spec-canvas', 'data-view'))!, /^\d+-\d+$/);
      await page.selectOption('#spec-mode', 'scope');

      // Collision auditioning
      await page.click('#aud-next');
      assert.match((await page.textContent('#aud-title'))!, /^Collision 1\//);
      for (const [id, re] of [['#aud-blocked', /Auditioning blocked sound .*band-isolated/], ['#aud-blocker', /Auditioning blocking note/], ['#aud-ab', /blocking note, then blocked sound/], ['#aud-context', /the mix around both/]] as const) {
        await page.click(id);
        await page.locator('#aud-status').filter({ hasText: re }).waitFor({ timeout: 10000 });
      }
      await page.click('#aud-stop');
      await page.click('[data-verdict="artifact"]');
      assert(await page.locator('[data-verdict="artifact"].on').isVisible(), 'verdict marked');
      const audit = JSON.parse(await download('#aud-export'));
      assert.equal(audit.kind, 'maniamap-collision-audit');
      assert.equal(audit.collisions.length, want.trace.summary.blocked);
      assert.deepEqual(audit.collisions.filter((c: { verdict: string | null }) => c.verdict).map((c: { verdict: string }) => c.verdict), ['artifact']);

      // Verify A/B comparison with Previous Vibe v1 & diff summary, then switch back to v2
      await page.click('#vibe-cmp-v1');
      await page.locator('#vibe-diff-summary').waitFor({ state: 'visible', timeout: 60000 });
      assert.match((await page.textContent('#vibe-diff-summary'))!, /Diff \(Strict Vibe v2 vs Previous Vibe v1\)/);
      await page.click('#vibe-cmp-v2');
    }

    // Strict-to-Playable draft fork: a separate copy; Strict v2 stays byte-identical
    const traceBefore = await download('#vibe-export-json');
    await page.click('#draft-fork');
    await page.locator('#vibe-cmp-draft').waitFor({ state: 'visible' });
    const draftNote = (await page.textContent('#draft-note'))!;
    assert.match(draftNote, /overlaps: \d+ → 0\. Strict v2 is unchanged/, `${keys}K draft note: ${draftNote}`);
    assert.match(draftNote, /jacks under 70 ms: \d+ → 0; tight releases: \d+ → 0/);
    const draftDiff = (await page.textContent('#vibe-diff-summary'))!;
    assert.match(draftDiff, /Diff \(Strict Vibe v2 vs Playable draft\)/);
    if (/^0 changes/.test(draftNote)) assert.match(draftDiff, /lane diffs 0 · LN end diffs \(>=40ms\) 0$/, `${keys}K unchanged draft diffs as identical: ${draftDiff}`);
    assert.match((await page.textContent('#gen-note'))!, /Playable draft \(NOT strict/);
    if (keys === 4 || keys === 7 || keys === 18) {
      const draftOsu = parseOsu(await download('#draft-save'));
      assert.match(draftOsu.metadata.get('Version')!, /\(Playable draft\)$/);
      assert.equal(getKeys(draftOsu), keys);
      assert.deepEqual(playabilityIssues(draftOsu.notes, keys, 70, 40), { overlaps: 0, jacks: 0, tightReleases: 0 });
    }
    await page.click('#vibe-cmp-v2');
    assert.equal(await download('#vibe-export-json'), traceBefore, `${keys}K Strict v2 trace unchanged by the draft fork`);

    await page.click('#gen-apply');
    await page.waitForFunction(() => /^Regenerated|^Generation failed/.test(document.querySelector('#status')!.textContent!), null, { timeout: 60000 });
    assert.match((await page.textContent('#status'))!, /^Regenerated/);
    const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save-osu')]);
    const chunks: Buffer[] = [];
    for await (const chunk of await saved.createReadStream()) chunks.push(Buffer.from(chunk));
    const result = parseOsu(Buffer.concat(chunks).toString());
    assert.equal(getKeys(result), keys);
    assert.equal(result.notes.length, want.map.notes.length, `${keys}K note count`);
    let off = 0;
    result.notes.forEach((n, i) => {
      const w = want.map.notes[i];
      assert(Math.abs(n.time - w.time) <= 1 && n.column === w.column && (n.endTime === undefined) === (w.endTime === undefined), `${keys}K note ${i}: ${n.time}/${n.column} vs ${w.time}/${w.column}`);
      if (w.endTime !== undefined) assert(Math.abs(n.endTime! - w.endTime) <= 1, `${keys}K hold end ${i}`);
      if (n.time !== w.time || n.endTime !== w.endTime) off++;
    });
    console.log(`${keys}K: ${result.notes.length} notes (${want.trace.summary.holds} holds) from ${want.trace.summary.events} sounds, ${want.trace.summary.blocked} collisions listed; saved chart = generator (${off} note${off === 1 ? '' : 's'} 1 ms apart by rounding)`);
  }

  // Also verify Feel tab renders standalone Mathematical Feel Score
  await page.click('[data-rp="feel"]');
  await page.waitForFunction(() => /feel score/i.test(document.querySelector('#feel-nums')!.textContent ?? ''));

  assert.deepEqual(errors, []);
  console.log('Vibe Mapping v2 end to end: ok');
} finally {
  await browser.close();
}
