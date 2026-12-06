/**
 * Browser test of Studio's AI Advanced Settings, without running the model: the AI status and job
 * endpoints are answered by the test (page.route), the rest of the app is the real server.
 *
 *   node dist/cli.mjs editor --port 4192 --no-open &
 *   node scripts/e2e/studio-ai-advanced.mjs [http://127.0.0.1:4192]
 *
 * Checks: the panel shows only for the AI engine and starts neutral (no `advanced` in the request);
 * set controls go to the server as normalized settings; forced patterns carry the style card;
 * a wanted style/dump is sent as asked even while overmapping is off (your settings win); Auto leaves the
 * reference mapper out when a style is asked for; the result card shows the advanced report.
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4192';

function wav(bpm = 150, seconds = 20, sr = 22050) {
  const n = Math.floor(seconds * sr), pcm = new Int16Array(n), beat = 60 / bpm;
  for (let b = 0; b * beat < seconds; b++) {
    const s0 = Math.floor(b * beat * sr);
    for (let i = 0; i < sr * 0.15 && s0 + i < n; i++) { const t = i / sr; pcm[s0 + i] = Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-t * 30)) * t) * Math.exp(-t * 20) * 18000; }
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  Buffer.from(pcm.buffer).copy(buf, 44);
  return buf;
}
const song = join(mkdtempSync(join(tmpdir(), 'maniamap-adv-')), 'adv test.wav');
writeFileSync(song, wav());

// a small 4K chart the fake AI "returns"
const osu = ['osu file format v14', '', '[General]', 'AudioFilename: adv test.wav', 'Mode: 3', '', '[Metadata]', 'Title:t', 'Artist:a', 'Creator:maniamap', 'Version:AI', '',
  '[Difficulty]', 'CircleSize:4', 'OverallDifficulty:8', 'HPDrainRate:8', '', '[TimingPoints]', '0,400,4,2,0,70,1,0', '', '[HitObjects]',
  ...Array.from({ length: 48 }, (_, i) => `${[64, 192, 320, 448][i % 4]},192,${i * 200},1,0,0:0:0:0:`)].join('\n');
const report = {
  settings: {}, model: ['top_p 0.8 (onset precision: more conservative sampling, fewer stray notes)'],
  cues: { count: 120, groups: { drums: 60, bass: 10, vocals: 0, melody: 50 }, stereo: false, breaks: [{ t0: 4000, t1: 5600 }] },
  candidates: [], before: { total: 70, parts: { sync: 60, timbre: 100, melody: 100, direction: 100, breaks: 50, keystroke: 100, expression: 50 }, weights: { sync: 1.5, timbre: 0, melody: 0, direction: 0, breaks: 1, keystroke: 0, expression: 0 } },
  after: { total: 85, parts: { sync: 70, timbre: 100, melody: 100, direction: 100, breaks: 100, keystroke: 100, expression: 50 }, weights: { sync: 1.5, timbre: 0, melody: 0, direction: 0, breaks: 1, keystroke: 0, expression: 0 } },
  refine: { snapped: 3, offSoundRemoved: 0, breakNotesRemoved: 5, quietNotesRemoved: 0, relaned: 0, accentsAdded: 0, chordNotesRemoved: 0, chordNotesAdded: 0, jacksMoved: 0, balanced: 0, rejected: [] },
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const bodies = [];
// the app follows AI jobs over SSE: answer with the final status event (the stream then closes)
const sseStatus = (status) => `event: status\ndata: ${JSON.stringify(status)}\n\n`;
await page.route('**/api/ai/status', (r) => r.fulfill({ json: { available: true, dir: '/fake', loras: [] } }));
await page.route('**/api/ai/jobs', (r) => { bodies.push(JSON.parse(r.request().postData())); r.fulfill({ json: { id: `j${bodies.length}` } }); });
await page.route(/\/api\/ai\/jobs\/j\d+\/events$/, (r) => r.fulfill({ contentType: 'text/event-stream', body: sseStatus({ state: 'done', seconds: 1, log: [], osu, stars: 2, styleCheck: [], advanced: bodies[bodies.length - 1].advanced ? report : undefined }) }));
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`ok  ${m}`); };

await page.goto(`${url}/#generate`);
await page.setInputFiles('#st-file', song);
await page.waitForFunction(() => !document.getElementById('st-generate').disabled, null, { timeout: 60000 });
await page.click('#st-engine button[data-engine="builtin"]');
ok(await page.locator('#st-ai-adv').isHidden(), 'the panel is hidden for Quick rules');
await page.click('#st-engine button[data-engine="ai"]');
ok(await page.locator('#st-ai-adv').isVisible(), 'the panel shows for the AI engine');
await page.click('#st-ai-adv > summary');
await page.click('#st-adv-reset');
ok((await page.textContent('#st-ai-adv-sum')).trim() === 'neutral', 'it starts neutral');
await page.click('#st-keys .keychip:text-is("4K")');
await page.click('.stylecard[data-style="auto"]');

const generate = async () => {
  const n = bodies.length;
  await page.click('#st-generate');
  await page.waitForFunction((k) => document.getElementById('st-busy').hidden && !document.getElementById('st-result').hidden, n, { timeout: 120000 });
  await page.waitForFunction((k) => k > 0, bodies.length - n);
  return bodies[bodies.length - 1];
};
let b = await generate();
ok(b.advanced === undefined, 'neutral settings send nothing extra');
ok(await page.locator('#r-adv').isHidden(), 'no advanced report without settings');

// set controls
const set = async (id, v) => { await page.fill(`#${id}`, String(v)); await page.dispatchEvent(`#${id}`, 'input'); };
await set('st-adv-breaks', 1); await set('st-adv-onset', 0.5); await set('st-adv-drums', 1.6); await set('st-adv-chord', -0.5);
await page.fill('#st-adv-temp', '0.7'); await page.dispatchEvent('#st-adv-temp', 'change');
await page.check('#st-adv-force');
ok(/changed/.test(await page.textContent('#st-ai-adv-sum')), `the summary counts changes (${(await page.textContent('#st-ai-adv-sum')).trim()})`);
await page.click('.stylecard[data-style="tech"]');
b = await generate();
ok(b.advanced && b.advanced.breakFollow === 1 && b.advanced.onsetPrecision === 0.5 && b.advanced.instruments.drums === 1.6 && b.advanced.keystroke.chordWeight === -0.5 && b.advanced.model.temperature === 0.7, 'the settings reach the server');
ok(b.advanced.patterns.force === true && b.advanced.patterns.style === 'tech' && b.advanced.patterns.tags.includes('skillset/tech'), 'forced patterns carry the style card and its tags');
ok(b.mapperId === undefined, 'Auto leaves the reference mapper out when a style is asked for');
ok(await page.locator('#r-adv').isVisible() && /score 70\.0 → 85\.0/.test(await page.textContent('#r-adv')) && /breakNotesRemoved 5/.test(await page.textContent('#r-adv')), 'the result card shows the advanced report');

// a wanted style/dump is sent as asked (your settings win) while overmapping is off
await page.click('#st-tags-wrap > summary');
await page.click('#st-tags button[title^="style/dump:"]');
b = await generate();
ok(b.tags.includes('style/dump') && !b.avoid.includes('style/dump'), 'style/dump is sent as asked while overmapping is off (your settings win)');
await page.click('#st-adv-reset');
ok((await page.textContent('#st-ai-adv-sum')).trim() === 'neutral', 'reset returns to neutral');
ok(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join('; ') : ''}`);
await browser.close();
console.log('studio AI advanced e2e: ok');
