/**
 * Compare native sound detection with a local audio-to-MIDI transcription on the same chart excerpts.
 *
 *   npx tsx scripts/bench/transcription-bench.ts MANIFEST.json [--output REPORT.json]
 *
 * Manifest example:
 *   {
 *     "transcriber": "MuScriptor",
 *     "tracks": [
 *       { "id": "clip-a", "audio": "clip-a.wav", "chart": "song-a.osu",
 *         "audioOffsetMs": 30000, "midi": "clip-a.mid" }
 *     ]
 *   }
 *
 * Paths are relative to the manifest. The MIDI uses the excerpt's clock, and audioOffsetMs is
 * the excerpt's start in the chart's clock (default 0). Omit midi to score just the native detector.
 * Export unquantized MIDI from the exact audio excerpt. Keep source audio, MIDI, and charts local.
 *
 * Rows match one to one within 25 ms. Chords and bar downbeats in the reference are accent
 * proxies. An extra row in a low-RMS interval is a quiet extra. Tail error uses the longest
 * sustained note at each matched head and reports coverage as well as error. Durations under
 * 100 ms are omitted from tail scoring. Paired tail error uses only reference rows both
 * methods matched with a sustain. The hybrid variant keeps native heads and borrows the MIDI
 * tail at a matching head. Human-authored
 * chart rows represent a mapper's choices, so unmatched onsets can still be musically valid.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isLN, parseOsu, getKeys } from '../../src/core/beatmap';
import { parseMidi } from '../../src/core/midi';
import { redLineAt } from '../../src/core/timing';
import { analyze } from '../../src/automap/analysis';
import { detectAttacks } from '../../src/automap/attacks';
import { SYNC_LEAD_MS } from '../../src/automap/sounddriven';

const SAMPLE_RATE = 22050;
const MATCH_MS = 25;
const REFERENCE_ROW_MS = 4;
const DETECTED_ROW_MS = 12;
const MIN_SUSTAIN_MS = 100;
const QUIET_RMS = 0.14;

interface Track {
  id: string;
  audio: string;
  chart: string;
  midi?: string;
  audioOffsetMs?: number;
}

interface Manifest {
  transcriber?: string;
  tracks: Track[];
}

interface Row {
  time: number;
  end?: number;
  count: number;
  accent: boolean;
}

interface Event {
  time: number;
  end?: number;
}

function groupRows(events: Event[], windowMs: number): Row[] {
  const rows: Row[] = [];
  for (const { time, end } of events.sort((a, b) => a.time - b.time)) {
    const tail = end !== undefined && end - time >= MIN_SUSTAIN_MS ? end : undefined;
    const row = rows.at(-1);
    if (row && time - row.time <= windowMs) {
      row.count++;
      if (tail !== undefined && (row.end === undefined || tail > row.end)) row.end = tail;
    } else {
      rows.push({ time, end: tail, count: 1, accent: false });
    }
  }
  return rows;
}

function decode(file: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0 || !r.stdout?.length) throw new Error(`Could not decode ${file}: ${r.error ?? r.stderr?.toString().trim()}`);
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
}

function matchRows(left: Row[], right: Row[]): [number, number][] {
  const pairs: [number, number][] = [];
  let i = 0, j = 0;
  while (i < left.length && j < right.length) {
    const offset = right[j].time - left[i].time;
    if (offset < -MATCH_MS) j++;
    else if (offset > MATCH_MS) i++;
    else pairs.push([i++, j++]);
  }
  return pairs;
}

function withTranscribedTails(native: Row[], transcribed: Row[]): Row[] {
  const hybrid = native.map((row) => ({ ...row }));
  for (const [i, j] of matchRows(native, transcribed)) {
    const tail = transcribed[j].end;
    if (tail !== undefined && tail - hybrid[i].time >= MIN_SUSTAIN_MS) hybrid[i].end = tail;
  }
  return hybrid;
}

function compare(reference: Row[], detected: Row[], isQuiet: (t: number) => boolean, quietSeconds: number) {
  const headErrors: number[] = [];
  const tailErrors: { row: number; errorMs: number }[] = [];
  const referenceAccents = reference.filter((row) => row.accent).length;
  const referenceTails = reference.filter((row) => row.end !== undefined).length;
  const matched = new Set<number>();
  let hitsOnAccents = 0;
  for (const [i, j] of matchRows(reference, detected)) {
    const wanted = reference[i], found = detected[j];
    matched.add(j);
    if (wanted.accent) hitsOnAccents++;
    headErrors.push(Math.abs(found.time - wanted.time));
    if (wanted.end !== undefined && found.end !== undefined) {
      tailErrors.push({ row: i, errorMs: Math.abs(found.end - wanted.end) });
    }
  }
  const quietExtras = detected.filter((row, j) => !matched.has(j) && isQuiet(row.time)).length;
  return {
    referenceRows: reference.length, detectedRows: detected.length, referenceAccents, referenceTails,
    missedAccents: referenceAccents - hitsOnAccents, quietExtras, quietSeconds, headErrors, tailErrors,
  };
}

function quantile(xs: number[], q: number) {
  if (!xs.length) return null;
  xs.sort((a, b) => a - b);
  const index = q * (xs.length - 1), lo = Math.floor(index), hi = Math.ceil(index);
  return xs[lo] + (index - lo) * (xs[hi] - xs[lo]);
}

function summarize(results: ReturnType<typeof compare>[]) {
  const sum = (field: 'referenceRows' | 'detectedRows' | 'referenceAccents' | 'referenceTails' | 'missedAccents' | 'quietExtras' | 'quietSeconds') =>
    results.reduce((total, r) => total + r[field], 0);
  const heads = results.flatMap((r) => r.headErrors);
  const tails = results.flatMap((r) => r.tailErrors.map((t) => t.errorMs));
  const referenceRows = sum('referenceRows'), detectedRows = sum('detectedRows');
  return {
    referenceRows, detectedRows, matchedRows: heads.length,
    precision: detectedRows ? heads.length / detectedRows : null,
    recall: referenceRows ? heads.length / referenceRows : null,
    referenceAccents: sum('referenceAccents'), missedAccents: sum('missedAccents'), quietExtras: sum('quietExtras'), quietSeconds: sum('quietSeconds'),
    referenceTails: sum('referenceTails'), measuredTails: tails.length,
    medianHeadErrorMs: quantile(heads, 0.5), medianTailErrorMs: quantile(tails, 0.5), p90TailErrorMs: quantile(tails, 0.9),
  };
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { output: { type: 'string' } } });
if (positionals.length !== 1) throw new Error('Usage: transcription-bench.ts MANIFEST.json [--output REPORT.json]');
const manifestPath = resolve(positionals[0]), base = dirname(manifestPath);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
if (!Array.isArray(manifest.tracks) || !manifest.tracks.length) throw new Error('The manifest must specify at least one track.');

const ids = new Set<string>();
const tracks = manifest.tracks.map((track) => {
  const { id, audio, chart, midi, audioOffsetMs = 0 } = track;
  if (!id || ids.has(id) || !audio || !chart || !Number.isFinite(audioOffsetMs) || audioOffsetMs < 0) {
    throw new Error(`Invalid or duplicate track: ${id ?? '(missing id)'}`);
  }
  ids.add(id);
  const map = parseOsu(readFileSync(resolve(base, chart), 'utf8'));
  if (Number(map.general.get('Mode')) !== 3) throw new Error(`${id}: expected an osu!mania chart.`);
  const pcm = decode(resolve(base, audio));
  const durationMs = pcm.length / SAMPLE_RATE * 1000;
  const audioEndMs = audioOffsetMs + durationMs;
  const refRows = groupRows(map.notes
    .filter((n) => n.time >= audioOffsetMs && n.time < audioEndMs)
    .map((n) => ({
      time: n.time - audioOffsetMs,
      end: isLN(n) && n.endTime! < audioEndMs ? n.endTime! - audioOffsetMs : undefined,
    })), REFERENCE_ROW_MS);
  if (!refRows.length) throw new Error(`${id}: no chart rows inside the audio excerpt.`);
  for (const row of refRows) {
    const at = row.time + audioOffsetMs;
    const red = redLineAt(map, at);
    row.accent = row.count > 1;
    if (red && red.beatLength > 0) {
      const bar = red.beatLength * Math.max(1, red.meter || 4);
      const phase = (at - red.time) / bar;
      row.accent ||= Math.abs(phase - Math.round(phase)) * bar <= 8;
    }
  }
  const analysis = analyze(pcm, SAMPLE_RATE);
  const frameMs = analysis.frameDur * 1000;
  const radius = Math.ceil(MATCH_MS / frameMs);
  const quietFrame = (center: number) => {
    const lo = Math.max(0, center - radius), hi = Math.min(analysis.rms.length - 1, center + radius);
    for (let frame = lo; frame <= hi; frame++) if (analysis.rms[frame] >= QUIET_RMS) return false;
    return lo <= hi;
  };
  // Check the detected sound's acoustic time, before applying the head lead.
  const isQuiet = (time: number) => quietFrame(Math.round((time - SYNC_LEAD_MS) / frameMs));
  const quietSeconds = analysis.rms.reduce((count, _, frame) => count + Number(quietFrame(frame)), 0) * analysis.frameDur;
  const shiftedRows = (events: Event[]) => groupRows(events.map(({ time, end }) => ({
    time: time + SYNC_LEAD_MS,
    end: end !== undefined && end < durationMs ? end + SYNC_LEAD_MS : undefined,
  })).filter(({ time }) => time >= 0 && time < durationMs), DETECTED_ROW_MS);
  const attacks = detectAttacks(pcm, SAMPLE_RATE, { timeFrom: 'band', timePoint: 'slope', detect: 'both' });
  const nativeRows = shiftedRows(attacks.map((attack) => ({
    time: attack.time, end: attack.flatness < 0.45 ? attack.time + attack.sustainMs : undefined,
  })));
  const transcribedRows = midi === undefined ? null : shiftedRows(
    parseMidi(readFileSync(resolve(base, midi))).parts.flatMap((part) =>
      part.notes.map((note) => ({ time: note.t0, end: part.channel === 9 ? undefined : note.t1 }))),
  );
  const scoreRows = (rows: Row[]) => compare(refRows, rows, isQuiet, quietSeconds);
  return {
    id, keys: getKeys(map), durationMs, native: scoreRows(nativeRows),
    paired: transcribedRows === null ? null : {
      transcribed: scoreRows(transcribedRows),
      hybrid: scoreRows(withTranscribedTails(nativeRows, transcribedRows)),
    },
  };
});

const paired = tracks.flatMap((t) => t.paired ? [{ native: t.native, ...t.paired }] : []);

function sharedTailErrors(variant: 'transcribed' | 'hybrid') {
  const common = paired.flatMap((track) => {
    const nativeByRow = new Map(track.native.tailErrors.map((tail) => [tail.row, tail.errorMs]));
    return track[variant].tailErrors.flatMap((tail) => {
      const nativeError = nativeByRow.get(tail.row);
      return nativeError === undefined ? [] : [{ nativeError, variantError: tail.errorMs }];
    });
  });
  return {
    rows: common.length,
    nativeMedianErrorMs: quantile(common.map((tail) => tail.nativeError), 0.5),
    variantMedianErrorMs: quantile(common.map((tail) => tail.variantError), 0.5),
  };
}

const report = JSON.stringify({
  transcriber: manifest.transcriber ?? null,
  settings: {
    matchMs: MATCH_MS, syncLeadMs: SYNC_LEAD_MS, quietRms: QUIET_RMS,
    referenceRowMs: REFERENCE_ROW_MS, detectedRowMs: DETECTED_ROW_MS, minimumSustainMs: MIN_SUSTAIN_MS,
  },
  native: summarize(tracks.map((t) => t.native)),
  paired: paired.length ? {
    tracks: paired.length,
    native: summarize(paired.map((t) => t.native)),
    transcribed: summarize(paired.map((t) => t.transcribed)),
    hybrid: summarize(paired.map((t) => t.hybrid)),
    sharedTails: { transcribed: sharedTailErrors('transcribed'), hybrid: sharedTailErrors('hybrid') },
  } : null,
  tracks: tracks.map((t) => ({
    id: t.id, keys: t.keys, durationMs: t.durationMs, native: summarize([t.native]),
    transcribed: t.paired ? summarize([t.paired.transcribed]) : null,
    hybrid: t.paired ? summarize([t.paired.hybrid]) : null,
  })),
}, null, 2) + '\n';

if (values.output) writeFileSync(values.output, report);
else process.stdout.write(report);
