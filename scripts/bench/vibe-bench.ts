/**
 * Vibe Mapping measurements.
 *
 *   npx tsx scripts/bench/vibe-bench.ts synthetic
 *     The test song with known sounds (vibe-song.ts). Two errors, kept apart:
 *     - detection: each true sound against the sound found for it (start, end, position), plus
 *       sounds missed and sounds found that are not there;
 *     - writing: each written note against the detected sound it came from (start and end after
 *       rounding to the millisecond, lane against the lane of the measured position).
 *   npx tsx scripts/bench/vibe-bench.ts overlap
 *     The overlap song (vibe-song.ts: a sound still ringing when another comes in, in the same
 *     band): each sound's start, end and position against the truth, with the band level alone
 *     and with sounds followed on their own frequencies.
 *   npx tsx scripts/bench/vibe-bench.ts FILE... [--keys 4,7] [--json OUT]
 *     Real songs (decoded with ffmpeg to 22.05 kHz stereo). There is no truth here, so it reports
 *     what was picked up and where to listen: sounds per second, holds and what ended them, how
 *     many are centred, stereo width, collisions per key count (the busiest places), and possible
 *     misses: onsets the beat tracker hears (46 ms spectral flux) with no sound within 30 ms.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { detectAttacks } from '../../src/automap/attacks';
import { analyze, detectOnsets } from '../../src/automap/analysis';
import { generateVibe, laneForPan, VIBE_ATTACKS, type VibeSource } from '../../src/automap/vibemapping';
import { vibeSounds } from '../../src/automap/vibemapping';
import { runVibe2 } from '../../src/vibe';
import { evaluateMatchedVibe2, synthExtendedAtRate, synthStandardAtRate } from './vibe-suite';
import { vibeTestSong, overlapTestSong, SR } from './vibe-song';
import { synthArtifactsAtRate } from './vibe-artifacts';
import { synthStemsAtRate } from './vibe-stems';
import { measureStemPlacement, stemInputs } from '../../src/vibe';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const keys = (opt('--keys') ?? '4,7').split(',').map(Number);
const jsonOut = opt('--json');
const q = (x: number[], p: number) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const ms = (t: number) => `${Math.floor(t / 60000)}:${((t % 60000) / 1000).toFixed(3).padStart(6, '0')}`;
const source = (name: string, L: Float32Array, R: Float32Array): VibeSource => {
  const mono = L.map((x, i) => (x + R[i]) / 2);
  return { name, attacks: detectAttacks(mono, SR, { left: L, right: R, ...VIBE_ATTACKS }), pcm: mono, rate: SR, left: L, right: R };
};

if (args[0] === 'v2-suite') {
  const reports = [];
  for (const rate of [22050, 44100, 48000]) {
    const std = synthStandardAtRate(rate);
    reports.push(evaluateMatchedVibe2(`standard-${rate}Hz`, std.L, std.R, rate, std.truth, 7, 100).eval);
  }
  const monoStd = synthStandardAtRate(22050);
  const monoMix = monoStd.L.map((x, i) => (x + monoStd.R[i]) / 2);
  reports.push(evaluateMatchedVibe2('mono-22050Hz', monoMix, null, 22050, monoStd.truth, 7, 100).eval);
  for (const rate of [22050, 44100, 48000]) {
    const ext = synthExtendedAtRate(rate);
    reports.push(evaluateMatchedVibe2(`extended-${rate}Hz`, ext.L, ext.R, rate, ext.truth, 7, 100).eval);
  }
  for (const r of reports) {
    console.log(
      `${r.regime.padEnd(18)} F1=${r.f1.toFixed(3)} (P=${r.precision.toFixed(3)} R=${r.recall.toFixed(3)}) ` +
      `onset|med=${r.onsetAbsMs.median.toFixed(2)} p90=${r.onsetAbsMs.p90.toFixed(2)} max=${r.onsetAbsMs.max.toFixed(2)}ms ` +
      `end|med=${r.endSignedMs.median.toFixed(1)} max=${r.endSignedMs.maxAbs.toFixed(1)}ms(cut=${r.endSignedMs.earlyCut},ext=${r.endSignedMs.overExtend}) ` +
      `panMax=${r.panAbsErr.max.toFixed(3)} laneErr=${r.laneMismatchCount} coll=${r.collisionCount} rtOk=${r.exportError.ok}`,
    );
    if (r.failures.length) console.log(`  failures (${r.failures.length}): ${r.failures.slice(0, 5).join(' | ')}`);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(reports, null, 2));
} else if (args[0] === 'stems') {
  // Four mono stems placed in a stereo mix: placement measured from the mix (no position chosen),
  // then every stem analysed on its own. Compared with the same stems given without the mix.
  const reports = [];
  for (const rate of [22050, 44100, 48000]) {
    const s = synthStemsAtRate(rate);
    const stems = s.stems.map((x) => ({ name: x.name, samples: x.samples }));
    const placed = measureStemPlacement(stems, s.mixL, s.mixR);
    console.log(`stems-${rate}Hz placement: ${placed.map((p, i) => `${p.name} ${p.pan.toFixed(3)} (true ${s.stems[i].pan})`).join(', ')}, fit ${placed[0].confidence}`);
    for (const withMix of [true, false]) {
      const inputs = stemInputs(stems, rate, withMix ? { placements: placed } : {});
      const { eval: r } = evaluateMatchedVibe2(`stems-${rate}Hz${withMix ? '' : '-nomix'}`, s.mixL, s.mixR, rate, s.truth, 7, 100, { inputs });
      console.log(
        `  ${withMix ? 'measured in mix' : 'no mix (mono)  '} F1=${r.f1.toFixed(3)} truth=${r.truthCount} detected=${r.detectedCount} extra=${r.extraCount} missed=${r.missedCount} ` +
        `onset|max=${r.onsetAbsMs.max.toFixed(2)}ms panMax=${r.panAbsErr.max.toFixed(3)} laneErr=${r.laneMismatchCount} coll=${r.collisionCount} rtOk=${r.exportError.ok}`,
      );
      if (withMix && r.failures.length) console.log(`  failures (${r.failures.length}): ${r.failures.slice(0, 5).join(' | ')}`);
      reports.push({ ...r, placement: placed });
    }
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(reports, null, 2));
} else if (args[0] === 'artifacts') {
  // Acoustic-artifact regimes (beating sub-bass, detuned unison, modal tails, inharmonic attacks)
  // next to true re-articulations: per-regime extra/missed events and restruck counts.
  const reports = [];
  for (const rate of [22050, 44100, 48000]) {
    const s = synthArtifactsAtRate(rate);
    const { eval: r, trace } = evaluateMatchedVibe2(`artifacts-${rate}Hz`, s.L, s.R, rate, s.truth, 7, 100);
    const byRegime: Record<string, { truth: number; events: number; restruck: number }> = {};
    for (const t of s.truth) (byRegime[t.regime] ??= { truth: 0, events: 0, restruck: 0 }).truth++;
    for (const ev of trace.events) {
      const t = [...s.truth].reverse().find((x) => ev.startMs >= x.t - 20);
      if (!t) continue;
      const b = byRegime[t.regime];
      b.events++;
      if (ev.endReason === 'restruck') b.restruck++;
    }
    console.log(
      `${r.regime.padEnd(18)} F1=${r.f1.toFixed(3)} truth=${r.truthCount} detected=${r.detectedCount} extra=${r.extraCount} missed=${r.missedCount} ` +
      `cut=${r.endSignedMs.earlyCut} ext=${r.endSignedMs.overExtend} panMax=${r.panAbsErr.max.toFixed(3)} laneErr=${r.laneMismatchCount} coll=${r.collisionCount} rtOk=${r.exportError.ok}`,
    );
    for (const [k, v] of Object.entries(byRegime)) console.log(`  ${k.padEnd(18)} truth=${v.truth} events=${v.events} restruck=${v.restruck}`);
    if (r.failures.length) console.log(`  failures (${r.failures.length}): ${r.failures.slice(0, 6).join(' | ')}`);
    reports.push({ ...r, byRegime });
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(reports, null, 2));
} else if (args[0] === 'overlap') {
  const { L, R, cases } = overlapTestSong(), src = source('overlap', L, R);
  for (const followEnds of [false, true]) {
    const s = vibeSounds([src], { keys: 7, followEnds });
    console.log(followEnds ? 'followed on its own frequencies' : 'band level alone');
    for (const c of cases) {
      const cell = (t: typeof c.a, end: number) => {
        const m = s.filter((x) => Math.abs(x.detected - t.t) <= 8).sort((p, q) => Math.abs(p.pan - t.pan) - Math.abs(q.pan - t.pan))[0];
        return m ? `start ${(m.detected - t.t).toFixed(1)} end ${(m.detected + m.sustainMs - end).toFixed(0)} pos ${(m.pan - t.pan).toFixed(2)} ${m.endBy}` : 'missed';
      };
      console.log(`  ${c.what.padEnd(26)} first: ${cell(c.a, c.maskedA ? c.b.t : c.a.t + c.a.len).padEnd(44)} second: ${cell(c.b, c.b.t + c.b.len)}`);
    }
  }
} else if (args[0] === 'synthetic') {
  const song = vibeTestSong(), src = source('test', song.L, song.R);
  const r = generateVibe([src], { keys: 7, holdFromMs: 100 });
  const det = { start: [] as number[], end: [] as number[], pan: [] as number[] };
  let missed = 0;
  for (const t of song.truth) {
    const s = r.sounds.filter((x) => Math.abs(x.detected - t.t) <= 8).sort((a, b) => Math.abs(a.pan - t.pan) - Math.abs(b.pan - t.pan))[0];
    if (!s) { missed++; continue; }
    det.start.push(s.detected - t.t);
    det.pan.push(Math.abs(s.pan - t.pan));
    if (t.len >= 100 && !t.overlapped) det.end.push(s.detected + s.sustainMs - (t.t + t.len));
  }
  const extra = r.sounds.filter((s) => !song.truth.some((t) => Math.abs(s.detected - t.t) <= 8 && Math.abs(s.pan - t.pan) < 0.2)).length;
  const abs = (x: number[]) => x.map(Math.abs);
  console.log(`detection: ${song.truth.length} true sounds, ${missed} missed, ${extra} extra`);
  console.log(`  start (found - true): median ${q(det.start, 0.5).toFixed(2)} ms, |error| median ${q(abs(det.start), 0.5).toFixed(2)}, 90% ${q(abs(det.start), 0.9).toFixed(2)}, max ${Math.max(...abs(det.start)).toFixed(2)} ms`);
  console.log(`  end of ${det.end.length} holds (found - true): median ${q(det.end, 0.5).toFixed(1)} ms, |error| max ${Math.max(...abs(det.end)).toFixed(1)} ms`);
  console.log(`  position |error|: median ${q(det.pan, 0.5).toFixed(3)}, max ${Math.max(...det.pan).toFixed(3)} (−1 left … 1 right)`);
  for (let K = 1; K <= 18; K++) {
    const g = generateVibe([src], { keys: K, holdFromMs: 100 });
    let start = 0, end = 0, lane = 0;
    for (const s of g.sounds.filter((x) => !x.blockedBy)) {
      const n = g.map.notes.find((x) => x.time === s.time && x.column === s.lane)!;
      start = Math.max(start, Math.abs(n.time - s.detected));
      if (n.endTime !== undefined) end = Math.max(end, Math.abs(n.endTime - (s.detected + s.sustainMs)));
      if (n.column !== laneForPan(s.pan, K)) lane++;
    }
    if (K === 1 || K === 4 || K === 7 || K === 18) console.log(`writing ${K}K: ${g.map.notes.length} notes, ${g.report.collisions} collisions listed; start error max ${start.toFixed(2)} ms, end error max ${end.toFixed(2)} ms, lanes off their position ${lane}`);
  }
} else {
  const rows: unknown[] = [];
  for (const file of args) {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '2', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
    const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const L = new Float32Array(all.length / 2), R = new Float32Array(all.length / 2);
    for (let i = 0; i < L.length; i++) { L[i] = all[2 * i]; R[i] = all[2 * i + 1]; }
    const t0 = Date.now(), src = source(basename(file), L, R), secs = L.length / SR;
    let side = 0, mid = 0;
    for (let i = 0; i < L.length; i += 3) { side += (L[i] - R[i]) ** 2; mid += (L[i] + R[i]) ** 2; }
    const onsets = detectOnsets(analyze(src.pcm, SR), 0.5).map((o) => o.time);
    const res = keys.map((K) => ({ K, r: generateVibe([src], { keys: K, holdFromMs: 100 }) }));
    const { r } = res[0];
    const times = r.sounds.map((s) => s.detected).sort((a, b) => a - b);
    const near = (t: number) => { let lo = 0, hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; } return Math.min(Math.abs((times[lo] ?? 1e9) - t), Math.abs((times[lo - 1] ?? -1e9) - t)); };
    const misses = onsets.filter((t) => near(t) > 30);
    const busiest = (list: number[]) => { const bins = new Map<number, number>(); for (const t of list) bins.set(Math.floor(t / 5000), (bins.get(Math.floor(t / 5000)) ?? 0) + 1); return [...bins].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([b, n]) => `${ms(b * 5000)} (${n})`); };
    const endBy: Record<string, number> = {};
    for (const s of r.sounds) if (s.end !== undefined) endBy[s.endBy] = (endBy[s.endBy] ?? 0) + 1;
    const row = {
      song: basename(file), seconds: +secs.toFixed(1), analysisSeconds: +((Date.now() - t0) / 1000).toFixed(1),
      stereoWidth: +(side / Math.max(1e-12, mid)).toFixed(3), mono: r.report.mono,
      sounds: r.sounds.length, perSecond: +(r.sounds.length / secs).toFixed(2),
      simultaneous: r.sounds.filter((s, i) => r.sounds.some((o, j) => j !== i && Math.abs(o.detected - s.detected) <= 12)).length,
      holds: r.sounds.filter((s) => s.end !== undefined).length, endBy, centred: +(r.report.centred / Math.max(1, r.sounds.length)).toFixed(2),
      collisions: Object.fromEntries(res.map(({ K, r: x }) => [`${K}K`, x.report.collisions])),
      collisionPlaces: Object.fromEntries(res.map(({ K, r: x }) => [`${K}K`, busiest(x.sounds.filter((s) => s.blockedBy).map((s) => s.time))])),
      trackerOnsets: onsets.length, possibleMisses: misses.length, missPlaces: busiest(misses), firstMisses: misses.slice(0, 5).map(ms),
      lanes: Object.fromEntries(res.map(({ K, r: x }) => [`${K}K`, x.report.perLane])),
    };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
}
