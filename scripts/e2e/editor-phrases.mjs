/**
 * Browser test of Editor > Phrases (recurring phrases) with the normal controls; needs Chromium + Playwright.
 *
 *   npm run build && node dist/cli.mjs editor --port 4192 --no-open &
 *   node scripts/e2e/editor-phrases.mjs [http://127.0.0.1:4192] [--keys 1,4,18] [--shots DIR]
 *
 * Song: 4/4 at 128 BPM in bars A A A A B B B B A A A A C C C C A A X A (A repeats exactly at bar 8 and
 * changed at bar 16). Chart: notes in bars 0-3 (A), none in bars 8-11, one note in bar 17. Checks:
 * Find repeats lists A three times and changes nothing; approve and dismiss change nothing; "Copy A
 * here" onto bar 8 puts A's notes there beat for beat as one undoable step, and outside notes stay;
 * keep-existing + mirror onto bar 16 keeps the note already there; undo restores the chart.
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4192';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number), shots = arg('--shots');

const SR = 22050, BPM = 128, BEAT = 60 / BPM, FIRST = 0.5, BAR_MS = BEAT * 4 * 1000;
const P = {
  A: { kick: [0, 6, 8], snare: [4, 12], root: [110, 110, 146.8, 130.8] },
  B: { kick: [0, 3, 10], snare: [4, 12, 14], root: [98, 123.5, 98, 87.3] },
  C: { kick: [0, 8], snare: [4, 7, 12], root: [164.8, 146.8, 130.8, 123.5] },
  X: { kick: [0, 2, 8, 11], snare: [4, 12], root: [174.6, 174.6, 196, 196] },
};
const STRUCT = 'AAAABBBBAAAACCCCAAXA';
function wav() {
  const n = Math.ceil((FIRST + STRUCT.length * 4 * BEAT + 1) * SR), out = new Float32Array(n);
  let seed = 5; const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  [...STRUCT].forEach((p, b) => {
    const bt = FIRST + b * 4 * BEAT, pat = P[p];
    for (let s = 0; s < 16; s++) {
      const t0 = Math.floor((bt + (s * BEAT) / 4) * SR);
      if (pat.kick.includes(s)) for (let i = 0; i < 0.2 * SR; i++) out[t0 + i] += Math.sin(2 * Math.PI * (55 + 70 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 20) * 0.8;
      if (pat.snare.includes(s)) for (let i = 0; i < 0.12 * SR; i++) out[t0 + i] += noise() * Math.exp(-i / SR * 28) * 0.35;
      if (s % 2 === 0) for (let i = 0; i < 0.03 * SR; i++) out[t0 + i] += noise() * 0.1 * Math.exp(-i / SR * 90);
    }
    for (let k = 0; k < 4; k++) {
      const t0 = Math.floor((bt + k * BEAT) * SR), r = pat.root[k];
      for (let i = 0; i < BEAT * SR * 0.95; i++) { const e = Math.exp(-i / SR * 2); out[t0 + i] += 0.08 * e * (Math.sin(2 * Math.PI * r * i / SR) + Math.sin(2 * Math.PI * r * 1.26 * i / SR) + Math.sin(2 * Math.PI * r * 1.5 * i / SR)); }
    }
  });
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[i] * 20000))), 44 + i * 2);
  return buf;
}
// the chart's red line on the first downbeat, in the ranked convention (25 ms before the attack)
const DOWN = Math.round(FIRST * 1000 - 25);
const at = (bar, beat) => Math.round(DOWN + bar * BAR_MS + beat * BEAT * 1000);
function chart(keys, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys), last = keys - 1, mid = Math.floor(keys / 2);
  const tap = (t, c) => `${x(c)},192,${t},1,0,0:0:0:0:`;
  const hold = (t, c, e) => `${x(c)},192,${t},128,0,${e}:0:0:0:0:`;
  // A (bars 0-3): a figure per bar on the kick/snare, plus a hold
  const a = [tap(at(0, 0), 0), tap(at(0, 1), last), tap(at(0, 1.5), mid), tap(at(1, 0), last), hold(at(1, 2), 0, at(1, 3.5)), tap(at(2, 0), mid), tap(at(2, 3), last), tap(at(3, 0), 0)];
  const other = [tap(at(5, 0), mid), tap(at(17, 2), last), tap(at(14, 0), 0)];
  return `osu file format v14

[General]
AudioFilename: ${audioName}
Mode: 3

[Metadata]
Title:Phrases demo
Artist:maniamap e2e
Creator:e2e
Version:${keys}K phrases

[Difficulty]
HPDrainRate:7
CircleSize:${keys}
OverallDifficulty:7
ApproachRate:5
SliderMultiplier:1.4
SliderTickRate:1

[TimingPoints]
${DOWN},${BEAT * 1000},4,1,0,60,1,0

[HitObjects]
${[...a, ...other].join('\n')}
`;
}
function readOsu(text) {
  const sec = (name) => { const m = text.match(new RegExp(`\\[${name}\\]\\r?\\n([\\s\\S]*?)(\\r?\\n\\[|$)`)); return m ? m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []; };
  const keys = Number(sec('Difficulty').find((l) => l.startsWith('CircleSize'))?.split(':')[1]);
  const notes = sec('HitObjects').map((l) => { const p = l.split(','), n = { time: Number(p[2]), column: Math.floor(Number(p[0]) * keys / 512) }; if (Number(p[3]) & 128) n.endTime = Number(p[5].split(':')[0]); return n; });
  return { keys, notes, tps: sec('TimingPoints') };
}
const key = (n) => `${n.time}|${n.column}|${n.endTime ?? ''}`;
let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-phrases-'));
const audioName = 'phrases demo.wav';
writeFileSync(join(dir, audioName), wav());
const browser = await chromium.launch();
for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  const osu = join(dir, `phrases-${keys}k.osu`);
  writeFileSync(osu, chart(keys, audioName));
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  const chartNow = async () => { await page.waitForTimeout(1100); return readOsu(await page.evaluate(() => localStorage.getItem('maniamap.autosave.v1'))); };
  const undo = async () => { await page.evaluate(() => document.activeElement?.blur?.()); await page.keyboard.press('Control+z'); };
  await page.setInputFiles('#open-map', osu);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const original = await chartNow();
  await page.click('[data-tab="phrases"]');
  await page.click('#ph-find');
  await page.waitForFunction(() => /^Found \d+ recurring|No recurring phrases/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  const rows = await page.$$eval('#ph-list .ph-occ .grow', (els) => els.map((e) => e.textContent));
  console.log(`  ${await page.textContent('#ph-summary')}`);
  for (const r of rows) console.log(`    ${r}`);
  check(rows.length >= 3 && /first/.test(rows[0]), 'A is found with its repeats');
  const bar8 = rows.findIndex((r) => r.includes(fmt(at(8, 0))));
  const bar16 = rows.findIndex((r) => r.includes(fmt(at(16, 0))));
  check(bar8 > 0 && /same/.test(rows[bar8]), `the exact repeat at bar 8 (${fmt(at(8, 0))})`);
  check(bar16 > 0 && /changed/.test(rows[bar16]) && /bar 3 differs/.test(rows[bar16]), 'the changed repeat at bar 16, with its changed bar named');
  check(JSON.stringify(await chartNow()) === JSON.stringify(original), 'finding repeats changes nothing');
  await page.click(`#ph-list .ph-occ >> nth=${bar8} >> text=Approve`);
  await page.click(`#ph-list .ph-occ >> nth=${bar16} >> text=Dismiss`);
  check(await page.$eval(`#ph-list .ph-occ >> nth=${bar8}`, (e) => e.classList.contains('approved')) && await page.$eval(`#ph-list .ph-occ >> nth=${bar16}`, (e) => e.classList.contains('dismissed')), 'approve and dismiss mark the rows');
  check(JSON.stringify(await chartNow()) === JSON.stringify(original), 'approving and dismissing change nothing');
  await page.click(`#ph-list .ph-occ >> nth=${bar16} >> text=Restore`);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'phrases-panel.png') });

  // copy A onto bar 8 (replace mode)
  await page.uncheck('#ph-keep');
  await page.click(`#ph-list .ph-occ >> nth=${bar8} >> text=/Copy A here/`);
  const copied = await chartNow();
  console.log(`  ${await page.textContent('#status')}`);
  const aNotes = original.notes.filter((n) => n.time >= at(0, 0) && n.time < at(4, 0));
  const shift = at(8, 0) - at(0, 0);
  const expected = aNotes.map((n) => ({ time: n.time + shift, column: n.column, ...(n.endTime !== undefined ? { endTime: n.endTime + shift } : {}) }));
  const got = copied.notes.filter((n) => n.time >= at(8, 0) && n.time < at(12, 0));
  check(JSON.stringify(got.map(key)) === JSON.stringify(expected.map(key)), `A's ${aNotes.length} notes land on bar 8 beat for beat (holds included)`);
  const outside = (m) => m.notes.filter((n) => n.time < at(8, 0) || n.time >= at(12, 0)).map(key);
  check(JSON.stringify(outside(copied)) === JSON.stringify(outside(original)), 'notes outside the target are untouched');
  check(JSON.stringify(copied.tps) === JSON.stringify(original.tps), 'timing untouched');
  await undo();
  check(JSON.stringify(await chartNow()) === JSON.stringify(original), 'Undo removes the copy');

  // keep existing + mirror onto bar 16 (a note is already there at bar 17)
  await page.check('#ph-keep');
  if (keys > 1) await page.check('#ph-mirror');
  await page.click(`#ph-list .ph-occ >> nth=${bar16} >> text=/Copy A here/`);
  const kept = await chartNow();
  console.log(`  ${await page.textContent('#status')}`);
  check(kept.notes.some((n) => n.time === at(17, 2) && n.column === keys - 1), 'the note already in the target stays');
  check(!kept.notes.some((n) => n.time >= at(18, 0) - 1 && n.time < at(19, 0) - 1) && /left for you/.test(await page.textContent('#status')), 'the bar that sounds different (bar 18) is left for the mapper');
  const inTarget = kept.notes.filter((n) => n.time >= at(16, 0) && n.time < at(20, 0));
  check(inTarget.length > 1 && inTarget.every((n) => n.column >= 0 && n.column < keys), `the copy fills the target (${inTarget.length} notes, all in ${keys} columns)`);
  if (keys > 1) check(kept.notes.some((n) => n.time === at(16, 0) && n.column === keys - 1), 'mirrored: column 0 became the last column');
  await undo();
  check(JSON.stringify(await chartNow()) === JSON.stringify(original), 'Undo restores the chart');

  // adapt to the changed repeat: copy every bar, plus notes for the sounds it adds (X's extra kicks)
  await page.uncheck('#ph-skip');
  await page.check('#ph-extra');
  await page.uncheck('#ph-mirror').catch(() => {});
  await page.click(`#ph-list .ph-occ >> nth=${bar16} >> text=/Copy A here/`);
  const adapted = await chartNow();
  const msg = await page.textContent('#status');
  console.log(`  ${msg}`);
  const kicks = [at(18, 0.5), at(18, 2.75)];
  const fresh = adapted.notes.filter((n) => !original.notes.some((o) => o.time === n.time && o.column === n.column) && n.time >= at(16, 0) && n.time < at(20, 0));
  console.log(`  bar 16-19 new notes: ${fresh.map((n) => `${n.time}/${n.column}`).join(' ')}; X's extra kicks at ${kicks.join(', ')}`);
  check(/added for sounds the repeat adds/.test(msg) && adapted.notes.some((n) => kicks.some((k) => Math.abs(n.time - k) <= 2)), 'notes are added where the changed bar has kicks the first passage does not');
  await undo();
  check(JSON.stringify(await chartNow()) === JSON.stringify(original), 'Undo removes the adapted copy');
  await page.check('#ph-skip');
  await page.uncheck('#ph-extra');

  // review marks travel with the mapset: export, forget this browser's copy, open it again
  // set both marks exactly (row 8 may still be approved from above)
  if (await page.$(`#ph-list .ph-occ >> nth=${bar8} >> button:text-is("Approve")`)) await page.click(`#ph-list .ph-occ >> nth=${bar8} >> button:text-is("Approve")`);
  if (await page.$(`#ph-list .ph-occ >> nth=${bar16} >> button:text-is("Dismiss")`)) await page.click(`#ph-list .ph-occ >> nth=${bar16} >> button:text-is("Dismiss")`);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-osz')]);
  const osz = join(dir, `phrases-${keys}k.osz`);
  await dl.saveAs(osz);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', osz);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  await page.click('[data-tab="phrases"]');
  check(/2 saved review marks/.test(await page.textContent('#ph-summary')), 'the reopened .osz brings its 2 review marks');
  await page.click('#ph-find');
  await page.waitForFunction(() => /^Found \d+ recurring|No recurring phrases/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  check(await page.$eval(`#ph-list .ph-occ >> nth=${bar8}`, (e) => e.classList.contains('approved')) && await page.$eval(`#ph-list .ph-occ >> nth=${bar16}`, (e) => e.classList.contains('dismissed')), 'after Find repeats the saved approve and dismiss are back');
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await page.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);

function fmt(ms) { const m = Math.floor(ms / 60000), s = (ms - m * 60000) / 1000; return `${m}:${s.toFixed(3).padStart(6, '0')}`; }
