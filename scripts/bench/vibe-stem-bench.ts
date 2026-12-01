/**
 * Vibe Mapping on real songs with isolated stems (MUSDB18-HQ excerpts: 22.05 kHz stereo float32).
 *
 *   npx tsx scripts/bench/vibe-stem-bench.ts DIR [--json OUT] [--no-follow]
 *     DIR holds one folder per song with a `done` file: mixture, drums, bass, other and vocals
 *     (.f32) and excerpt.json. The reference is the union of the sounds found on each stem alone
 *     (clean, no overlap from other instruments; ends by the band level alone, fixed whatever the
 *     mix side uses), minus stem sounds under 10% of the mixture's energy
 *     over the 50 ms after their start (inaudible in the mix). The mixture's own sounds are matched
 *     to the reference greedily in time order, within 25 ms. Reports misses, false detections, onset
 *     and position error, hold ends (early and late cuts) and the places the mix could not separate
 *     ('masked'). --no-follow turns off end following (vibeSounds followEnds: false).
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { detectAttacks } from '../../src/automap/attacks';
import { VIBE_ATTACKS, vibeSounds, type VibeSound, type VibeSource } from '../../src/automap/vibemapping';

const SR = 22050, KEYS = 7, STEMS = ['drums', 'bass', 'other', 'vocals'];
const WIN = Math.round(0.05 * SR), MATCH_MS = 25, EX = 10, QUIET = 0.1;

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const jsonOut = opt('--json');
/** detection options for the mix only (JSON), to compare against the fixed stem reference */
const mixAttacks = JSON.parse(opt('--mix-attacks') ?? '{}');
const noFollow = args.includes('--no-follow');
const dir = args.find((a) => a !== '--no-follow');
if (!dir) throw new Error('usage: vibe-stem-bench.ts DIR [--json OUT] [--no-follow]');
const opts = { keys: KEYS, followEnds: !noFollow };

const ms = (t: number) => `${Math.floor(t / 60000)}:${((t % 60000) / 1000).toFixed(3).padStart(6, '0')}`;
const q = (x: number[], p: number) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : 'n/a');
const endOf = (s: VibeSound) => s.detected + s.sustainMs;

interface Audio { L: Float32Array; R: Float32Array; mono: Float32Array }
function load(path: string): Audio {
  const b = readFileSync(path), a = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const n = a.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = a[2 * i]; R[i] = a[2 * i + 1]; }
  return { L, R, mono: L.map((x, i) => (x + R[i]) / 2) };
}
const source = (name: string, a: Audio, extra = {}): VibeSource => ({
  name, attacks: detectAttacks(a.mono, SR, { left: a.L, right: a.R, ...VIBE_ATTACKS, ...extra }), pcm: a.mono, rate: SR, left: a.L, right: a.R,
});
/** energy of the 50 ms after t (ms) */
const energy = (x: Float32Array, t: number) => {
  let e = 0;
  for (let i = Math.max(0, Math.round((t * SR) / 1000)), end = Math.min(x.length, Math.round((t * SR) / 1000) + WIN); i < end; i++) e += x[i] * x[i];
  return e;
};
const lowerBound = (xs: VibeSound[], t: number) => { let lo = 0, hi = xs.length; while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m].detected < t) lo = m + 1; else hi = m; } return lo; };
const countBy = (xs: VibeSound[]) => Object.fromEntries(STEMS.map((s) => [s, xs.filter((x) => x.source === s).length]));

/** one song's raw numbers (pooled across songs by summarize) */
interface Raw {
  song: string; minutes: number; refs: number; dropped: number; refStem: Record<string, number>;
  mixes: number; mixHolds: number; matched: number; falses: number; missStem: Record<string, number>;
  missEx: string[]; falseEx: string[]; onset: number[]; pan: number[]; laneDiff: number;
  holds: number; endErr: number[]; late: number; early: number; earlyEx: string[]; tapsHeld: number; taps: number;
  mixEndBy: Record<string, number>; masked: number; maskedEx: string[];
}

function songRaw(songDir: string): Raw {
  const info = JSON.parse(readFileSync(join(songDir, 'excerpt.json'), 'utf8')) as { song?: string; start_s?: number };
  const offset = (info.start_s ?? 0) * 1000;
  const at = (t: number) => `${ms(t)} (song ${ms(t + offset)})`;
  const mix = load(join(songDir, 'mixture.f32'));
  const stems = Object.fromEntries(STEMS.map((s) => [s, load(join(songDir, `${s}.f32`))])) as Record<string, Audio>;

  // the reference is fixed: band level alone on each isolated stem (no other instrument over it)
  const refAll = STEMS.flatMap((s) => vibeSounds([source(s, stems[s])], { keys: KEYS, followEnds: false }));
  const refs = refAll.filter((r) => energy(stems[r.source].mono, r.detected) >= QUIET * energy(mix.mono, r.detected));
  const mixes = vibeSounds([source('mixture', mix, mixAttacks)], opts);

  // greedy, in time order: each reference takes the nearest unmatched mix sound within MATCH_MS
  const byTime = [...mixes].sort((a, b) => a.detected - b.detected);
  const used = new Uint8Array(byTime.length);
  const pairs: [VibeSound, VibeSound][] = [], misses: VibeSound[] = [];
  for (const r of [...refs].sort((a, b) => a.detected - b.detected)) {
    let best = -1;
    for (let j = lowerBound(byTime, r.detected - MATCH_MS); j < byTime.length && byTime[j].detected <= r.detected + MATCH_MS; j++) {
      if (!used[j] && (best < 0 || Math.abs(byTime[j].detected - r.detected) < Math.abs(byTime[best].detected - r.detected))) best = j;
    }
    if (best < 0) misses.push(r);
    else { used[best] = 1; pairs.push([r, byTime[best]]); }
  }
  const falses = byTime.filter((_, j) => !used[j]);
  const holds = pairs.filter(([r]) => r.sustainMs >= 100);
  const endErr = holds.map(([r, m]) => endOf(m) - endOf(r));
  const earlyPairs = holds.filter(([r, m]) => endOf(m) < endOf(r) - 50);
  const masked = mixes.filter((s) => s.endBy === 'masked');
  const mixEndBy: Record<string, number> = {};
  for (const s of mixes) if (s.end !== undefined) mixEndBy[s.endBy] = (mixEndBy[s.endBy] ?? 0) + 1;

  return {
    song: info.song ?? basename(songDir), minutes: mix.mono.length / SR / 60,
    refs: refs.length, dropped: refAll.length - refs.length, refStem: countBy(refs),
    mixes: mixes.length, mixHolds: mixes.filter((s) => s.end !== undefined).length,
    matched: pairs.length, falses: falses.length, missStem: countBy(misses),
    missEx: misses.slice(0, EX).map((r) => `${r.source} ${at(r.detected)}`),
    falseEx: falses.slice(0, EX).map((s) => at(s.detected)),
    onset: pairs.map(([r, m]) => Math.abs(m.detected - r.detected)),
    pan: pairs.map(([r, m]) => Math.abs(m.pan - r.pan)),
    laneDiff: pairs.filter(([r, m]) => m.lane !== r.lane).length,
    taps: pairs.filter(([r]) => r.sustainMs < 100).length, tapsHeld: pairs.filter(([r, m]) => r.sustainMs < 100 && m.sustainMs >= 100 && m.sustainMs - r.sustainMs > 100).length,
    holds: holds.length, endErr, late: endErr.filter((e) => e > 50).length, early: earlyPairs.length,
    earlyEx: earlyPairs.slice(0, EX).map(([r, m]) => `${r.source} ${at(r.detected)}: ref end ${ms(endOf(r))}, mix end ${ms(endOf(m))}, endBy ${m.endBy}`),
    mixEndBy, masked: masked.length, maskedEx: masked.slice(0, EX).map((s) => at(s.detected)),
  };
}

const sumOf = (rs: Raw[], g: (r: Raw) => number) => rs.reduce((s, r) => s + g(r), 0);
const mergeKeys = (rs: Raw[], g: (r: Raw) => Record<string, number>) => {
  const o: Record<string, number> = {};
  for (const r of rs) for (const [k, v] of Object.entries(g(r))) o[k] = (o[k] ?? 0) + v;
  return o;
};
const list = (rec: Record<string, number>) => Object.entries(rec).map(([k, v]) => `${k} ${v}`).join(', ');

function summarize(rs: Raw[]) {
  const S = (g: (r: Raw) => number) => sumOf(rs, g);
  const minutes = S((r) => r.minutes), refs = S((r) => r.refs), matched = S((r) => r.matched);
  const misses = S((r) => Object.values(r.missStem).reduce((a, b) => a + b, 0));
  const falses = S((r) => r.falses), taps = S((r) => r.taps), tapsHeld = S((r) => r.tapsHeld), holds = S((r) => r.holds), early = S((r) => r.early), late = S((r) => r.late);
  const onset = rs.flatMap((r) => r.onset), pan = rs.flatMap((r) => r.pan), endErr = rs.flatMap((r) => r.endErr);
  return {
    songs: rs.length, minutes: +minutes.toFixed(2),
    reference: { sounds: refs, dropped: S((r) => r.dropped), perStem: mergeKeys(rs, (r) => r.refStem) },
    mix: { sounds: S((r) => r.mixes), holds: S((r) => r.mixHolds) },
    matched,
    misses: { count: misses, perMin: +(misses / minutes).toFixed(2), perStem: mergeKeys(rs, (r) => r.missStem), examples: rs.flatMap((r) => r.missEx).slice(0, EX) },
    falseDetections: { count: falses, perMin: +(falses / minutes).toFixed(2), examples: rs.flatMap((r) => r.falseEx).slice(0, EX) },
    onsetErrorMs: { median: q(onset, 0.5), p90: q(onset, 0.9) },
    positionError: { median: q(pan, 0.5), p90: q(pan, 0.9), laneDiffers: S((r) => r.laneDiff) / matched },
    holds: { matched: holds, early, late, taps, tapsHeld, medianEndErrorMs: q(endErr, 0.5), earlyExamples: rs.flatMap((r) => r.earlyEx).slice(0, EX) },
    mixHoldEndBy: mergeKeys(rs, (r) => r.mixEndBy),
    masked: { count: S((r) => r.masked), perMin: +(S((r) => r.masked) / minutes).toFixed(2), examples: rs.flatMap((r) => r.maskedEx).slice(0, EX) },
  };
}
type Summary = ReturnType<typeof summarize>;

function text(o: Summary): string[] {
  return [
    `reference ${o.reference.sounds} sounds (${list(o.reference.perStem)}); ${o.reference.dropped} dropped as quiet (<10% of mix energy)`,
    `mix ${o.mix.sounds} sounds, ${o.mix.holds} holds; matched ${o.matched}`,
    `misses ${o.misses.count} (${o.misses.perMin}/min: ${list(o.misses.perStem)}); false ${o.falseDetections.count} (${o.falseDetections.perMin}/min)`,
    `onset error: median ${f(o.onsetErrorMs.median, 2)} ms, p90 ${f(o.onsetErrorMs.p90, 2)} ms`,
    `position |error|: median ${f(o.positionError.median, 3)}, p90 ${f(o.positionError.p90, 3)}; lane differs ${pct(o.positionError.laneDiffers)}`,
    `holds (ref >= 100 ms): ${o.holds.matched} matched; early cuts ${o.holds.early} (${pct(o.holds.early / o.holds.matched)}), late ${o.holds.late}; median end error ${f(o.holds.medianEndErrorMs)} ms (mix - ref); taps (ref < 100 ms) made holds over 100 ms too long: ${o.holds.tapsHeld} of ${o.holds.taps}`,
    `mix hold endBy: ${list(o.mixHoldEndBy) || 'none'}; masked (not separable) ${o.masked.count} (${o.masked.perMin}/min)`,
    `  miss e.g.: ${o.misses.examples.join('; ')}`,
    `  false e.g.: ${o.falseDetections.examples.join('; ')}`,
    `  early cut e.g.: ${o.holds.earlyExamples.join('; ')}`,
    `  masked e.g.: ${o.masked.examples.join('; ')}`,
  ];
}

const songs = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'done')))
  .map((d) => d.name).sort();
if (!songs.length) throw new Error(`no song folder with a done file in ${dir}`);

const raws: Raw[] = [];
const perSong: unknown[] = [];
for (const name of songs) {
  const raw = songRaw(join(dir, name));
  const o = summarize([raw]);
  raws.push(raw);
  perSong.push({ song: raw.song, ...o });
  console.log(`== ${raw.song} (${(raw.minutes * 60).toFixed(0)} s, ${KEYS}K${noFollow ? ', no follow' : ''}) ==`);
  for (const line of text(o)) console.log(line);
}
const total = summarize(raws);
console.log(`== TOTAL (${total.songs} songs, ${total.minutes} min) ==`);
for (const line of text(total)) console.log(line);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ songs: perSong, total }, null, 1));
