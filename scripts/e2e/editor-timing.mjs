/**
 * Browser test of the Editor timing workflow with Quick rules (no AI setup; needs Chromium + Playwright).
 *
 *   npm run build && node dist/cli.mjs editor --port 4191 --no-open &
 *   node scripts/e2e/editor-timing.mjs [http://127.0.0.1:4191] [--keys 1,4,18] [--shots DIR]
 *
 * For each key count: opens a chart with two red lines (the second one wrong), an SV point, notes
 * outside the range (with holds crossing both range edges and an overlap a chart-wide cleanup would
 * delete), then, only through the Editor's controls:
 *  1. Detect timing with no audio: refused, chart unchanged;
 *  2. Detect timing -> proposal shown, chart unchanged; Cancel -> chart unchanged, no undo step;
 *  3. a proposal goes stale when a red line is nudged (Apply disabled), Cancel;
 *  4. Detect again -> Apply: red lines replaced, SV, meter and notes unchanged; Undo / Redo;
 *  5. a range across the tempo change, Quick rules Generate (preset), then target stars: notes on
 *     both grids, everything outside the range unchanged, SV intact; Undo back each time;
 *     with "use the chart's timing" off the range still uses the chart's timing;
 *  6. Export .osz and open it again: key count and the accepted timing come back.
 * Fails (exit 1) on any check or page error.
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4191';
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const shots = arg('--shots');
const KEYS = (arg('--keys') ?? '1,4,18').split(',').map(Number);

import { clickTrack, BPM_A, BPM_B } from './click-track.mjs';
const song = () => clickTrack(90);

// ---- charts (osu! text) and a small reader for what the Editor autosaves
const beatA = 60000 / BPM_A, beatB = 60000 / BPM_B;
function chartText(keys, boundaryMs, audioName) {
  const x = (c) => Math.floor((c + 0.5) * 512 / keys);
  const tap = (t, c) => `${x(c)},192,${Math.round(t)},1,0,0:0:0:0:`;
  const hold = (t, c, e) => `${x(c)},192,${Math.round(t)},128,0,${Math.round(e)}:0:0:0:0:`;
  const last = keys - 1, mid = Math.floor(keys / 2);
  const onA = (k) => 300 + k * beatA / 4;
  const notes = [
    tap(onA(8), 0), tap(onA(16), last), tap(onA(24), mid),
    // an imported overlap far from the range (a note inside a hold): a chart-wide cleanup deletes it
    hold(onA(40), 0, onA(48)), tap(onA(44), 0),
    // a hold that starts before the range and ends inside it, and one that starts inside and ends after it
    hold(boundaryMs - 9 * beatA, last, boundaryMs - 6 * beatA),
    hold(boundaryMs + 6 * beatB, mid, boundaryMs + 10 * beatB),
    tap(boundaryMs - 2 * beatA, last), // inside the range: replaced
    tap(boundaryMs + 40 * beatB, 0), tap(boundaryMs + 60 * beatB, last),
  ];
  return `osu file format v14

[General]
AudioFilename: ${audioName}
Mode: 3

[Metadata]
Title:Timing demo
Artist:maniamap e2e
Creator:e2e
Version:${keys}K timing

[Difficulty]
HPDrainRate:7
CircleSize:${keys}
OverallDifficulty:7
ApproachRate:5
SliderMultiplier:1.4
SliderTickRate:1

[TimingPoints]
300,${beatA},3,1,0,60,1,1
20000,-71.4285714285714,3,1,0,60,0,0
${boundaryMs + 25},${60000 / 170},3,1,0,60,1,1

[HitObjects]
${notes.join('\n')}
`;
}
function readOsu(text) {
  const sec = (name) => {
    const m = text.match(new RegExp(`\\[${name}\\]\\r?\\n([\\s\\S]*?)(\\r?\\n\\[|$)`));
    return m ? m[1].split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//')) : [];
  };
  const keys = Number(sec('Difficulty').find((l) => l.startsWith('CircleSize'))?.split(':')[1]);
  const tps = sec('TimingPoints').map((l) => { const p = l.split(','); return { time: Number(p[0]), beatLength: Number(p[1]), meter: Number(p[2]), uninherited: p[6] === '1', effects: Number(p[7] ?? 0) }; });
  const notes = sec('HitObjects').map((l) => {
    const p = l.split(','), type = Number(p[3]);
    const n = { time: Number(p[2]), column: Math.floor(Number(p[0]) * keys / 512) };
    if (type & 128) n.endTime = Number(p[5].split(':')[0]);
    return n;
  });
  return { keys, tps, reds: tps.filter((t) => t.uninherited).sort((a, b) => a.time - b.time), greens: tps.filter((t) => !t.uninherited), notes };
}
const key = (n) => `${n.time}|${n.column}|${n.endTime ?? ''}`;
const onGrid = (t, red) => [1, 2, 3, 4, 6, 8, 12, 16].some((d) => { const s = red.beatLength / d, k = (t - red.time) / s; return Math.abs(k - Math.round(k)) * s <= 1; });
const redAt = (reds, t) => { let r = reds[0]; for (const x of reds) if (x.time <= t + 0.5) r = x; return r; };

let failures = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

const dir = mkdtempSync(join(tmpdir(), 'maniamap-e2e-timing-'));
const { wav, boundaryMs } = song();
const audioName = 'timing demo.wav';
writeFileSync(join(dir, audioName), wav);

const browser = await chromium.launch();
for (const keys of KEYS) {
  console.log(`\n== ${keys}K (true tempo change at ${boundaryMs} ms)`);
  const osuPath = join(dir, `timing-${keys}k.osu`);
  writeFileSync(osuPath, chartText(keys, boundaryMs, audioName));
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 920 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(`${url}/#editor`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('#view-editor:not([hidden])');
  const statusText = () => page.textContent('#status');
  /** the chart as the Editor holds it (its autosave, written 0.8 s after a change) */
  const chart = async () => { await page.waitForTimeout(1100); return readOsu(await page.evaluate(() => localStorage.getItem('maniamap.autosave.v1'))); };
  const blur = () => page.evaluate(() => (document.activeElement)?.blur?.());
  const undo = async () => { await blur(); await page.keyboard.press('Control+z'); };
  const redo = async () => { await blur(); await page.keyboard.press('Control+y'); };
  // tabs live in workspaces (Compose / Timing & SV / Design & Replay): switch to the one that has the tab
  const WORKSPACE = { timing: 'timing', sv: 'timing', song: 'design', design: 'design' };
  const tab = async (t) => { await page.click(`[data-editor-mode="${WORKSPACE[t] ?? 'compose'}"]`); await page.click(`[data-tab="${t}"]`); };

  await page.setInputFiles('#open-map', osuPath);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent));
  const original = await chart();
  check(original.keys === keys && original.reds.length === 2 && original.greens.length === 1, `opened: ${original.keys}K, 2 red lines + 1 SV, ${original.notes.length} notes`);

  // 1. no audio yet: refused, chart unchanged
  await tab('timing');
  await page.click('#detect-timing');
  await page.waitForTimeout(300);
  check(/Load an audio file first/.test(await statusText()) && await page.isHidden('#tp-proposal'), 'detect without audio is refused');

  await page.setInputFiles('#open-audio', join(dir, audioName));
  await page.waitForFunction(() => /loaded/.test(document.getElementById('status').textContent), null, { timeout: 60000 });

  // 2. detect -> proposal; the chart does not change while it is shown; Cancel keeps it
  await page.click('#detect-timing');
  await page.waitForSelector('#tp-proposal:not([hidden])', { timeout: 120000 });
  const rows = await page.$$eval('#tp-prop-rows tr', (trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent)));
  console.log(`  proposal: ${await page.textContent('#tp-prop-summary')}`);
  for (const r of rows) console.log(`    ${r.join(' | ')}`);
  check(rows.length >= 2 && rows.some((r) => r[0] !== 'same'), 'the proposal shows the current and proposed red lines');
  const fit = await page.textContent('#tp-prop-fit');
  const [fitNow, fitProp] = (fit.match(/(\d+)%/g) ?? []).map((x) => Number(x.slice(0, -1)));
  console.log(`  ${fit}`);
  check(fitProp > fitNow, `the proposal fits the audio better than the chart's red lines (${fitNow}% → ${fitProp}%)`);
  check(rows.every((r) => r.length === 5), 'each row says what the audio suggests for the bars');
  // a tempo reading can be changed before applying (half / double); the proposal follows, the chart does not
  const pulse = await page.$('#tp-prop-rows select.pulse');
  if (pulse) {
    const opts = await pulse.$$eval('option', (os) => os.map((o) => o.value));
    const alt = opts.find((v) => v !== '1');
    await pulse.selectOption(alt);
    const changed = await page.$$eval('#tp-prop-rows tr', (trs) => trs.map((tr) => tr.children[3]?.textContent ?? ''));
    console.log(`  reading ${alt}x: ${changed.filter(Boolean).join(' | ')}`);
    check(changed.some((c) => /\b(70|280) BPM/.test(c)), `choosing the ${alt}x reading changes the proposed BPM`);
    await page.selectOption('#tp-prop-rows select.pulse >> nth=0', '1');
    check(JSON.stringify(await chart()) === JSON.stringify(original), 'changing the reading does not touch the chart');
  } else console.log('  (no half/double reading offered for this audio)');
  let now = await chart();
  check(JSON.stringify(now) === JSON.stringify(original), 'the chart is unchanged while the proposal is shown');
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'timing-proposal.png') });
  await page.click('#tp-prop-cancel');
  check(await page.isHidden('#tp-proposal'), 'Cancel closes the proposal');
  now = await chart();
  check(JSON.stringify(now) === JSON.stringify(original), 'Cancel leaves the chart as it was');
  await undo();
  now = await chart();
  check(JSON.stringify(now) === JSON.stringify(original), 'Cancel added no undo step (Undo changes nothing: the chart was just opened)');

  // the grid check on the imported chart (its second red line is wrong) finds the part after the change
  await page.click('#check-timing');
  await page.waitForSelector('#tp-check:not([hidden])', { timeout: 120000 });
  const flagged = await page.$$eval('#tp-check-list .item', (els) => els.map((e) => e.textContent));
  console.log(`  grid check (imported): ${await page.textContent('#tp-check-summary')} ${flagged.join(' | ')}`);
  check(flagged.length > 0 && flagged.some((f) => { const m = f.match(/^(\d+):(\d+)/); return m && Number(m[1]) * 60 + Number(m[2]) >= 36; }), 'the grid check flags the wrong section after the tempo change');
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'the grid check changes nothing');
  // a flagged part after the change: Propose a fix shows the local tempo for review; Cancel keeps the chart
  const lateIdx = flagged.findIndex((f) => { const m = f.match(/^(\d+):(\d+)/); return m && Number(m[1]) * 60 + Number(m[2]) >= 36; });
  await page.click(`#tp-check-list .item >> nth=${lateIdx} >> button`);
  await page.waitForSelector('#tp-proposal:not([hidden])', { timeout: 60000 });
  const fixRows = await page.$$eval('#tp-prop-rows tr', (trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent)));
  console.log(`  local fix: ${await statusText()}`);
  check(fixRows.some((r) => r[0] !== 'same' && /17[45]\.\d* BPM|175 BPM/.test(r[3])), 'Propose a fix suggests the 175 BPM part for review');
  await page.click('#tp-prop-cancel');
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'cancelling the fix leaves the chart as it was');

  // 3. a proposal for an older version of the chart cannot be applied
  await page.click('#detect-timing');
  await page.waitForSelector('#tp-proposal:not([hidden])', { timeout: 120000 });
  await page.click('#tp-list .item.red >> nth=0 >> button >> nth=1'); // +1 ms on the first red line
  check(await page.isDisabled('#tp-prop-apply') && await page.isVisible('#tp-prop-stale'), 'after a red line moves, the old proposal cannot be applied');
  await undo();
  await page.click('#tp-prop-cancel');
  now = await chart();
  check(JSON.stringify(now) === JSON.stringify(original), 'back to the opened chart');

  // 4. detect again and apply: one undoable step; SV, meter and notes unchanged
  await page.click('#detect-timing');
  await page.waitForSelector('#tp-proposal:not([hidden])', { timeout: 120000 });
  await page.click('#tp-prop-apply');
  const applied = await chart();
  console.log(`  applied red lines: ${applied.reds.map((r) => `${r.time}ms ${(60000 / r.beatLength).toFixed(2)} BPM ${r.meter}/4`).join(', ')}`);
  check(applied.reds.length >= 2, 'two or more red lines after applying');
  const second = applied.reds.find((r) => Math.abs(r.time - boundaryMs) < 3000);
  check(!!second && Math.abs(60000 / second.beatLength - BPM_B) < 1, `a ${BPM_B} BPM red line near the change (${second?.time} ms)`);
  check(Math.abs(60000 / applied.reds[0].beatLength - BPM_A) < 1, `the first red line is ${BPM_A} BPM`);
  check(JSON.stringify(applied.greens) === JSON.stringify(original.greens), 'the SV point is unchanged');
  check(applied.reds.every((r) => r.meter === 3), 'the imported 3/4 meter is kept');
  check(JSON.stringify(applied.notes) === JSON.stringify(original.notes), 'no note moved');
  await page.click('#check-timing');
  await page.waitForFunction(() => /Grid check/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
  const after = await page.$$eval('#tp-check-list .item', (els) => els.map((e) => e.textContent));
  console.log(`  grid check (applied): ${await page.textContent('#tp-check-summary')} ${after.join(' | ')}`);
  check(after.length < flagged.length, `after applying, fewer parts to look at (${flagged.length} → ${after.length})`);
  await undo();
  check(JSON.stringify(await chart()) === JSON.stringify(original), 'Undo restores the original timing');
  await redo();
  check(JSON.stringify(await chart()) === JSON.stringify(applied), 'Redo applies it again');

  // 5. a range across the tempo change, Quick rules
  const B = second ?? applied.reds[1];
  const A = redAt(applied.reds, B.time - 1);
  await tab('timing');
  const seekRed = async (i) => { await page.click(`#tp-list .item.red >> nth=${i} >> .grow`); await blur(); };
  const redIdx = applied.tps.findIndex((t) => t === B);
  const redNth = applied.tps.slice(0, redIdx).filter((t) => t.uninherited).length;
  await seekRed(redNth);
  for (let i = 0; i < 2; i++) await page.keyboard.press('PageDown'); // 2 measures (8 beats) earlier
  await tab('auto');
  await page.click('#range-a');
  await tab('timing');
  await seekRed(redNth);
  for (let i = 0; i < 2; i++) await page.keyboard.press('PageUp');
  await tab('auto');
  await page.click('#range-b');
  const rangeText = await page.textContent('#range-out');
  // the range the Editor set (the playhead lands on the rounded grid tick)
  const ms = (txt) => { const [m, sec] = txt.trim().split(':'); return Math.round((Number(m) * 60 + Number(sec)) * 1000); };
  const [lo, hi] = rangeText.split('→').map(ms);
  check(Math.abs(lo - (B.time - 8 * A.beatLength)) <= A.beatLength / 4 && Math.abs(hi - (B.time + 8 * B.beatLength)) <= B.beatLength / 4, 'the range is two measures either side of the change');
  console.log(`  range ${rangeText} = ${lo}–${hi} ms`);
  await page.click('[data-engine="builtin"]').catch(() => {});

  const runQuick = async (stars, timingOn = true) => {
    await page.fill('#am-stars', stars ? String(stars) : '');
    await page.dispatchEvent('#am-stars', 'input');
    await page.setChecked('#am-timing', timingOn);
    await page.fill('#am-keys', String(keys));
    await page.click('#am-run');
    await page.waitForFunction(() => /Auto-mapped|failed|needs|no red line/.test(document.getElementById('status').textContent), null, { timeout: 180000 });
    return statusText();
  };
  const verifyRange = async (label, msg) => {
    console.log(`  ${label}: ${msg}`);
    const got = await chart();
    check(got.keys === keys, `${label}: still ${keys}K`);
    check(JSON.stringify(got.tps) === JSON.stringify(applied.tps), `${label}: timing (red lines and SV) unchanged`);
    const before = applied.notes.filter((n) => n.time < lo || n.time > hi);
    const after = got.notes.filter((n) => n.time < lo || n.time > hi);
    const same = JSON.stringify(after.map(key)) === JSON.stringify(before.map(key));
    check(same, `${label}: the ${before.length} notes outside the range are untouched (incl. the overlap and both edge holds)`);
    if (!same) console.log(`    before ${before.map(key).join(' ')}\n    after  ${after.map(key).join(' ')}`);
    const had = new Set(applied.notes.map(key));
    // the new notes (the chart's own notes inside the range, like a hold running past its end, stay as they were)
    const inside = got.notes.filter((n) => n.time >= lo && n.time <= hi && !had.has(key(n)));
    const bad = inside.filter((n) => !onGrid(n.time, n.time < B.time ? A : B) || (n.endTime !== undefined && (n.endTime > hi || !onGrid(n.endTime, redAt(applied.reds, n.endTime)))));
    if (bad.length) console.log(`    off grid / past the end: ${bad.map(key).join(' ')}`);
    const sideA = inside.filter((n) => n.time < B.time), sideB = inside.filter((n) => n.time >= B.time);
    check(sideA.length > 0 && sideB.length > 0, `${label}: notes on both sides of the change (${sideA.length} before, ${sideB.length} after${inside.some((n) => n.time === B.time) ? ', some exactly on it' : ''})`);
    check(sideA.every((n) => onGrid(n.time, A)) && sideB.every((n) => onGrid(n.time, B)), `${label}: every new note is on its own side's grid`);
    const offA = sideB.filter((n) => !onGrid(n.time, A)).length;
    check(offA > 0, `${label}: the grids differ (${offA} notes after the change are off the ${(60000 / A.beatLength).toFixed(0)} BPM grid)`);
    const holds = inside.filter((n) => n.endTime !== undefined);
    check(holds.every((n) => n.endTime <= hi && onGrid(n.endTime, redAt(applied.reds, n.endTime))), `${label}: ${holds.length} new holds end inside the range on the grid in force there`);
    const edgeIn = applied.notes.find((n) => n.time < lo && n.endTime > lo), edgeOut = applied.notes.find((n) => n.time <= hi && n.time >= lo && n.endTime > hi);
    for (const h of [edgeIn, edgeOut].filter(Boolean)) {
      check(!got.notes.some((n) => n.column === h.column && n !== h && n.time >= h.time && n.time <= h.endTime && key(n) !== key(h)), `${label}: nothing new under the edge hold ${h.time}–${h.endTime} (column ${h.column})`);
    }
    return got;
  };

  let msg = await runQuick(null);
  await verifyRange('preset', msg);
  if (shots && keys === 4) await page.screenshot({ path: join(shots, 'timing-range-preset.png') });
  await undo();
  check(JSON.stringify(await chart()) === JSON.stringify(applied), 'preset: Undo goes back to the chart before auto-map');

  msg = await runQuick(3);
  await verifyRange('target 3★', msg);
  await undo();
  check(JSON.stringify(await chart()) === JSON.stringify(applied), 'target 3★: Undo goes back to the chart before auto-map');

  msg = await runQuick(null, false);
  check(/always uses the chart's timing/.test(msg), 'timing option off: the range says it used the chart\'s timing');
  await verifyRange('timing option off', msg);
  await undo();
  await page.setChecked('#am-timing', true);

  // 6. export .osz and open it again
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-osz')]);
  const oszPath = join(dir, `export-${keys}k.osz`);
  await dl.saveAs(oszPath);
  await page.evaluate(() => localStorage.clear());
  await page.setInputFiles('#open-map', oszPath);
  await page.waitForFunction(() => /Opened/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const reopened = await chart();
  check(reopened.keys === keys, `re-imported: ${reopened.keys}K`);
  check(JSON.stringify(reopened.tps) === JSON.stringify(applied.tps), 're-imported: the accepted red lines and the SV point come back');
  check(JSON.stringify(reopened.notes.map(key)) === JSON.stringify(applied.notes.map(key)), 're-imported: the notes come back');
  check(readFileSync(oszPath).length > 1000, `the .osz has the chart and the audio (${readFileSync(oszPath).length} bytes)`);

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await ctx.close();
}
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
