/** Cache one set of raw V32 candidates, then compare five delivery methods on that cache. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getKeys, createBeatmap, isLN, parseOsu, writeOsu, type Beatmap } from '../../src/core/beatmap';
import { redLines } from '../../src/core/timing';
import { starRating } from '../../src/analysis/difficulty';
import { classifyPatterns, type SkillGroup } from '../../src/analysis/patterns';
import { analyze } from '../../src/automap/analysis';
import { analyzeAudioProfile } from '../../src/automap/audiofeatures';
import { dirt } from '../../src/tools/cleanliness';
import { rebirthToOfficial } from '../../src/tools/difficultyfit';
import { modelStars } from '../../src/ai/defaults';
import { sectionInferenceWindow, keepRange } from '../../src/ai/resolve';
import { aiBestOf, MAX_AI_CANDIDATES, SEED_STEP } from '../../src/ai/bestof';
import { findAiInstall, runMapperatorinator, type AiInstall, type AiOptions } from '../../src/ai/mapperatorinator';
import { postprocessAiMap } from '../../src/ai/postprocess';
import { scoreV32Candidates } from '../../src/ai/v32critic';

const HELP = `Usage:
  npx tsx scripts/bench/select-vs-rewrite.ts generate DATA --out NEW_CACHE
    [--candidates 4] [--songs-per-key 20] [--seed 1] [--seconds 30]
    [--candidate-timeout-seconds 900] [--device cuda] [--ai-dir DIR] [--dummy]
  npx tsx scripts/bench/select-vs-rewrite.ts score CACHE --out NEW_RESULTS
    [--device cuda] [--ai-dir DIR]`;
const KEY_COUNTS = [4, 7] as const;
type KeyCount = typeof KEY_COUNTS[number];
const DEVICES = ['cpu', 'cuda', 'mps', 'auto'];
const ARMS = ['R', 'A', 'B', 'C', 'D'] as const;
type Arm = typeof ARMS[number];
const SKILLS: SkillGroup[] = ['Stream', 'Jumpstream', 'Handstream', 'Chordstream', 'Jackspeed', 'Chordjack', 'Technical', 'LN', 'Slow'];
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.flac', '.ogg', '.opus', '.m4a']);
const SR = 22050;
const criticScript = fileURLToPath(new URL('../rerank/v32_score.py', import.meta.url));

interface Case {
  setId: number;
  keys: KeyCount;
  song: string;
  audio: string;
  audioSha256: string;
  reference: string;
  referenceSha256: string;
  range: { lo: number; hi: number };
  targetStars: number;
  generation: Required<Pick<AiOptions, 'model' | 'startTime' | 'endTime' | 'stars' | 'holdNoteRatio' | 'year' | 'cfgScale'>>;
}

interface Manifest {
  version: 1;
  dummy: boolean;
  holdoutModulo: 3;
  candidates: number;
  songsPerKey: number;
  seeds: number[];
  sectionSeconds: number;
  candidateTimeoutSeconds: number;
  device: string;
  cases: Case[];
}

interface CandidateRecord {
  index: number;
  seed: number;
  seconds: number;
  notes?: number;
  sha256?: string;
  error?: string;
}

interface CachedCandidate {
  record: CandidateRecord & { notes: number };
  text: string;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const writeNew = (path: string, text: string) => writeFileSync(path, text, { flag: 'wx' });
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const caseId = (item: Case) => `${item.keys}k-${item.setId}`;
const candidatePath = (item: Case, index: number) => join('candidates', caseId(item), String(index + 1));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(-3000);
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function checkedInteger(raw: string | undefined, fallback: number, lo: number, hi: number, option: string): number {
  const n = raw === undefined ? fallback : raw.trim() ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < lo || n > hi) throw new Error(`${option} must be an integer from ${lo} to ${hi}.`);
  return n;
}

function readChart(text: string): Beatmap {
  const map = parseOsu(text);
  const timing = redLines(map);
  if (map.general.get('Mode') !== '3' || !timing.length
    || timing.some((p) => !Number.isFinite(p.beatLength) || p.beatLength < 1)) {
    throw new Error('Expected an osu!mania chart with valid uninherited beat lengths (at least 1 ms).');
  }
  return map;
}

/** The busiest half-open window, with the earliest start breaking ties. */
function sectionOf(map: Beatmap, lengthMs: number, audioMs: number): Case['range'] {
  const length = Math.min(lengthMs, audioMs);
  const times = map.notes.map((note) => note.time).filter((time) => time >= 0 && time < audioMs).sort((a, b) => a - b);
  let first = 0, end = 0, start = 0, best = 0;
  for (const time of [0, ...times]) {
    const left = Math.min(Math.floor(time), audioMs - length);
    while (first < times.length && times[first] < left) first++;
    while (end < times.length && times[end] < left + length) end++;
    if (end - first > best) { best = end - first; start = left; }
  }
  return { lo: start, hi: start + length };
}

function audioLength(audio: string): number {
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', '-i', audio], {
    encoding: 'utf8', timeout: 30_000,
  }).trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Cannot determine audio duration for ${audio}`);
  return Math.round(seconds * 1000);
}

function selectCases(data: string, limit: number, length: number): Case[] {
  const counts = new Map<KeyCount, number>(KEY_COUNTS.map((k) => [k, 0]));
  const seen = new Set<string>();
  const sets = readdirSync(data, { withFileTypes: true }).flatMap((entry) => {
    const id = Number(/^(\d+)(?:\s|$)/.exec(entry.name)?.[1]);
    return entry.isDirectory() && Number.isSafeInteger(id) && id > 0 && id % 3 === 0 ? [{ id, name: entry.name }] : [];
  }).sort((a, b) => a.id - b.id || byName(a.name, b.name));
  const cases: Case[] = [];
  for (const set of sets) {
    if (KEY_COUNTS.every((k) => counts.get(k)! >= limit)) break;
    const dir = join(data, set.name);
    const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort(byName);
    const source = files.includes('maniamap-source.json')
      ? JSON.parse(readFileSync(join(dir, 'maniamap-source.json'), 'utf8')) as { beatmaps: { file: string; approved: number; beatmapset_id: number }[] }
      : undefined;
    const ranked = source && new Set(source.beatmaps.filter((b) => b.approved === 1 && b.beatmapset_id === set.id).map((b) => b.file));
    const audioFiles = files.filter((file) => AUDIO_EXTS.has(extname(file).toLowerCase()));
    const eligible = files.filter((file) => /\.osu$/i.test(file) && (!ranked || ranked.has(file))).flatMap((file) => {
      const reference = join(dir, file);
      const text = readFileSync(reference, 'utf8');
      try {
        const map = readChart(text);
        const keys = KEY_COUNTS.find((k) => k === getKeys(map));
        if (!keys || counts.get(keys)! >= limit || seen.has(`${keys}k-${set.id}`) || !map.notes.length) return [];
        const named = map.general.get('AudioFilename')?.trim().toLowerCase();
        const matching = audioFiles.find((f) => f.toLowerCase() === named);
        if (!matching) return [];
        return [{ reference, referenceSha256: sha256(text), audio: join(dir, matching), map, keys, stars: starRating(map).stars }];
      } catch (error) {
        console.warn(`Skipping ${reference}: ${errorText(error)}`);
        return [];
      }
    });
    for (const keys of KEY_COUNTS) {
      if (counts.get(keys)! >= limit) continue;
      const reference = eligible.filter((m) => m.keys === keys)
        .sort((a, b) => Math.abs(a.stars - 3.5) - Math.abs(b.stars - 3.5)
          || byName(a.reference, b.reference))[0];
      if (!reference) continue;
      let audioMs: number;
      try { audioMs = audioLength(reference.audio); }
      catch (error) { console.warn(`Skipping ${set.name} ${keys}K: ${errorText(error)}`); continue; }
      const range = sectionOf(reference.map, length, audioMs);
      const section = keepRange(reference.map, range.lo, range.hi);
      if (!section.notes.length) continue;
      const targetStars = starRating(section).stars;
      const holdNoteRatio = section.notes.filter(isLN).length / section.notes.length;
      const window = sectionInferenceWindow(range.lo, range.hi, audioMs);
      const item: Case = {
        setId: set.id, keys, song: set.name, audio: reference.audio, audioSha256: sha256(readFileSync(reference.audio)),
        reference: reference.reference, referenceSha256: reference.referenceSha256, range, targetStars,
        generation: {
          model: 'v32', startTime: window.start, endTime: window.end, year: 2023, cfgScale: 1,
          stars: modelStars(keys, rebirthToOfficial(targetStars, holdNoteRatio), false), holdNoteRatio,
        },
      };
      cases.push(item);
      seen.add(caseId(item));
      counts.set(keys, counts.get(keys)! + 1);
    }
  }
  if (KEY_COUNTS.some((k) => counts.get(k)! < limit)) {
    throw new Error(`Need ${limit} held-out songs for each key count. Found ${counts.get(4)} for 4K and ${counts.get(7)} for 7K.`);
  }
  return cases;
}

function optionsFor(item: Case, device: string, seed: number): AiOptions {
  return { ...item.generation, audioPath: item.audio, keys: item.keys, device, seed };
}

function referenceFor(item: Case): Beatmap {
  const reference = readFileSync(item.reference, 'utf8');
  if (sha256(reference) !== item.referenceSha256) throw new Error(`Reference changed: ${item.reference}`);
  return readChart(reference);
}

function installFor(dir?: string): AiInstall {
  const install = findAiInstall(dir);
  if (!install.available) throw new Error(install.problem);
  return install;
}

async function generate(out: string, manifest: Manifest, install?: AiInstall) {
  mkdirSync(out);
  writeNew(join(out, 'manifest.json'), json(manifest));
  for (const item of manifest.cases) {
    mkdirSync(join(out, 'candidates', caseId(item)), { recursive: true });
    const reference = referenceFor(item);
    const red = redLines(reference)[0];
    const timing = createBeatmap({ keys: item.keys, bpm: 60000 / red.beatLength, offset: red.time, audioFilename: basename(item.audio) });
    timing.timingPoints = redLines(reference);
    const timingOsuText = writeOsu(timing);
    for (const [index, seed] of manifest.seeds.entries()) {
      const path = join(out, candidatePath(item, index));
      const began = performance.now();
      let interrupted = false, timedOut = false;
      let text: string | undefined, error: string | undefined;
      let notes: number | undefined;
      try {
        if (manifest.dummy) {
          const m = keepRange(reference, item.generation.startTime, item.generation.endTime);
          m.notes = m.notes.map((n) => ({ ...n, column: (n.column + index) % item.keys,
            time: n.time + index * 12, endTime: n.endTime === undefined ? undefined : n.endTime + index * 12 }));
          text = writeOsu(m);
        } else {
          const job = runMapperatorinator({ ...optionsFor(item, manifest.device, seed), timingOsuText }, undefined, install);
          const deadline = setTimeout(() => { timedOut = true; job.cancel(); }, manifest.candidateTimeoutSeconds * 1000);
          const stop = () => { interrupted = true; job.cancel(); };
          process.once('SIGINT', stop);
          try { text = (await job.done).osuText; }
          finally { clearTimeout(deadline); process.off('SIGINT', stop); }
        }
        const chart = readChart(text);
        if (getKeys(chart) !== item.keys) throw new Error(`Expected a ${item.keys}K candidate.`);
        notes = keepRange(chart, item.range.lo, item.range.hi).notes.length;
        if (!notes) throw new Error('No notes in the evaluation interval.');
      } catch (failure) {
        error = timedOut ? `Candidate exceeded ${manifest.candidateTimeoutSeconds}s.` : errorText(failure);
      }
      const record: CandidateRecord = { index, seed, seconds: (performance.now() - began) / 1000, notes, error };
      if (text !== undefined) {
        writeNew(path + '.osu', text);
        record.sha256 = sha256(text);
      }
      writeNew(path + '.json', json(record));
      console.log(`${caseId(item)} seed ${seed}: ${error ? `failed (${error})` : `${record.seconds.toFixed(2)}s`}`);
      if (interrupted) throw new Error('Generation stopped by the user. Completed attempts remain in the cache.');
    }
  }
  console.log(`Candidate cache: ${out}`);
}

function readManifest(cache: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(cache, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.version !== 1 || typeof manifest.dummy !== 'boolean' || manifest.holdoutModulo !== 3
    || !DEVICES.includes(manifest.device) || (manifest.dummy && manifest.device !== 'cpu') || !Array.isArray(manifest.seeds)
    || manifest.candidates !== manifest.seeds.length || manifest.candidates < 1 || manifest.candidates > MAX_AI_CANDIDATES
    || manifest.seeds.some((seed, index) => !Number.isSafeInteger(seed) || seed < 0 || seed !== manifest.seeds[0] + index * SEED_STEP)
    || !Number.isSafeInteger(manifest.songsPerKey) || manifest.songsPerKey < (manifest.dummy ? 1 : 20)
    || !Array.isArray(manifest.cases) || KEY_COUNTS.some((k) =>
      manifest.cases.filter((item) => item.keys === k).length !== manifest.songsPerKey)) {
    throw new Error('Invalid candidate manifest.');
  }
  const ids = new Set<string>();
  for (const item of manifest.cases) {
    if (!KEY_COUNTS.includes(item.keys) || !Number.isSafeInteger(item.setId) || item.setId <= 0
      || item.setId % 3 !== 0 || ids.has(caseId(item)) || item.generation.model !== 'v32'
      || !Number.isFinite(item.targetStars) || !Number.isSafeInteger(item.range.lo)
      || !Number.isSafeInteger(item.range.hi) || item.range.lo < 0 || item.range.hi <= item.range.lo) {
      throw new Error('Invalid held-out case in the candidate manifest.');
    }
    ids.add(caseId(item));
  }
  return manifest;
}

function readPool(cache: string, item: Case, seeds: number[]) {
  const candidates: CachedCandidate[] = [];
  const attempts = seeds.map((seed, index) => {
    const stem = candidatePath(item, index);
    const path = join(cache, stem);
    if (!existsSync(path + '.json')) return { index, seed, seconds: null, error: 'No completed attempt recorded.' };
    const record = JSON.parse(readFileSync(path + '.json', 'utf8')) as CandidateRecord;
    if (record.index !== index || record.seed !== seed || !Number.isFinite(record.seconds) || record.seconds < 0) {
      throw new Error(`Invalid candidate record: ${path}.json`);
    }
    if (record.error === undefined) {
      const text = readFileSync(path + '.osu', 'utf8');
      if (sha256(text) !== record.sha256) throw new Error(`Candidate changed: ${path}.osu`);
      if (typeof record.notes !== 'number' || !Number.isSafeInteger(record.notes) || record.notes < 1) {
        throw new Error(`Invalid note count: ${path}.json`);
      }
      candidates.push({ record: { ...record, notes: record.notes }, text });
    }
    return { ...record, rawFile: record.sha256 ? stem + '.osu' : undefined };
  });
  return { attempts, candidates };
}

function decodeAudio(path: string): Float32Array {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', '-i', path, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], {
    timeout: 120_000, maxBuffer: 128 * 1024 * 1024,
  });
  if (!pcm.length || pcm.length % Float32Array.BYTES_PER_ELEMENT) throw new Error(`Invalid decoded audio: ${path}`);
  return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / Float32Array.BYTES_PER_ELEMENT).slice();
}

function rhythmF1(map: Beatmap, reference: Beatmap): number {
  const rows = (m: Beatmap) => [...new Set(m.notes.map((note) => note.time))].sort((a, b) => a - b);
  const a = rows(map), b = rows(reference);
  let i = 0, j = 0, hits = 0;
  while (i < a.length && j < b.length) {
    const delta = a[i] - b[j];
    if (Math.abs(delta) <= 25) { hits++; i++; j++; }
    else if (delta < 0) i++;
    else j++;
  }
  return 2 * hits / Math.max(1, a.length + b.length);
}

function skillMix(map: Beatmap): number[] {
  const groups = classifyPatterns(map).byGroup;
  const parts = SKILLS.map((group) => groups[group] ?? 0);
  const total = parts.reduce((sum, n) => sum + n, 0) || 1;
  return parts.map((n) => n / total);
}

function metricsFor(map: Beatmap, reference: Beatmap, referenceSkills: number[], target: number, rawNotes: number | null) {
  const clean = dirt(map);
  const stars = starRating(map).stars;
  return {
    rhythmF1: rhythmF1(map, reference),
    skillMixDistance: skillMix(map).reduce((sum, n, i) => sum + Math.abs(n - referenceSkills[i]), 0) / 2,
    fastJacksPer1000: clean.fastJacks,
    handOverloadPer1000: clean.handOverload,
    dirt: clean.score,
    stars,
    starError: Math.abs(stars - target),
    notes: map.notes.length,
    notesVsRaw: rawNotes === null ? null : map.notes.length - rawNotes,
  };
}

interface Outcome {
  metrics: ReturnType<typeof metricsFor> | null;
  generationSeconds: number | null;
  error?: string;
  seed?: number;
  rawFile?: string;
  notesVsPickedRaw?: number;
  chart?: string;
  candidateScores?: number[];
}

async function scoreCase(cache: string, out: string, item: Case, manifest: Manifest, device: string, install?: AiInstall) {
  if (sha256(readFileSync(item.audio)) !== item.audioSha256) throw new Error(`Source audio changed: ${item.audio}`);
  const { candidates, attempts } = readPool(cache, item, manifest.seeds);
  const reference = keepRange(referenceFor(item), item.range.lo, item.range.hi);
  const skills = skillMix(reference);
  const raw = candidates.find(({ record }) => record.index === 0);
  const rawMap = raw && keepRange(readChart(raw.text), item.range.lo, item.range.hi);
  const rawNotes = rawMap?.notes.length ?? null;
  const generatedSeconds = attempts.some((record) => record.seconds !== null)
    ? attempts.reduce((sum, record) => sum + (record.seconds ?? 0), 0) : null;
  const arms = {} as Record<Arm, Outcome>;
  arms.R = raw && rawMap ? {
    metrics: metricsFor(rawMap, reference, skills, item.targetStars, rawNotes),
    generationSeconds: raw.record.seconds, seed: raw.record.seed, rawFile: candidatePath(item, 0) + '.osu', notesVsPickedRaw: 0,
  } : { metrics: null, generationSeconds: attempts[0].seconds, error: attempts[0].error ?? 'First candidate unavailable.' };
  let criticSeconds = 0;
  try {
    if (!candidates.length) throw new Error('No successful candidates to select from.');
    const pcm = decodeAudio(item.audio);
    const analysis = analyze(pcm, SR);
    const red = redLines(reference)[0];
    const bpm = 60000 / red.beatLength;
    const profile = analyzeAudioProfile(pcm, SR, { bpm, offset: red.time });
    const opts = optionsFor(item, device, manifest.seeds[0]);
    let sharedCritic: Promise<number[]> | undefined;
    const critic = (texts: string[]) => sharedCritic ??= (async () => {
      const began = performance.now();
      try {
        if (manifest.dummy) return texts.map((_, i) => 1 + i / Math.max(1, texts.length));
        if (!install) throw new Error('Mapperatorinator is required for critic scoring.');
        return await scoreV32Candidates(texts, opts, install, { script: criticScript, range: item.range });
      } finally {
        criticSeconds = (performance.now() - began) / 1000;
      }
    })();
    for (const arm of ARMS.slice(1)) {
      try {
        let index = 0;
        const mode = arm === 'A' ? 'rewrite' : 'select';
        const result = await aiBestOf(candidates.length, opts, item.targetStars, {
          mode,
          critic: arm === 'C' || arm === 'D' ? critic : undefined,
          shapeDistance: arm === 'D',
          start: () => ({ done: Promise.resolve({ osuText: candidates[index++].text, log: [] }) }),
          post: (text) => {
            const result = postprocessAiMap(text, {
              mode, keys: item.keys, stars: +item.targetStars.toFixed(1), audioFilename: basename(item.audio),
              audioProfile: profile, bpm, seed: opts.seed, range: item.range,
            });
            result.map = keepRange(result.map, item.range.lo, item.range.hi);
            return result;
          },
          analyze: () => analysis,
          audioProfile: profile, range: item.range,
        });
        if (result.all.length !== candidates.length) throw new Error('Selection stopped before scoring the shared candidate pool.');
        const { record } = candidates[result.picked];
        if (!result.best.map.notes.length) throw new Error('The selected chart has no notes in the evaluation interval.');
        const metrics = metricsFor(result.best.map, reference, skills, item.targetStars, rawNotes);
        const chart = join('charts', `${caseId(item)}-${arm}.osu`);
        writeNew(join(out, chart), writeOsu(result.best.map));
        arms[arm] = {
          metrics,
          generationSeconds: generatedSeconds, seed: record.seed,
          notesVsPickedRaw: result.best.map.notes.length - record.notes,
          rawFile: candidatePath(item, record.index) + '.osu', chart, candidateScores: result.scores,
        };
      } catch (error) {
        arms[arm] = { metrics: null, generationSeconds: generatedSeconds, error: errorText(error) };
      }
    }
  } catch (error) {
    for (const arm of ARMS.slice(1)) arms[arm] = { metrics: null, generationSeconds: generatedSeconds, error: errorText(error) };
  }
  return { item, attempts, scoredSeeds: candidates.map((candidate) => candidate.record.seed), generatedSeconds, criticSeconds, arms };
}

type CaseResult = Awaited<ReturnType<typeof scoreCase>>;

function aggregate(rows: CaseResult[]) {
  const mean = (values: (number | null)[]) => {
    const present = values.filter((x): x is number => x !== null);
    return present.length ? present.reduce((sum, x) => sum + x, 0) / present.length : null;
  };
  return KEY_COUNTS.flatMap((keys) => {
    const cases = rows.filter((row) => row.item.keys === keys);
    return ARMS.map((arm) => {
      const results = cases.map((row) => row.arms[arm]);
      const metrics = results.flatMap(({ metrics }) => metrics ? [metrics] : []);
      return {
        keys, arm, songs: cases.length, completed: metrics.length, failed: cases.length - metrics.length,
        rhythmF1: mean(results.map((r) => r.metrics?.rhythmF1 ?? 0)),
        skillMixDistance: mean(metrics.map((m) => m.skillMixDistance)),
        fastJacksPer1000: mean(metrics.map((m) => m.fastJacksPer1000)),
        handOverloadPer1000: mean(metrics.map((m) => m.handOverloadPer1000)),
        dirt: mean(metrics.map((m) => m.dirt)),
        starError: mean(metrics.map((m) => m.starError)),
        notes: mean(metrics.map((m) => m.notes)),
        notesVsRaw: mean(metrics.map((m) => m.notesVsRaw)),
        notesVsPickedRaw: mean(results.map((r) => r.notesVsPickedRaw ?? null)),
        generationSeconds: mean(results.map((r) => r.generationSeconds)),
      };
    });
  });
}

async function score(cache: string, out: string, manifest: Manifest, device: string, install?: AiInstall) {
  mkdirSync(out);
  mkdirSync(join(out, 'charts'));
  const casesFile = join(out, 'cases.jsonl');
  writeNew(casesFile, '');
  const rows: CaseResult[] = [];
  for (const item of manifest.cases) {
    const row = await scoreCase(cache, out, item, manifest, device, install);
    rows.push(row);
    appendFileSync(casesFile, JSON.stringify(row) + '\n');
    console.log(`${caseId(item)}  ${ARMS.map((a) => `${a}=${row.arms[a].metrics?.rhythmF1.toFixed(3) ?? 'failed'}`).join(' ')}`);
  }
  const summary = aggregate(rows);
  writeNew(join(out, 'summary.json'), json({
    cache, manifestSha256: sha256(readFileSync(join(cache, 'manifest.json'))), dummy: manifest.dummy,
    device, candidates: manifest.candidates, seeds: manifest.seeds, songsPerKey: manifest.songsPerKey,
    totalGenerationSeconds: rows.reduce((sum, r) => sum + (r.generatedSeconds ?? 0), 0),
    totalCriticSeconds: rows.reduce((sum, r) => sum + r.criticSeconds, 0),
    summary,
  }));
  console.table(summary);
  console.log(`Results: ${out}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' }, candidates: { type: 'string' }, 'songs-per-key': { type: 'string' },
      seed: { type: 'string' }, seconds: { type: 'string' }, 'candidate-timeout-seconds': { type: 'string' },
      device: { type: 'string' }, 'ai-dir': { type: 'string' }, dummy: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) { console.log(HELP); return; }
  const [command, input] = positionals;
  if (positionals.length !== 2 || !values.out || (command !== 'generate' && command !== 'score')) throw new Error(HELP);
  const root = resolve(input), out = resolve(values.out);
  if (existsSync(out)) throw new Error(`Output already exists: ${out}. Choose a new directory.`);
  if (values.device !== undefined && !DEVICES.includes(values.device)) throw new Error('Use --device cpu, cuda, mps, or auto.');
  if (command === 'generate') {
    const dummy = values.dummy ?? false;
    const device = values.device ?? (dummy ? 'cpu' : 'cuda');
    if (dummy && device !== 'cpu') throw new Error('Dummy generation runs on CPU.');
    const candidates = checkedInteger(values.candidates, 4, 1, MAX_AI_CANDIDATES, '--candidates');
    const songsPerKey = checkedInteger(values['songs-per-key'], 20, dummy ? 1 : 20, 10_000, '--songs-per-key');
    const seed = checkedInteger(values.seed, 1, 0, 2 ** 32 - 1 - (candidates - 1) * SEED_STEP, '--seed');
    const sectionSeconds = checkedInteger(values.seconds, 30, 1, 600, '--seconds');
    const candidateTimeoutSeconds = checkedInteger(values['candidate-timeout-seconds'], 900, 1, 7200, '--candidate-timeout-seconds');
    const cases = selectCases(root, songsPerKey, sectionSeconds * 1000);
    await generate(out, {
      version: 1, dummy, holdoutModulo: 3, candidates, songsPerKey, sectionSeconds, candidateTimeoutSeconds, device,
      seeds: Array.from({ length: candidates }, (_, i) => seed + i * SEED_STEP), cases,
    }, dummy ? undefined : installFor(values['ai-dir']));
  } else {
    if (values.dummy || values.candidates !== undefined || values['songs-per-key'] !== undefined || values.seed !== undefined
      || values.seconds !== undefined || values['candidate-timeout-seconds'] !== undefined) {
      throw new Error('Scoring uses the saved candidate settings. Pass only --out, --device, or --ai-dir to score.');
    }
    const manifest = readManifest(root);
    if (manifest.dummy && values.device && values.device !== 'cpu') throw new Error('Dummy scoring runs on CPU.');
    await score(root, out, manifest, values.device ?? manifest.device, manifest.dummy ? undefined : installFor(values['ai-dir']));
  }
}

main().catch((error: unknown) => {
  console.error(errorText(error));
  process.exitCode = 1;
});
