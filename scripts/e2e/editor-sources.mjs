/**
 * Browser test of Editor > Sources (instrument and vocal regions) with the normal controls; needs
 * Chromium + Playwright.
 *
 *   npm run build && node dist/cli.mjs editor --port 4193 --no-open &
 *   node scripts/e2e/editor-sources.mjs [http://127.0.0.1:4193] [--keys 1,4,18] [--shots DIR]
 *
 * Song (32 s): drums 0–20 s, bass 6–26 s, a sung line (vibrato) 10–13 s and 14–18 s, a steady synth
 * 22–30 s. A vocals stem of the sung line and a MIDI file (Lead Vocal + Drums at 120 BPM) come with it.
 * Checks: the mix estimate finds drums, bass and the mid-range parts near where they are, marked as an estimate;
 * the stem's regions sit within 80 ms of the truth; the MIDI parts are read; accepting, correcting an
 * edge with End = now, renaming, approving, adding by hand and Use as range work, and none of it
 * changes the chart; the annotations come back from an exported .osz.
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4193';
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number), shots = arg('--shots');

const SR = 22050, LEN = 32;
let seed = 11;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
function tone(out, t0, t1, f0, amp, vibrato = 0, glideEvery = 0) {
  let ph = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(out.length, t1 * SR); i++) {
    const t = i / SR, step = glideEvery ? Math.floor((t - t0) / glideEvery) % 3 : 0;
    const f = f0 * 2 ** ((vibrato * Math.sin(2 * Math.PI * 5.5 * t) + step * 200) / 1200);
    ph += (2 * Math.PI * f) / SR;
    const env = Math.min(1, (t - t0) / 0.05, (t1 - t) / 0.05);
    out[i] += amp * env * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.3 * Math.sin(3 * ph));
  }
}
function drums(out, t0, t1, bpm = 120) {
  const beat = 60 / bpm;
  for (let t = t0; t < t1 - 0.01; t += beat) {
    const s0 = Math.floor(t * SR);
    for (let i = 0; i < 0.15 * SR && s0 + i < out.length; i++) out[s0 + i] += Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-i / SR * 30)) * i / SR) * Math.exp(-i / SR * 25) * 0.6;
    const h = Math.floor((t + beat / 2) * SR);
    for (let i = 0; i < 0.06 * SR && h + i < out.length; i++) out[h + i] += noise() * 0.35 * Math.exp(-i / SR * 50);
  }
}
const VOCAL = [[10, 13], [14, 18]];
function wavOf(out) {
  const n = out.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[i] * 16000))), 44 + i * 2);
  return buf;
}
const mix = new Float32Array(LEN * SR), vocals = new Float32Array(LEN * SR);
drums(mix, 0, 20);
tone(mix, 6, 26, 55, 0.35);
for (const [a, b] of VOCAL) { tone(mix, a, b, 330, 0.25, 40); tone(vocals, a, b, 330, 0.25, 40); }
tone(mix, 22, 30, 440, 0.25, 0, 1);

/** format 1 MIDI at 120 BPM: Lead Vocal (the sung line) and Drums (channel 10) */
function midi() {
  const ppq = 480, out = [];
  const u32 = (v) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  const vlq = (v, d) => { const b = [v & 0x7f]; while ((v >>= 7)) b.unshift((v & 0x7f) | 0x80); d.push(...b); };
  const chunk = (d) => { out.push(0x4d, 0x54, 0x72, 0x6b); u32(d.length); out.push(...d); };
  out.push(0x4d, 0x54, 0x68, 0x64); u32(6); out.push(0, 1, 0, 3, ppq >> 8, ppq & 255);
  chunk([0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x2f, 0]);
  const track = (name, ch, notes) => {
    const d = [0, 0xff, 0x03]; const nb = [...Buffer.from(name)]; vlq(nb.length, d); d.push(...nb);
    const evs = notes.flatMap(([b, len, p]) => [[Math.round(b * ppq), 1, p], [Math.round((b + len) * ppq), 0, p]]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let last = 0;
    for (const [t, on, p] of evs) { vlq(t - last, d); last = t; d.push((on ? 0x90 : 0x80) | ch, p, on ? 100 : 0); }
    d.push(0, 0xff, 0x2f, 0); chunk(d);
  };
  // 120 BPM: a beat is 0.5 s; the sung line in half-beat notes
  const sung = VOCAL.flatMap(([a, b]) => Array.from({ length: (b - a) * 2 }, (_, k) => [a * 2 + k, 0.9, 64 + (k % 3)]));
  track('Lead Vocal', 0, sung);
  track('Kit', 9, Array.from({ length: 40 }, (_, k) => [k, 0.25, 36]));
  return Buffer.from(out);
}

function chart(keys, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys);
  const notes = Array.from({ length: 24 }, (_, k) => `${x(k % keys)},192,${1000 + k * 1000},1,0,0:0:0:0:`);
  return `osu file format v14

[General]
AudioFilename: ${audioName}
Mode: 3

[Metadata]
Title:Sources demo
Artist:maniamap e2e
Creator:e2e
Version:${keys}K sources

[Difficulty]
HPDrainRate:7
CircleSize:${keys}
OverallDifficulty:7
ApproachRate:5
SliderMultiplier:1.4
SliderTickRate:1

[TimingPoints]
0,500,4,1,0,60,1,0

[HitObjects]
${notes.join('\n')}
`;
}
let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const parseSpan = (text) => {
  const m = text.match(/(\d+):(\d+\.\d+)–(\d+):(\d+\.\d+)/);
  return m ? [Math.round((+m[1] * 60 + +m[2]) * 1000), Math.round((+m[3] * 60 + +m[4]) * 1000)] : null;
};

const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-sources-'));
const audioName = 'sources demo.wav';
writeFileSync(join(dir, audioName), wavOf(mix));
writeFileSync(join(dir, 'Sources demo - Vocals.wav'), wavOf(vocals));
writeFileSync(join(dir, 'sources demo.mid'), midi());
const browser = await chromium.launch();
for (const keys of KEYS) {
  console.log(`\n== ${keys}K`);
  const osu = join(dir, `sources-${keys}k.osu`);
  writeFileSync(osu, chart(keys, audioName));
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  const chartNow = async () => { await page.waitForTimeout(1100); return await page.evaluate(() => { const t = localStorage.getItem('maniamap.autosave.v1') ?? ''; return t.slice(t.indexOf('[HitObjects]')) + t.slice(t.indexOf('[TimingPoints]'), t.indexOf('[HitObjects]')); }); };
  await page.setInputFiles('#open-map', osu);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const original = await chartNow();
  await page.click('[data-tab="sources"]');
  const status = () => page.textContent('#status');
  const groups = async () => page.$$eval('#src-events .src-group', (els) => els.map((e) => e.textContent));
  const rowsOf = async (source, origin) => page.$$eval('#src-events > *', (els, [s, o]) => {
    const out = []; let on = false;
    for (const e of els) {
      if (e.classList.contains('src-group')) on = e.querySelector('b').textContent === s && e.textContent.includes(o);
      else if (on) out.push(e.querySelector('.grow').textContent);
    }
    return out;
  }, [source, origin]);

  // 1. the mix alone
  await page.click('#src-mix');
  await page.waitForFunction(() => /^Estimated|failed/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  console.log(`  ${await status()}`);
  const est = async (s) => (await rowsOf(s, 'estimate from the mix')).map(parseSpan);
  const near = (spans, t0, t1, tol) => spans.some((r) => r && Math.abs(r[0] - t0) < tol && Math.abs(r[1] - t1) < tol);
  check(near(await est('drums'), 0, 20000, 1500), 'mix estimate: drums 0–20 s');
  check(near(await est('bass'), 6000, 26000, 1500), 'mix estimate: bass 6–26 s');
  check(near(await est('melody or vocals'), 10000, 18000, 1500) && near(await est('melody or vocals'), 22000, 30000, 1500), 'mix estimate: the sung line and the synth as "melody or vocals" (no vocal claim from the mix)');
  check((await page.$$('#src-events .src-ev.estimate')).length > 0 && /low-confidence/.test(await status()), 'estimates are marked as such');
  check(await chartNow() === original, 'estimating changes nothing in the chart');

  // 2. a stem
  await page.setInputFiles('#src-stems', join(dir, 'Sources demo - Vocals.wav'));
  await page.waitForFunction(() => /Vocals\.wav: /.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  console.log(`  ${await status()}`);
  const stemRows = await rowsOf('vocals', 'stem ');
  const stemSpans = stemRows.map(parseSpan);
  console.log(`    ${stemRows.join(' | ')}`);
  check(stemSpans.length === 2 && VOCAL.every(([a, b], i) => Math.abs(stemSpans[i][0] - a * 1000) <= 80 && Math.abs(stemSpans[i][1] - b * 1000) <= 80), 'the stem: two sung lines, edges within 80 ms');
  check(stemRows.every((r) => /±\d+ ms/.test(r) && +r.match(/(\d+)% sure/)[1] >= 80), 'stem regions show edge uncertainty and high confidence');

  // 3. MIDI
  await page.setInputFiles('#src-midi', join(dir, 'sources demo.mid'));
  await page.waitForFunction(() => /\.mid: /.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  console.log(`  ${await status()}`);
  const midiRows = await rowsOf('Lead Vocal', 'MIDI ');
  console.log(`    ${midiRows.join(' | ')}`);
  const midiVocal = midiRows.map(parseSpan);
  check(midiVocal.length === 2 && VOCAL.every(([a, b], i) => Math.abs(midiVocal[i][0] - a * 1000) <= 60 && Math.abs(midiVocal[i][1] - b * 1000) <= 120), 'MIDI: Lead Vocal plays where the sung line is');
  check((await groups()).some((g) => /^Kit/.test(g)), 'MIDI: the drum track is its own part');
  check(await chartNow() === original, 'loading stems and MIDI changes nothing in the chart');

  // 4. review and correct
  const stemGroup = (await page.$$eval('#src-events > *', (els) => els.map((e) => (e.classList.contains('src-group') ? e.textContent : '')))).findIndex((t) => /^vocals.*stem/.test(t));
  const stemRow = (k) => `#src-events > * >> nth=${stemGroup + 1 + k}`;
  await page.click(`${stemRow(0)} >> button:text-is("Accept")`);
  check((await page.$$('#src-notes .src-an')).length === 1 && /\baccepted\b/.test(await page.textContent(`${stemRow(0)} >> .grow`)) && (await page.$$(`${stemRow(0)} >> .grow .accepted svg`)).length === 1, 'Accept makes an annotation; the finding shows as accepted');
  await page.click(`${stemRow(1)} >> .grow`); // seeks to the second line's start
  await page.click('#src-notes .src-an >> nth=0 >> button:text-is("End = now")');
  const corrected = await page.textContent('#src-notes .src-an >> nth=0 >> .grow');
  const cs = parseSpan(corrected);
  check(cs && Math.abs(cs[0] - 10000) <= 80 && Math.abs(cs[1] - stemSpans[1][0]) <= 2 && /corrected/.test(corrected), `End = now corrects the edge (${corrected})`);
  check(parseSpan(await page.textContent(`${stemRow(0)} >> .grow`))?.[1] === stemSpans[0][1], 'the finding itself is not changed');
  await page.fill('#src-notes .src-an >> nth=0 >> input.src-name', 'lead vocal');
  await page.press('#src-notes .src-an >> nth=0 >> input.src-name', 'Enter');
  await page.click('#src-notes .src-an >> nth=0 >> button:text-is("Use as range")');
  check(/0:(09|10)\.\d{3} → 0:1[34]\.\d{3}/.test(await page.textContent('#range-out')) && /lead vocal/.test(await status()), `Use as range sets the auto-map range (${await page.textContent('#range-out')})`);
  await page.click(`${stemRow(1)} >> button:text-is("Reject")`);
  check(/rejected/.test(await page.textContent(`${stemRow(1)} >> .grow`)), 'Reject marks the finding');
  await page.fill('#src-new-name', 'guitar');
  await page.click('#src-add');
  check((await page.$$eval('#src-notes .src-an input.src-name', (els) => els.map((e) => e.value))).sort().join(',') === 'guitar,lead vocal', 'Add at the cursor adds a hand-made region');
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'sources-panel.png') });
  check(await chartNow() === original, 'reviewing and correcting change nothing in the chart');

  // 5. saved with the mapset
  const before = await page.$$eval('#src-notes .src-an', (els) => els.map((e) => `${e.querySelector('input').value} ${e.querySelector('.grow').textContent}`));
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-osz')]);
  const osz = join(dir, `sources-${keys}k.osz`);
  await dl.saveAs(osz);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  await page.setInputFiles('#open-map', osz);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  await page.click('[data-tab="sources"]');
  const after = await page.$$eval('#src-notes .src-an', (els) => els.map((e) => `${e.querySelector('input').value} ${e.querySelector('.grow').textContent}`));
  check(JSON.stringify(after) === JSON.stringify(before), `the reopened .osz brings back the ${before.length} annotations`);
  check(/rejected/.test(await page.textContent(`${stemRow(1)} >> .grow`)) && (await groups()).length >= 5, 'and the findings with their review state');
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await page.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
