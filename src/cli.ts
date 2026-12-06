/**
 * maniamap CLI — batch tools + auto-mapper for osu!mania (1K..18K).
 * Audio decoding uses ffmpeg (Debian: `sudo apt install ffmpeg`; Windows: `winget install Gyan.FFmpeg`).
 */
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdtempSync, rmSync, mkdirSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, get as httpGet } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { basename, dirname, extname, join, normalize, sep } from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { parseOsu, writeOsu, getKeys, osuFileName, type Beatmap } from './core/beatmap';
import * as T from './tools/transforms';
import { classifyPatterns, PATTERN_INFO, summarize, describeTags, type PatternType } from './analysis/patterns';
import { generateFromAnalysis, resolveDirection, loudnessForMap, type Difficulty, STYLES, type StyleChoice } from './automap/generate';
import { generateForStars, generateBestOf, QR_CANDIDATES } from './automap/target';
import { starRating } from './analysis/difficulty';
import { scoreFeel } from './analysis/feel';
import { evaluateTourneyAlignment, rerankForTourneyAlignment } from './analysis/tourneyalign';
import { analyzeKinematics } from './analysis/kinematics';
import { computeMsd, msdToRebirth } from './analysis/msd';
import { auditChartMod } from './analysis/modcheck';
import { METRICS_CSV_HEADER, metricsCsvRow, metricsFrom, gateFromArgs, gateActive, parseMetricsCsv, chartKey, type ChartMetrics } from './analysis/qualitygate';
import type { QualityDecision } from './lora/dataset';
import { feelSummary, feelLine } from './analysis/feelsummary';
import { parseOsr } from './tools/osr';
import { judge } from './tools/judge';
import { fitDifficulty, rebirthToOfficial, officialToRebirth } from './tools/difficultyfit';
import { analyze, analyzeStereo, estimateTempo, stereoWidth } from './automap/analysis';
import { analyzeAudioProfile, type AudioProfile } from './automap/audiofeatures';
import { estimateSongCeiling } from './automap/songceiling';
import { aiBestOf } from './ai/bestof';
import { scoreV32Candidates } from './ai/v32critic';
import { advancedSession, type AdvancedAudio, type AdvancedReport } from './ai/advancedrun';
import { extractCues } from './ai/cues';
import {
  analyzeReferenceChart, settingsFromReference, planSections, parseSectionsArg,
  enforceSectionConstraints, applySectionReferenceFlow, stitchSections, harmonizeRecurringSections, getSectionPattern, fmtSectionTime, measureSection,
  type SectionSpec, type SectionConstraints, type SeamFixReport, type SectionActuals,
} from './ai/sections';
import { resolveGenerationParams, resolveCfgScale, sectionInferenceWindow, keepRange, formatIssue, type ParamIssue } from './ai/resolve';
import { accentFromCues, accentFromProfile, combineAccents } from './ai/accent';
import { guardedFitDifficulty } from './ai/calibrate';
import { normalizeAdvanced } from './ai/advanced';
import { detectTiming, toTimingPoints } from './automap/tempomap';
import { cloneBeatmap, createBeatmap } from './core/beatmap';
import { findAiInstall, runMapperatorinator, listLoras, resolveLora, loraStoreDir, scriptsDir, type AiOptions, type AiJob } from './ai/mapperatorinator';
import { buildDataset } from './lora/dataset';
import { fetchManiaData, SHARDS, type Variant } from './data/fetch';
import { zipDataset, makeNotebook, importLora } from './lora/notebook';
import { cpus, totalmem } from 'node:os';
import { checkStyle, postprocessAiMap, type PostprocessStepTrace } from './ai/postprocess';
import { MANIA_DESCRIPTORS } from './ai/descriptors';
import { MAPPERS, referenceMappers, mapperName } from './ai/mappers';
import { aiDefaultsFor, defaultLora, modelStars } from './ai/defaults';
import { VERSION, newerVersion } from './version';
import { MIX_SHAPES, SHAPE_INFO, analyzeShapes, shapeMixOf, rankedShapeDefault, type ShapeMix, type MixShape } from './analysis/shapes';
import { layoutsFor, type KeyLayout } from './automap/generate';
import { checkThisSystem } from './platform-node';
import { IS_WINDOWS, scriptCommand, openUrl, killTree, installerCommand, RELEASE_ASSET, installHint } from './paths';
import { runChecks, formatChecks } from './doctor';
import { saveConfig } from './config';
import { handleTrainApi } from './train/server';
import { defaultAiDir } from './ai/mapperatorinator';

process.stdout.on('error', (err: NodeJS.ErrnoException) => { if (err.code === 'EPIPE') process.exit(0); });
import { defaultMugDir } from './ai/mug';
import { detectAttacks } from './automap/attacks';
import { generateSoundDriven } from './automap/sounddriven';
import { buildMusicMap } from './automap/musicmap';
import { generateFromMusic } from './automap/musicchart';
import { INSTRUMENT_PARTS, instrumentName, separationMode } from './automap/instrumentparts';
import { defaultSeparationDir, findSeparationInstall, runSeparation, type SeparationJob, type SeparationResult } from './ai/separation';
import { EventChannel } from './sse';
import { engineFromEnv, handleAuv1Api, type EngineChoice } from './ai/auv1server';
/** the auv1 engine (serve.py, the mock, or the reason there is none), chosen on first use */
let auv1Engine: EngineChoice | null = null;
import { findMugInstall, runMug, mugPatternsForStyle, type MugOptions, type MugJob } from './ai/mug';
import { runVibe2, type CentreRule } from './vibe';

const HELP = `maniamap ${VERSION} — osu!mania mapping tools for any key count (1K-18K)

usage: maniamap <command> [args] [options]

start here:
  editor   [--port 5173] [--no-open]       start the app (local web app) and open it in the browser
  doctor                                    check what is installed and how to fix what is missing
  setup    ai|mug|separation [--cpu]        install the AI mapper (best quality), MuG Diffusion, or voice/background separation
  update   [--check]                        update maniamap (git checkout: pull and rebuild;
                                    release package: download the latest release)
  version                                   print the version

map tools (input: .osu file, output: -o FILE, default "<input>.<command>.osu"):
  info     <map.osu>                       stats + star rating + problems (unsnapped, overlaps...)
  sr       <map.osu|.osz> [--rate 1.2] [--json]
                                           star rating (Star Rating Rebirth, any key count) with
                                           the osu! estimate and a difficulty graph over time
  feel     <map.osu|.osz> [--from ms --to ms] [--osr replay.osr] [--json]
                                           standalone mathematical biomechanical feel score (0-100,
                                           any key count, 4K vs multi-K aware, zero manual labels)
  adjust   <map.osu> --stars X [--tolerance 0.1] [--allow-jacks] [--seed S]
           [--audio FILE | --no-contrast]  contrast-aware with the song's audio (default: the
                                    map's own audio file next to it, when found)
                                           reach a target star rating by cleanly removing or adding
                                           notes (keeps the source's cleanliness)
  patterns <map.osu|.osz> [--json] [--min-rows N]   classify patterns (stream, jumpstream, jack, trill...)
  convert  <map.osu> --keys N [--fill 0..1] [--spread-jacks] [--segment 4] [--seed S]
                                           clean key conversion 1K..18K (no new fast jacks,
                                           shapes kept, hands balanced; prints a dirt check)
  ln       <map.osu> [--preset light|hybrid|full|inverse] [--short R,L] [--long R,L]
           [--threshold 1] [--align 8] [--release-gap 0.25] [--min 0.25] [--random 0.2] [--seed S]
                                           clean LN conversion (grid releases, safe gaps)
  mirror   <map.osu>
  shuffle  <map.osu> [--mode permute|random] [--seed S]
  fullln   <map.osu> [--gap 0.25] [--max-beats B]   notes -> LNs (gap in beats)
  inverse  <map.osu> [--gap 0.125]
  noln     <map.osu>                       LNs -> normal notes
  quantize <map.osu> [--divisor 4]         snap notes to 1/divisor
  fix      <map.osu>                       remove stacked / overlapping notes
  rate     <map.osu> --rate 1.2            rate change (also re-encodes audio with ffmpeg if found)

auto-mapper:
  automap  <song.mp3|ogg|wav> --keys N [--stars X | --difficulty easy|normal|hard|insane|expert]
           [--engine ai|mug|sound|rules]  default: the AI model when installed (with --mapper auto), else rules;
                                sound = sound-driven: notes at the song's own attack times (to the ms),
                                lanes follow the sound's direction (--holds 0..1, --sensitivity 0..1)
                                mug = MuG Diffusion (4K only)
  vibe     <song.mp3|ogg|wav> --keys N [--rate 22050|44100|48000] [--hold-from 100] [--end-drop 10]
           [--centre left|right] [--offset 0] [--trace out.json] [-o out.osz | out.osu]
                                independent Strict Vibe Mapping v2 (stereo position -> lane,
                                millisecond precision, true acoustic LN duration, lossless round-trip,
                                zero pretrained weights or pattern templates)
           [--style auto|balanced|stream|jumpstream|chordjack|tech|ln]   (auto: learned, per section)
           [--timing map.osu]  use that map's timing (all red lines: songs with tempo changes)
           --stars X: set the difficulty first; the generator searches its settings until the
           chart has X stars (Star Rating Rebirth) [--tolerance 0.1]
           [--bpm 180 --offset 123] [--divisor 4] [--density 0..1] [--ln 0..1]
           [--max-chord N] [--pitch 0..1] [--seed S]
           [--layout standard|middle-left|middle-right|scratch|coop]  odd keys: the middle column's hand;
                              8K: scratch = N+1 (column 1 a scratch lane); even keys from 8K: coop = one
                              half-width chart per player
           [--mix stream=20,jumptrill=30,...|ranked]  pattern mix (shapes: stream chordstream roll chordroll
                              trill jumptrill splittrill bracket anchor chordjack); 'ranked' = ranked charts'
                              mix for these keys and stars. Quick rules measures the shapes and corrects
           [--auto-shapes]  shapes follow the music section by section (a model trained on ranked charts
                              picks where each shape goes; --mix, if given, sets how much in total)
           [--energy-chords]  chords follow the song's energy (calm: single notes, climax: chords, as
                              ranked maps; 7K and 8K+, auto style; timing matches ranked maps a bit less)
           [--candidates 3]  quick rules: make N charts, keep the best by the quality score
           [--direction auto|stereo|pitch]  lanes follow the stereo position of the sound or its
                                    pitch (auto: stereo for clearly panned mixes); quick rules only
           [--instruments]  sound engine: use six separated parts if installed, else estimate from the mix
           [--title T --artist A --creator C]
           [-o out.osz | out.osu]       (.osz bundles the audio, ready to import)

AI mapper (Mapperatorinator; set it up with: maniamap setup ai, or in the app):
  ai       <song.mp3> --keys N [--stars 3.5] [--fit] [--ln 0..1] [--sv 0..1]
           --stars: target in maniamap stars (Rebirth), converted to the model's osu! scale
           (or --model-stars X to give the osu! value directly); --fit adjusts the result
           to the target afterwards
           [--tags style/jumpstream,skillset/speedjack] [--avoid tags] [--cfg X]
                                    cfg is adaptive when omitted: 1 without tags, 1.5 with asked-for
                                    tags, a gentle 1.1 (max 1.2) with avoided tags only; settings that
                                    contradict each other are resolved and printed as notes/warnings
           [--year 2023] [--seed S] [--start ms --end ms] [--device cpu|cuda|auto]
           [--candidates N]  run the model N times, keep the chart with the best quality score
           [--select]        score rule penalties and keep the picked notes (default seed 1)
           [--critic v32]    add teacher-forced V32 likelihood to --select scoring
           [--shape-distance] compare the candidate's pattern mix to the ranked mix in --select
           [--mix stream=2,trill=1] use this mix instead and enable shape distance in --select
           [--timing map.osu | --ai-timing]   (default: maniamap detects the BPM, much faster)
           [--lora NAME] [-o out.osz | out.osu] [--ai-dir DIR]
           [--model v32|mini]       V32 (default) or V32-mini (4x smaller, faster on a CPU)
           [--mapper auto|NAME|ID]  generate in the style of a mapper the model knows (auto: the
                                    best fit for the keys and stars among ranked mania mappers)
           [--lookback 0.2 --lookahead 0.7]  inference window (Mapperatorinator's own default,
                                    0.5 / 0.4, leaves seconds without notes on dense charts)
           [--temp 0.78 --top-p 0.85 --timeshift-bias 0]  V32 decoding sampling controls
           [--no-align-motifs]      disable kinematics-guarded long-range phrase motif unification
           [--keep-loops]           keep bars that only loop a pattern played twice already
           [--same-audio-counts]    copy chord sizes between bars whose audio looks alike (off by default)
                                    (by default they get other lanes, same rhythm and chords)
           [--advanced settings.json | '{"breakFollow":1,...}']  Advanced Settings: instrument
                                    priority, onset precision, timbre sensitivity, melody following,
                                    sound direction, break following, keystroke feel, expressiveness,
                                    model values, section-wise picking (docs/technical.md)
  ai-mappers [--keys N --stars X]   reference mappers the AI knows (for --mapper)

MuG Diffusion (osu!mania 4K; set it up with: maniamap setup mug;
weights and generated charts are non-commercial):
  mug      <song.mp3> [--stars 3.5] [--style stream|jumpstream|chordjack|tech|ln] [--ln 0..1]
           [--steps 50] [--cfg 5] [--seed S] [--timing map.osu] [--no-fit] [-o out.osz]
  mug-status                                is MuG Diffusion installed?

Voice and background separation (Demucs, MIT; set it up with: maniamap setup separation):
  separate <song.mp3> [--out DIR] [--parts voice|all|instruments] [--device auto|cpu|cuda]
                                            write vocals.flac and background.flac (the mix minus the
                                            vocals: the two add up to the song); --parts all also
                                            writes drums.flac, bass.flac and other.flac
  separation-status                         is separation installed?
  ai-status                                 is Mapperatorinator installed? list style tags

training data (public dataset project-riz/osu-beatmaps on Hugging Face: ranked/loved maps
with audio; osu! Terms of Service, research/personal use only, do not redistribute):
  data-fetch -o DIR [--max-maps 200] [--keys 4,7] [--stars 2-5] [--mapper name1,name2] [--sets ID,ID] [--complex-timing]
             [--mapper-id 123,456] [--ln 0-0.2] [--years 2018-2025] [--status 1,2,4]
             [--variant compressed|original] [--shard N] [--max-shards N]
                                                    stream shards, keep matching osu!mania maps

LoRA (teach the AI your style from your own maps):
  lora-dataset  <maps.osz | folders | .osu ...> -o DATASET_DIR [--keys 4,7] [--tags t1,t2]
                [--no-auto-tags] [--year 2023]      collect + tag maps, compute star ratings
                [--convert-keys 7] [--ln-aug hybrid,full]   add clean converted copies (more data)
                [--min-feel N] [--min-align N] [--min-kinematics N] [--min-flow N] [--min-mod N]
                [--min-sync N] [--min-ranked-sim N] [--min-msd N] [--max-msd N]
                [--scores feel-batch.csv] [--dry-run]  keep only charts that pass these scores
                                                    (from feel --batch-csv, or scored here);
                                                    reasons in DATASET_DIR/quality-report.csv
  lora-train    DATASET_DIR --name NAME [--preset cpu|gpu] [--steps N] [--batch N] [--grad-acc N]
                [--rank N] [--lr X] [--save-every 25] [--resume]
                                                    train here (no GPU: --preset cpu, runs overnight,
                                                    Ctrl+C keeps a usable LoRA, --resume continues)
  lora-notebook DATASET_DIR --name NAME [-o DIR]    no GPU? zip + notebook for a free Kaggle/Colab GPU
  lora-import   NAME-lora.zip --name NAME           install a LoRA trained in the cloud
  lora-list                                         LoRAs you can use with: ai --lora NAME

all keys:   --keys accepts 1..18
stars:      maniamap uses Star Rating Rebirth (2025 rework, works for 1K-18K); "osu!" figures
            are an estimate of the current in-game rating (about +-0.3)
`;

type Args = { _: string[]; [k: string]: string | boolean | string[] };

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '-o') a.o = argv[++i];
    else if (s.startsWith('--')) {
      const k = s.slice(2);
      const nxt = argv[i + 1];
      // a bare flag before -o (the only short option): '--energy-chords -o x' must not eat '-o'
      // (values can start with '-' themselves: --offset -12)
      if (k === 'select' || k === 'shape-distance' || nxt === undefined || nxt.startsWith('--') || nxt === '-o') a[k] = true;
      else { a[k] = nxt; i++; }
    } else a._.push(s);
  }
  return a;
}

const num = (a: Args, k: string, d?: number): number | undefined => {
  const v = a[k];
  if (v === undefined || typeof v !== 'string') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) die(`--${k} must be a number`);
  return n;
};

function die(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function loadMap(path: string): Beatmap {
  if (!path) die('missing input .osu file');
  if (!existsSync(path)) die(`file not found: ${path}`);
  return parseOsu(readFileSync(path, 'utf8'));
}

function saveMap(map: Beatmap, input: string, cmd: string, a: Args) {
  const out = (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${cmd}.osu`);
  writeFileSync(out, writeOsu(map));
  console.log(`wrote ${out}  (${map.notes.length} notes, ${getKeys(map)}K)`);
}

function hasFfmpeg(): boolean {
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
}

export function decodeWithFfmpeg(path: string, sampleRate = 22050): Float32Array {
  if (!hasFfmpeg()) die(`ffmpeg not found. Install it: ${installHint('ffmpeg')}`);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-'], {
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.status !== 0) die(`ffmpeg failed: ${r.stderr?.toString()}`);
  const buf = r.stdout as Buffer;
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)).slice();
}

/** contrast-aware star adjustment: the song's loudness for this map (null without ffmpeg or audio) */
function loudnessFromAudio(path: string | undefined, map: Beatmap): ((t: number) => number) | undefined {
  if (!path || !existsSync(path) || !hasFfmpeg()) return undefined;
  try { return loudnessForMap(analyze(decodeWithFfmpeg(path, 22050), 22050), map); } catch { return undefined; }
}

/** the song's analysis for scoring candidates, or undefined without ffmpeg */
function audioAnalysis(path: string) {
  if (!hasFfmpeg()) return undefined;
  try { return analyze(decodeWithFfmpeg(path, 22050), 22050); } catch { return undefined; }
}

function logSelectedStars(map: Beatmap, target: number, log: (line: string) => void): number {
  const stars = starRating(map).stars;
  log(`star target ${target.toFixed(2)}, picked candidate at ${stars.toFixed(2)}`);
  return stars;
}

function fitSelectedCandidate(map: Beatmap, target: number, o: {
  tolerance: number; seed?: number; profile?: AudioProfile; analysis: () => ReturnType<typeof audioAnalysis>;
  log: (line: string) => void; range?: { lo: number; hi: number };
}) {
  const startStars = starRating(map).stars;
  if (!Number.isFinite(o.tolerance) || o.tolerance < 0.02) {
    o.log('warning: explicit star fit requires a tolerance of at least 0.02 stars');
    return { map, stars: startStars, partial: false };
  }
  o.log('select: applying the explicitly requested star fit');
  const analysis = Math.abs(startStars - target) > o.tolerance ? o.analysis() : undefined;
  const fit = guardedFitDifficulty(map, target, {
    tolerance: o.tolerance, startStars, seed: o.seed ?? 1,
    loudness: analysis ? loudnessForMap(analysis, map) : undefined,
    audio: { analysis, profile: o.profile },
  });
  const fitted = o.range ? keepRange(fit.map, o.range.lo, o.range.hi) : fit.map;
  const stars = o.range ? starRating(fitted).stars : fit.stars;
  const partial = Math.abs(stars - target) > o.tolerance;
  o.log(`${partial ? 'warning: ' : ''}star fit: ${startStars.toFixed(2)} -> ${stars.toFixed(2)} (target ${target.toFixed(2)}, tolerance ${o.tolerance})`);
  return { map: fitted, stars, partial };
}

/** left and right channels, or null for mono files */
/** the song for Advanced Settings: both channels when stereo; null without ffmpeg (never exits) */
function advancedAudio(path: string): AdvancedAudio | null {
  if (!hasFfmpeg()) return null;
  try {
    const st = decodeStereoWithFfmpeg(path, 22050);
    if (st) { const mono = new Float32Array(st[0].length); for (let i = 0; i < mono.length; i++) mono[i] = (st[0][i] + st[1][i]) / 2; return { mono, left: st[0], right: st[1], rate: 22050 }; }
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0) return null;
    const buf = r.stdout as Buffer;
    return { mono: new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)).slice(), rate: 22050 };
  } catch { return null; }
}

export function decodeStereoWithFfmpeg(path: string, sampleRate = 22050): [Float32Array, Float32Array] | null {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', path], { encoding: 'utf8' });
  if (probe.status === 0 && Number(probe.stdout.trim()) < 2) return null;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', '2', '-ar', String(sampleRate), '-f', 'f32le', '-'], { maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const buf = r.stdout as Buffer;
  const all = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
  const n = all.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = all[2 * i]; R[i] = all[2 * i + 1]; }
  return [L, R];
}

function fmtMs(ms: number): string {
  return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(Math.round(ms) % 1000).padStart(3, '0')}`;
}

function sparkline(v: Float32Array, width: number): string {
  if (!v.length) return '';
  const bars = '▁▂▃▄▅▆▇█';
  const per = v.length / width;
  const cols: number[] = [];
  for (let i = 0; i < Math.min(width, v.length); i++) {
    let m = 0;
    for (let j = Math.floor(i * per); j < Math.max(Math.floor(i * per) + 1, Math.floor((i + 1) * per)); j++) m = Math.max(m, v[j] ?? 0);
    cols.push(m);
  }
  const max = Math.max(...cols, 1e-9);
  return cols.map((x) => bars[Math.min(7, Math.floor((x / max) * 7.999))]).join('');
}

function printPatterns(map: Beatmap, a: Args) {
  const r = classifyPatterns(map);
  if (a.json) {
    console.log(JSON.stringify({
      keys: r.keys, category: r.category, slot: r.slot, mode: r.mode, lnRatio: r.lnRatio,
      summary: summarize(r), suggestedTags: r.suggestedTags, tagScores: r.tagScores, categories: r.categories,
      byTime: r.byTime, byNotes: r.byNotes, byGroup: r.byGroup, byCore: r.byCore, stats: r.stats,
      sections: r.sections.map(({ firstRow, lastRow, ...s }) => s),
    }, null, 2));
    return;
  }
  const m = map.metadata;
  console.log(`${m.get('Artist')} - ${m.get('Title')} [${m.get('Version')}]  (${r.keys}K, ${map.notes.length} notes)`);
  if (!r.sections.length) { console.log('no notes'); return; }
  console.log(`\ncategory: ${r.category}    slot: ${r.slot}    LN ${(r.lnRatio * 100).toFixed(0)}% (${r.mode})`);
  console.log(`summary:  ${summarize(r, 6)}\n`);
  const bar = (v: number) => '█'.repeat(Math.round(v * 30)).padEnd(30, '·');
  for (const t of r.dominant) {
    console.log(`  ${PATTERN_INFO[t].name.padEnd(18)} ${bar(r.byTime[t]!)} ${(r.byTime[t]! * 100).toFixed(1).padStart(5)}% time  ${(r.byNotes[t]! * 100).toFixed(1).padStart(5)}% notes`);
  }
  console.log('\nskillsets:  ' + Object.entries(r.byGroup).sort((x, y) => y[1]! - x[1]!).map(([g, v]) => `${g} ${(v! * 100).toFixed(0)}%`).join(' · '));
  console.log('\nsuggested osu! user tags:');
  if (!r.suggestedTags.length) console.log('  (none)');
  for (const t of r.suggestedTags) console.log(`  ${t.tag.padEnd(24)} ${t.score !== undefined ? t.score.toFixed(2) : '    '}  ${t.reason}`);
  const minRows = num(a, 'min-rows', 8)!;
  console.log(`\nsections (>= ${minRows} rows; --min-rows to change):`);
  for (const s of r.sections.filter((x) => x.rows >= minRows)) {
    console.log(`  ${fmtMs(s.start).padStart(9)} – ${fmtMs(s.end).padEnd(9)} ${PATTERN_INFO[s.type as PatternType].name.padEnd(18)} ${String(s.notes).padStart(5)} notes  ${s.nps.toFixed(1).padStart(5)} nps  ${s.speed.padEnd(14)} ${describeTags(s)}`);
  }
}

function printDirt(before: Beatmap, after: Beatmap) {
  const b = T.dirt(before);
  const d = T.dirt(after);
  const ln = (m: Beatmap) => `${Math.round((m.notes.filter((n) => n.endTime !== undefined && n.endTime > n.time).length / Math.max(1, m.notes.length)) * 100)}% LN`;
  const f = (x: number) => x.toFixed(1);
  console.log(`clean check (per 1000 notes; lower is cleaner)   before -> after`);
  console.log(`  notes ${b.notes} -> ${d.notes}   ${ln(before)} -> ${ln(after)}`);
  console.log(`  fast jacks ${f(b.fastJacks)} -> ${f(d.fastJacks)}   jacks ${f(b.jacks)} -> ${f(d.jacks)}   hand overload ${f(b.handOverload)} -> ${f(d.handOverload)}   hand imbalance ${b.handImbalance.toFixed(2)} -> ${d.handImbalance.toFixed(2)}`);
  console.log(`  short LNs ${f(b.shortLNs)} -> ${f(d.shortLNs)}   tight releases ${f(b.tightReleases)} -> ${f(d.tightReleases)}   off-grid releases ${f(b.offGridReleases)} -> ${f(d.offGridReleases)}   locked holds ${f(b.lockedHolds)} -> ${f(d.lockedHolds)}`);
  console.log(`  dirt score ${f(b.score)} -> ${f(d.score)}`);
}

/** read-only Feel-Scoring line for generator output (non-strict engines only; never changes the chart) */
function printFeel(map: Beatmap) {
  if (map.notes.length) console.log(feelLine(feelSummary(map)));
}

function printInfo(map: Beatmap) {
  const s = T.stats(map);
  const m = map.metadata;
  const fmt = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  console.log(`${m.get('Artist')} - ${m.get('Title')} [${m.get('Version')}] by ${m.get('Creator')}`);
  console.log(`keys ${s.keys}K | OD ${map.difficulty.get('OverallDifficulty')} | HP ${map.difficulty.get('HPDrainRate')} | BPM ${s.mainBpm}`);
  console.log(`notes ${s.notes} (rice ${s.rice}, LN ${s.lns} = ${s.lnPercent.toFixed(1)}%) | length ${fmt(s.lastTime)}`);
  console.log(`NPS avg ${s.avgNps.toFixed(2)} | peak ${s.peakNps} | jacks ${s.jacks}`);
  if (map.notes.length) {
    const st = starRating(map).stars;
    console.log(`stars     ${st.toFixed(2)} (Rebirth) ~ ${rebirthToOfficial(st, s.lnPercent / 100).toFixed(2)} osu!`);
  }
  console.log(`columns   ${s.columnCounts.join(' ')}`);
  console.log(`chords    ${s.chordSizes.map((c, i) => `${i + 1}:${c}`).filter((x) => !x.endsWith(':0')).join(' ')}`);
  if (map.notes.length) {
    const sh = analyzeShapes(map), mix = shapeMixOf(sh.share), d = sh.dims;
    console.log(`shapes    ${MIX_SHAPES.filter((k) => mix[k] >= 0.01).sort((x, y) => mix[y] - mix[x]).map((k) => `${SHAPE_INFO[k].name.toLowerCase()} ${Math.round(mix[k] * 100)}%`).join(', ')}`);
    console.log(`movement  lanes ${Math.round(d.movement * 100)}% | turns ${Math.round(d.turns * 100)}% | both hands ${Math.round(d.twoHands * 100)}% | jacks ${Math.round(d.jacks * 100)}% | symmetric chords ${Math.round(d.symmetricChords * 100)}% | repeated shapes ${Math.round(d.repeatedShapes * 100)}%`);
  }
  const issues = T.validate(map);
  if (!issues.length) console.log('problems  none');
  else {
    console.log(`problems  ${issues.length}`);
    for (const i of issues.slice(0, 20)) {
      console.log(`  ${i.severity.padEnd(7)} ${String(i.time).padStart(7)}ms${i.column !== undefined ? ` col ${i.column + 1}` : ''}  ${i.message}`);
    }
    if (issues.length > 20) console.log(`  ... and ${issues.length - 20} more`);
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------- editor API (AI jobs)

interface ServerJob {
  id: string;
  state: 'running' | 'done' | 'error' | 'cancelled';
  log: string[];
  started: number;
  job?: AiJob | MugJob;
  osu?: string;
  styleCheck?: unknown;
  removedOverlaps?: number;
  stars?: number;
  fitFrom?: number;
  /** AI best of N: each candidate's quality score and the one kept */
  candidates?: { scores: number[]; picked: number };
  /** Advanced Settings: what they changed and the scores before and after */
  advanced?: AdvancedReport;
  /** Section-by-section stitch & seam hygiene report */
  seamFixes?: SeamFixReport;
  /** Per-section generated stats */
  sectionSummary?: ({ id: string; name: string; t0: number; t1: number; notes: number; stars: number; target?: number; requested?: number } & Partial<SectionActuals>)[];
  /** Step-by-step post-process trace */
  postTrace?: PostprocessStepTrace[];
  /** settings that contradicted each other and how they were resolved (resolve.ts) */
  issues?: ParamIssue[];
  /** the star fit was limited to keep most of the model's chart */
  fitPartial?: boolean;
  error?: string;
  /** status pushes for GET /api/ai/jobs/:id/events */
  events: EventChannel;
}
let currentJob: ServerJob | null = null;
function newAiJob(): ServerJob {
  return { id: Math.random().toString(36).slice(2), state: 'running', log: [], started: Date.now(), events: new EventChannel() };
}
function aiStatus(sj: ServerJob) {
  return {
    state: sj.state, seconds: Math.round((Date.now() - sj.started) / 1000), log: sj.log.slice(-12),
    osu: sj.osu, styleCheck: sj.styleCheck, removedOverlaps: sj.removedOverlaps, stars: sj.stars, fitFrom: sj.fitFrom, fitPartial: sj.fitPartial, candidates: sj.candidates, advanced: sj.advanced, seamFixes: sj.seamFixes, sectionSummary: sj.sectionSummary, issues: sj.issues, postTrace: sj.postTrace, error: sj.error,
  };
}
/** push the job's status to its event streams, closing them once the job has ended */
function pushAiStatus(sj: ServerJob) {
  if (sj.state === 'running') sj.events.publish('status', aiStatus(sj));
  else sj.events.end('status', aiStatus(sj));
}
function aiLog(sj: ServerJob, line: string) {
  sj.log.push(line);
  if (sj.log.length > 200) sj.log.shift();
  pushAiStatus(sj);
}

function sendJson(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, limit = 120 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** an engine setup started from the app (one at a time) */
type SetupWhat = 'ai' | 'mug' | 'separation';
interface SetupJob { id: string; what: SetupWhat; state: 'running' | 'done' | 'error' | 'cancelled'; log: string[]; started: number; child?: ReturnType<typeof spawn>; exit?: number | null; events: EventChannel }
function setupStatus(job: SetupJob) {
  return { state: job.state, exit: job.exit, what: job.what, seconds: Math.round((Date.now() - job.started) / 1000), log: job.log.slice(-60), total: job.log.length };
}
/** push the setup's status to its event streams, closing them once it has ended */
function pushSetupStatus(job: SetupJob) {
  if (job.state === 'running') job.events.publish('status', setupStatus(job));
  else job.events.end('status', setupStatus(job));
}
let setupJob: SetupJob | null = null;
/** a cancelled setup's processes get this long to stop on SIGTERM before SIGKILL */
const SETUP_KILL_AFTER_MS = 5000;

/** the latest voice/background separation (one at a time; its files stay until the next one) */
interface SepServerJob { id: string; state: 'running' | 'done' | 'error' | 'cancelled'; log: string[]; started: number; work: string; job?: SeparationJob; result?: SeparationResult; error?: string; events: EventChannel }
function sepStatus(j: SepServerJob) {
  return { state: j.state, progress: j.job?.progress() ?? 0, seconds: Math.round((Date.now() - j.started) / 1000), parts: j.result ? Object.keys(j.result.files) : [], info: j.result?.info, error: j.error, log: j.log.slice(-8) };
}
/** push the job's status to its event streams, closing them once the job has ended */
function pushSepStatus(j: SepServerJob) {
  if (j.state === 'running') j.events.publish('status', sepStatus(j));
  else j.events.end('status', sepStatus(j));
}
let sepJob: SepServerJob | null = null;

/** each engine's setup script, where it installs, the variable that says so, and the settings key */
const SETUPS: Record<SetupWhat, { script: string; dir: () => string; dirVar: string; key: 'aiDir' | 'mugDir' | 'separationDir' }> = {
  ai: { script: 'setup-mapperatorinator', dir: () => defaultAiDir(), dirVar: 'MAPPERATORINATOR_DIR', key: 'aiDir' },
  mug: { script: 'setup-mug-diffusion', dir: () => defaultMugDir(), dirVar: 'MUG_DIFFUSION_DIR', key: 'mugDir' },
  separation: { script: 'setup-separation', dir: () => defaultSeparationDir(), dirVar: 'MANIAMAP_SEPARATION_DIR', key: 'separationDir' },
};

function startSetup(what: SetupWhat, cpu: boolean): SetupJob {
  const S = SETUPS[what];
  const script = scriptCommand(scriptsDir(dirname(fileURLToPath(import.meta.url))), S.script, cpu ? ['--cpu'] : []);
  const job: SetupJob = { id: Math.random().toString(36).slice(2), what, state: 'running', log: [], started: Date.now(), events: new EventChannel() };
  // install where maniamap looks (environment, settings file or default) and remember it
  const dir = S.dir();
  const dirVar = S.dirVar;
  // its own process group on Linux, so Cancel also stops what the script started (uv, pip, git)
  const child = spawn(script.cmd, script.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WINDOWS, env: { ...process.env, [dirVar]: dir, PYTHONUNBUFFERED: '1' } });
  job.child = child;
  const push = (chunk: Buffer) => {
    // progress bars rewrite one line with \r: keep the latest state of each line
    for (const part of chunk.toString('utf8').split('\n')) {
      const line = part.split('\r').filter(Boolean).pop() ?? '';
      if (!line.trim()) continue;
      job.log.push(line.slice(0, 300));
      if (job.log.length > 400) job.log.shift();
    }
    pushSetupStatus(job);
  };
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);
  child.on('close', (code) => {
    job.exit = code;
    if (job.state === 'running') job.state = code === 0 ? 'done' : 'error';
    if (code === 0) saveConfig({ [S.key]: dir });
    pushSetupStatus(job);
  });
  child.on('error', (e) => { job.log.push(String(e)); job.state = 'error'; pushSetupStatus(job); });
  console.log(`setup ${what} started from the app`);
  return job;
}

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, a: Args) {
  { const plat = checkThisSystem(); if (!plat.ok) return sendJson(res, 403, { error: plat.reason }); }
  // a custom header cannot be sent cross-site without a CORS preflight (which we never answer),
  // so other web pages cannot start jobs on this machine
  if (req.headers['x-maniamap'] !== '1') return sendJson(res, 403, { error: 'forbidden' });
  try {
    if (path === '/api/quit' && req.method === 'POST') {
      sendJson(res, 200, { ok: true });
      quitEditor();
      return;
    }
    if (path.startsWith('/api/train/')) {
      await handleTrainApi(req, res, path, { readBody, sendJson, aiDir: (a['ai-dir'] as string) || undefined, appRoot: join(dirname(fileURLToPath(import.meta.url)), '..') });
      return;
    }
    if (path.startsWith('/api/auv1/') && await handleAuv1Api(req, res, path, { readBody, sendJson, engine: (auv1Engine ??= engineFromEnv()) })) return;
    if (path === '/api/doctor' && req.method === 'GET') {
      return sendJson(res, 200, { version: VERSION, checks: runChecks(), setup: setupJob && { id: setupJob.id, what: setupJob.what, state: setupJob.state } });
    }
    if (path === '/api/setup' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const what: SetupWhat | null = body.what === 'mug' || body.what === 'ai' || body.what === 'separation' ? body.what : null;
      if (!what) return sendJson(res, 400, { error: 'what must be ai, mug or separation' });
      if (setupJob?.state === 'running') return sendJson(res, 409, { error: `a setup (${setupJob.what}) is already running`, id: setupJob.id });
      setupJob = startSetup(what, !!body.cpu);
      return sendJson(res, 200, { id: setupJob.id });
    }
    const sm = /^\/api\/setup\/(\w+)(\/cancel|\/events)?$/.exec(path);
    if (sm) {
      if (!setupJob || setupJob.id !== sm[1]) return sendJson(res, 404, { error: 'no such setup' });
      if (sm[2] === '/cancel' && req.method === 'POST') { if (setupJob.state === 'running') { setupJob.state = 'cancelled'; killTree(setupJob.child, 'SIGTERM', SETUP_KILL_AFTER_MS); pushSetupStatus(setupJob); } return sendJson(res, 200, { state: setupJob.state }); }
      if (sm[2] === '/events' && req.method === 'GET') return setupJob.events.subscribe(req, res);
      const since = Number(new URL(req.url ?? '', 'http://x').searchParams.get('since') ?? 0);
      return sendJson(res, 200, { ...setupStatus(setupJob), since });
    }
    if (path === '/api/separation/status' && req.method === 'GET') {
      const sp = findSeparationInstall();
      return sendJson(res, 200, { available: sp.available, problem: sp.problem, busy: sepJob?.state === 'running', setup: setupJob?.what === 'separation' && setupJob.state === 'running' ? setupJob.id : null });
    }
    if (path === '/api/separation/jobs' && req.method === 'POST') {
      const sp = findSeparationInstall();
      if (!sp.available) return sendJson(res, 400, { error: sp.problem });
      const body = JSON.parse(await readBody(req));
      if (sepJob?.state === 'running') return sendJson(res, 409, { error: 'a separation is already running' });
      if (sepJob) rmSync(sepJob.work, { recursive: true, force: true });
      const work = mkdtempSync(join(tmpdir(), 'maniamap-sep-'));
      const audioName = basename(String(body.audioName || 'audio.mp3')).replace(/[^\w.\- ]/g, '_') || 'audio.mp3';
      const audioPath = join(work, audioName);
      writeFileSync(audioPath, Buffer.from(String(body.audioBase64 || ''), 'base64'));
      const j: SepServerJob = { id: Math.random().toString(36).slice(2), state: 'running', log: [], started: Date.now(), work, events: new EventChannel() };
      try {
        j.job = runSeparation(audioPath, join(work, 'out'), sepRunner(), { parts: separationMode(body.parts), onProgress: () => pushSepStatus(j) }, (line) => { j.log.push(line); if (j.log.length > 200) j.log.shift(); pushSepStatus(j); }, sp);
      } catch (e) { rmSync(work, { recursive: true, force: true }); return sendJson(res, 400, { error: (e as Error).message }); }
      sepJob = j;
      pushSepStatus(j);
      j.job.done.then((r) => { j.result = r; j.state = 'done'; }, (e: Error) => { if (j.state === 'running') { j.state = e.message === 'cancelled' ? 'cancelled' : 'error'; j.error = e.message; } })
        .then(() => pushSepStatus(j));
      return sendJson(res, 200, { id: j.id });
    }
    const spm = /^\/api\/separation\/jobs\/(\w+)(?:\/(cancel|events|vocals|background|drums|bass|piano|guitar|other))?$/.exec(path);
    if (spm) {
      if (!sepJob || sepJob.id !== spm[1]) return sendJson(res, 404, { error: 'no such separation' });
      const j = sepJob;
      if (spm[2] === 'cancel' && req.method === 'POST') { if (j.state === 'running') { j.state = 'cancelled'; j.job?.cancel(); pushSepStatus(j); } return sendJson(res, 200, { state: j.state }); }
      if (spm[2] === 'events' && req.method === 'GET') return j.events.subscribe(req, res);
      if (spm[2] && spm[2] !== 'cancel') {
        const f = j.result?.files[spm[2]];
        if (!f || !existsSync(f)) return sendJson(res, 404, { error: `no ${spm[2]} stem` });
        res.writeHead(200, { 'content-type': 'audio/flac', 'cache-control': 'no-store' }).end(readFileSync(f));
        return;
      }
      return sendJson(res, 200, sepStatus(j));
    }
    if (path === '/api/ai/status' && req.method === 'GET') {
      const inst = findAiInstall((a['ai-dir'] as string) || undefined);
      const mug = findMugInstall((a['mug-dir'] as string) || undefined);
      return sendJson(res, 200, {
        version: VERSION, available: inst.available, problem: inst.problem, dir: inst.dir, busy: currentJob?.state === 'running', loras: listLoras().map((l) => ({ name: l.name, info: l.info })),
        mug: { available: mug.available, problem: mug.problem },
      });
    }
    if (path === '/api/ai/cues' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const work = mkdtempSync(join(tmpdir(), 'maniamap-cues-'));
      try {
        const audioName = basename(String(body.audioName || 'audio.mp3')).replace(/[^\w.\- ]/g, '_') || 'audio.mp3';
        const audioPath = join(work, audioName);
        writeFileSync(audioPath, Buffer.from(String(body.audioBase64 || ''), 'base64'));
        const audioData = advancedAudio(audioPath);
        if (!audioData) return sendJson(res, 400, { error: 'could not decode audio (is ffmpeg installed?)' });
        const bpm = Number(body.bpm) > 20 ? Number(body.bpm) : 140;
        const offset = Number.isFinite(Number(body.offset)) ? Number(body.offset) : 0;
        const cues = extractCues(audioData.mono, audioData.rate, {
          left: audioData.left, right: audioData.right, beatMs: 60000 / bpm, beatOffsetMs: offset,
        });
        return sendJson(res, 200, {
          durationMs: cues.durationMs,
          stereo: cues.stereo,
          cueCount: cues.cues.length,
          breaks: cues.breaks,
        });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    if (path === '/api/ai/jobs' && req.method === 'POST') {
      if (currentJob?.state === 'running') return sendJson(res, 409, { error: 'a generation is already running' });
      const body = JSON.parse(await readBody(req));
      const mode = body.select === true ? 'select' : undefined;
      if (body.shapeDistance === true && !mode) return sendJson(res, 400, { error: 'shapeDistance requires select mode.' });
      if (body.engine === 'mug') {
        if (mode) return sendJson(res, 400, { error: 'Select mode is available for Mapperatorinator jobs.' });
        // MuG Diffusion (osu!mania 4K)
        const mug = findMugInstall((a['mug-dir'] as string) || undefined);
        if (!mug.available) return sendJson(res, 400, { error: mug.problem });
        const work = mkdtempSync(join(tmpdir(), 'maniamap-audio-'));
        const audioName = basename(String(body.audioName || 'audio.mp3')).replace(/[^\w.\- ]/g, '_') || 'audio.mp3';
        const audioPath = join(work, audioName);
        writeFileSync(audioPath, Buffer.from(String(body.audioBase64 || ''), 'base64'));
        const target = Number(body.stars ?? 3.5);
        const ln = Number(body.ln ?? 0.05);
        const sj = newAiJob();
        currentJob = sj;
        let job;
        try {
          job = runMug({
            audioPath, audioName: String(body.audioName || audioName), stars: rebirthToOfficial(target, ln), lnRatio: ln,
            patterns: mugPatternsForStyle(typeof body.style === 'string' ? body.style : undefined), count: 1,
            steps: Number(body.steps ?? 50), cfg: Number(body.cfgMug ?? 5), seed: body.seed !== undefined ? Number(body.seed) : undefined,
            bpm: Number(body.bpm) > 0 ? Number(body.bpm) : undefined, offset: Number(body.offset ?? 0),
            title: typeof body.title === 'string' ? body.title : undefined, artist: typeof body.artist === 'string' ? body.artist : undefined,
          }, mugRunner(), (line) => aiLog(sj, line), mug);
        } catch (e) {
          rmSync(work, { recursive: true, force: true });
          sj.state = 'error'; sj.error = (e as Error).message;
          pushAiStatus(sj);
          return sendJson(res, 400, { error: sj.error });
        }
        sj.job = job;
        job.done.then((r) => {
          const post = postprocessAiMap(r.osuTexts[0], { keys: 4, stars: +target.toFixed(1), audioFilename: body.audioName, title: body.title, artist: body.artist, engine: 'mug' });
          sj.stars = starRating(post.map).stars;
          if (body.fit && Math.abs(sj.stars - target) > 0.1) {
            const f = fitDifficulty(post.map, target, { seed: Number(body.seed) || 1, loudness: loudnessFromAudio(audioPath, post.map) });
            sj.fitFrom = sj.stars;
            post.map = f.map;
            sj.stars = f.stars;
          }
          sj.osu = writeOsu(post.map);
          sj.state = 'done';
        }).catch((e: Error) => {
          sj.state = sj.state === 'cancelled' ? 'cancelled' : 'error';
          sj.error = e.message;
        }).finally(() => { pushAiStatus(sj); rmSync(work, { recursive: true, force: true }); });
        return sendJson(res, 200, { id: sj.id });
      }
      const inst = findAiInstall((a['ai-dir'] as string) || undefined);
      if (!inst.available) return sendJson(res, 400, { error: inst.problem });
      const work = mkdtempSync(join(tmpdir(), 'maniamap-audio-'));
      const audioName = basename(String(body.audioName || 'audio.mp3')).replace(/[^\w.\- ]/g, '_') || 'audio.mp3';
      const audioPath = join(work, audioName);
      writeFileSync(audioPath, Buffer.from(String(body.audioBase64 || ''), 'base64'));
      const keys = Number(body.keys);
      const bodyProfile = body.audioProfile as AudioProfile | undefined;
      const bodyBpm = Number(body.bpm) > 0 ? Number(body.bpm) : undefined;
      const respectCeiling = body.respectCeiling !== false;
      const fitTol = Math.max(0.20, Number(body.tolerance) || 0.25);
      const selectFitTol = Number(body.tolerance ?? 0.25);
      const requestedCandidates = Number(body.candidates ?? 1);
      let songAnalysis: ReturnType<typeof audioAnalysis> | null = null;
      const analyzeSong = () => songAnalysis === null ? (songAnalysis = audioAnalysis(audioPath)) : songAnalysis;

      // Part-by-part (section-by-section) V32 job: generates all enabled sections sequentially (or ONE
      // section when `onlySectionId` + `baseOsu` is provided) and stitches seams cleanly.
      if (Array.isArray(body.sections) && body.sections.length > 0) {
        const sections = body.sections as SectionSpec[];
        const onlyId = typeof body.onlySectionId === 'string' ? body.onlySectionId : undefined;
        const sj = newAiJob();
        currentJob = sj;
        const pushLog = (line: string) => aiLog(sj, line);
        const baseMap = typeof body.baseOsu === 'string' && body.baseOsu.trim()
          ? parseOsu(body.baseOsu)
          : typeof body.timingOsu === 'string' && body.timingOsu.trim()
            ? parseOsu(body.timingOsu)
            : createBeatmap({ keys, bpm: bodyBpm ?? 140, offset: 0, title: body.title, artist: body.artist, audioFilename: body.audioName });
        if (getKeys(baseMap) !== keys) baseMap.difficulty.set('CircleSize', String(keys));
        const toRun = sections.filter((s) => s.enabled !== false && (!onlyId || s.id === onlyId));
        const slices = new Map<string, Beatmap>();
        const sectionSummary: NonNullable<ServerJob['sectionSummary']> = [];
        const candidates = mode ? requestedCandidates : Math.max(1, Math.min(4, Math.round(Number(body.candidates) || 1)));
        const baseLora = body.lora === 'default'
          ? (() => { const d = defaultLora(keys, listLoras().map((l) => l.name)); return d ? resolveLora(d) : undefined; })()
          : typeof body.lora === 'string' && body.lora ? resolveLora(body.lora) : undefined;

        const advNorm = normalizeAdvanced(body.advanced);
        const resolved = resolveGenerationParams({
          engine: 'ai', keys, stars: Number(body.stars) || 3.5, tolerance: Number(body.tolerance) || 0.15, respectCeiling,
          ceiling: bodyProfile ? estimateSongCeiling(bodyProfile, bodyBpm ?? 140, keys) : null,
          advanced: advNorm, forcePatterns: advNorm.patterns.force, sections: toRun,
        });
        sj.issues = [...resolved.issues];
        for (const iss of resolved.issues) pushLog(formatIssue(iss));
        const sectionAccent = accentFromProfile(bodyProfile);
        const isCancelled = () => sj.state === 'cancelled';
        (async () => {
          for (let i = 0; i < toRun.length; i++) {
            if (isCancelled()) return;
            const sec = toRun[i];
            const rs = resolved.sections[i];
            pushLog(`Section ${i + 1}/${toRun.length}: ${sec.name} (${fmtSectionTime(sec.t0)}–${fmtSectionTime(sec.t1)}, ${sec.pattern})`);
            if (sec.isBreak || sec.pattern === 'break') {
              const empty = cloneBeatmap(baseMap);
              empty.notes = [];
              slices.set(sec.id, empty);
              sectionSummary.push({ id: sec.id, name: sec.name, t0: sec.t0, t1: sec.t1, notes: 0, stars: 0 });
              continue;
            }
            const secTags = rs.tags;
            const secAvoid = rs.avoid;
            const secLn = rs.lnRatio;
            const secStars = rs.stars;
            const win = sectionInferenceWindow(sec.t0, sec.t1, bodyProfile?.durationMs);
            const useMapper = sec.reference?.matchedMapperId
              ?? (secTags.length === 0 && Number.isFinite(Number(body.mapperId)) && Number(body.mapperId) > 0 ? Number(body.mapperId) : undefined);
            const secOpts: AiOptions = {
              audioPath, keys,
              stars: modelStars(keys, rebirthToOfficial(secStars, secLn), !!useMapper),
              holdNoteRatio: secLn,
              scrollSpeedRatio: secTags.some((t) => t.startsWith('sliders/')) ? 0.5 : Number(body.sv ?? 0),
              descriptors: secTags.length ? secTags : undefined,
              negativeDescriptors: secAvoid.length ? secAvoid : undefined,
              year: Number(body.year ?? 2023),
              cfgScale: 1,
              seed: sec.seed ?? (body.seed !== undefined ? Number(body.seed) + i * 97 : undefined),
              timingOsuText: typeof body.timingOsu === 'string' ? body.timingOsu : writeOsu(baseMap),
              // pre-roll: V32 re-reads ~3.3 s of earlier notes; start earlier and keep only [t0, t1)
              startTime: win.start,
              endTime: win.end,
              device: typeof body.device === 'string' ? body.device : 'auto',
              title: typeof body.title === 'string' ? body.title : undefined,
              artist: typeof body.artist === 'string' ? body.artist : undefined,
              loraPath: baseLora,
              mapperId: useMapper,
              model: body.model === 'v32-mini' ? 'v32-mini' : 'v32',
              temperature: body.temperature !== undefined ? Number(body.temperature) : undefined,
              topP: body.topP !== undefined ? Number(body.topP) : undefined,
              timeshiftBias: body.timeshiftBias !== undefined ? Number(body.timeshiftBias) : undefined,
            };
            const mergedAdv = sec.advanced ? { ...(body.advanced ?? {}), ...sec.advanced } : body.advanced;
            const adv = advancedSession(mergedAdv, {
              audio: () => advancedAudio(audioPath), sections: [{ t0: sec.t0, t1: sec.t1 }], stars: secStars, log: pushLog,
              range: { lo: sec.t0, hi: sec.t1 },
            });
            adv.patch(secOpts);
            // cfg_scale from the tags actually sent (after the Advanced patch): never negative-only at full strength
            const cfgR = resolveCfgScale({ positive: secOpts.descriptors, negative: secOpts.negativeDescriptors, requested: adv.settings.model.cfgScale });
            secOpts.cfgScale = cfgR.cfg;
            for (const iss of cfgR.issues) { sj.issues!.push({ ...iss, sectionId: sec.id, sectionName: sec.name }); pushLog(formatIssue(iss)); }
            if (win.preroll) pushLog(`  context: model starts ${(win.preroll / 1000).toFixed(1)} s early, keeps ${fmtSectionTime(sec.t0)}–${fmtSectionTime(sec.t1)}`);
            const range = { lo: sec.t0, hi: sec.t1 };
            const { best: post, all } = await aiBestOf(candidates, secOpts, secStars, {
              start: (o) => { const j = runMapperatorinator(o, pushLog, inst); sj.job = j; return j; },
              post: (text) => {
                const p = postprocessAiMap(text, {
                  keys, stars: +secStars.toFixed(1), audioFilename: body.audioName, title: secOpts.title, artist: secOpts.artist,
                  requestedTags: secOpts.descriptors, audioProfile: bodyProfile, bpm: bodyBpm,
                  respectCeiling: respectCeiling && rs.pattern !== 'chordjack',
                  range, mode, sameAudioCounts: body.sameAudioCounts === true,
                });
                if (!mode) p.map = keepRange(p.map, sec.t0, sec.t1);
                return p;
              },
              mode, maxIterations: mode ? 4 : undefined,
              shapeDistance: body.shapeDistance === true,
              shapeMix: sec.advanced?.patterns?.mix ?? body.shapeMix ?? body.advanced?.patterns?.mix,
              log: pushLog, cancelled: () => sj.state === 'cancelled', analyze: mode ? analyzeSong : () => audioAnalysis(audioPath),
              extraScore: adv.active ? (p) => adv.extraScore(p.map) : undefined,
              audioProfile: bodyProfile, range,
            });
            if (isCancelled()) return;
            if (mode) logSelectedStars(post.map, secStars, pushLog);
            let secMap = adv.shape(post.map, all.map((p) => p.map));
            if (mode && body.fit === true) secMap = fitSelectedCandidate(secMap, secStars, {
              tolerance: selectFitTol, seed: secOpts.seed, profile: bodyProfile, analysis: analyzeSong, range, log: pushLog,
            }).map;
            const fin = adv.refine(secMap);
            if (fin) {
              secMap = fin.map;
              if (mode) for (const [edit, count] of Object.entries(fin.report.refine)) {
                if (typeof count === 'number' && count > 0) pushLog(`select: explicit Advanced edit ${edit} (${count})`);
              }
            }
            if (!mode || sec.constraints && Object.keys(sec.constraints).length) {
              if (mode) pushLog('select: applying explicit section constraints');
              secMap = enforceSectionConstraints(secMap, { ...sec, pattern: rs.pattern, stars: secStars }, rs.constraints, { accent: sectionAccent }).map;
            }
            if (sec.applyReferenceFlow === true) {
              if (mode) pushLog('select: applying explicit reference flow');
              secMap = applySectionReferenceFlow(secMap, sec);
            }
            slices.set(sec.id, secMap);
            sectionSummary.push({ id: sec.id, name: sec.name, t0: sec.t0, t1: sec.t1, target: rs.stars, requested: rs.requestedStars, ...measureSection(secMap, sec.t0, sec.t1) });
          }
          if (isCancelled()) return;
          const stitched = stitchSections(baseMap, slices, sections, { keepBaseOutsideSections: !!onlyId, preserveNotes: !!mode });
          if (!onlyId && !mode) stitched.map = harmonizeRecurringSections(stitched.map, sections).map;
          if (body.title) { stitched.map.metadata.set('Title', body.title); stitched.map.metadata.set('TitleUnicode', body.title); }
          if (body.artist) { stitched.map.metadata.set('Artist', body.artist); stitched.map.metadata.set('ArtistUnicode', body.artist); }
          if (body.audioName) stitched.map.general.set('AudioFilename', body.audioName);
          sj.stars = starRating(stitched.map).stars;
          sj.osu = writeOsu(stitched.map);
          sj.seamFixes = stitched.seamFixes;
          sj.sectionSummary = sectionSummary;
          sj.state = 'done';
        })().catch((e: Error) => {
          sj.state = sj.state === 'cancelled' ? 'cancelled' : 'error';
          sj.error = e.message;
        }).finally(() => { pushAiStatus(sj); rmSync(work, { recursive: true, force: true }); });
        console.log(`AI section job ${sj.id}: ${keys}K ${toRun.length} section(s)${onlyId ? ` (regen ${onlyId})` : ''}`);
        return sendJson(res, 200, { id: sj.id });
      }

      const advWhole = normalizeAdvanced(body.advanced);
      const resolvedWhole = resolveGenerationParams({
        engine: 'ai', keys, stars: Number(body.stars ?? 3.5), tolerance: Number(body.tolerance) || 0.1, respectCeiling,
        ceiling: bodyProfile ? estimateSongCeiling(bodyProfile, bodyBpm ?? 140, keys) : null,
        tags: Array.isArray(body.tags) ? body.tags : [], avoid: Array.isArray(body.avoid) ? body.avoid : [],
        advanced: advWhole, forcePatterns: advWhole.patterns.force,
      });
      const target = resolvedWhole.stars;
      const opts: AiOptions = {
        audioPath, keys, stars: rebirthToOfficial(target, Number(body.ln ?? 0.1)), holdNoteRatio: Number(body.ln ?? 0.1), scrollSpeedRatio: Number(body.sv ?? 0),
        descriptors: resolvedWhole.tags.length ? resolvedWhole.tags : undefined, negativeDescriptors: resolvedWhole.avoid.length ? resolvedWhole.avoid : undefined,
        year: Number(body.year ?? 2023), cfgScale: resolvedWhole.cfgScale, seed: body.seed !== undefined ? Number(body.seed) : undefined,
        timingOsuText: typeof body.timingOsu === 'string' ? body.timingOsu : undefined,
        startTime: body.start !== undefined && body.start !== null ? Number(body.start) : undefined,
        endTime: body.end !== undefined && body.end !== null ? Number(body.end) : undefined,
        device: typeof body.device === 'string' ? body.device : 'auto',
        title: typeof body.title === 'string' ? body.title : undefined, artist: typeof body.artist === 'string' ? body.artist : undefined,
        loraPath: body.lora === 'default'
          ? (() => { const d = defaultLora(keys, listLoras().map((l) => l.name)); return d ? resolveLora(d) : undefined; })()
          : typeof body.lora === 'string' && body.lora ? resolveLora(body.lora) : undefined,
        mapperId: Number.isFinite(Number(body.mapperId)) && Number(body.mapperId) > 0 ? Number(body.mapperId) : undefined,
        model: body.model === 'v32-mini' ? 'v32-mini' : 'v32',
        temperature: body.temperature !== undefined ? Number(body.temperature) : undefined,
        topP: body.topP !== undefined ? Number(body.topP) : undefined,
        timeshiftBias: body.timeshiftBias !== undefined ? Number(body.timeshiftBias) : undefined,
      };
      opts.stars = modelStars(keys, opts.stars!, !!opts.mapperId);
      // style/dump (notes on nearly every sound) is sent as asked; resolveGenerationParams reports it when it goes past the ceiling
      const sj = newAiJob();
      currentJob = sj;
      const pushLog = (line: string) => aiLog(sj, line);
      sj.issues = [...resolvedWhole.issues];
      for (const iss of resolvedWhole.issues) pushLog(formatIssue(iss));
      const candidates = mode ? requestedCandidates : Math.max(1, Math.min(6, Math.round(Number(body.candidates) || 1)));
      const range = opts.startTime !== undefined || opts.endTime !== undefined ? { lo: opts.startTime ?? 0, hi: opts.endTime ?? Infinity } : undefined;
      const adv = advancedSession(body.advanced, {
        audio: () => advancedAudio(audioPath), sections: bodyProfile?.sections, stars: target, log: pushLog, range,
      });
      adv.patch(opts);
      {
        // explicit cfg: Advanced Settings first, then the legacy editor panel's slider (body.cfg)
        const requested = advWhole.model.cfgScale ?? (body.cfg !== undefined && body.cfg !== null && body.cfg !== '' ? Number(body.cfg) : undefined);
        const cfgR = resolveCfgScale({ positive: opts.descriptors, negative: opts.negativeDescriptors, requested });
        opts.cfgScale = cfgR.cfg;
        for (const iss of cfgR.issues) { if (!sj.issues!.some((x) => x.code === iss.code)) sj.issues!.push(iss); pushLog(formatIssue(iss)); }
      }
      aiBestOf(candidates, opts, target, {
        start: (o) => { const j = runMapperatorinator(o, pushLog, inst); sj.job = j; return j; },
        post: (text) => postprocessAiMap(text, {
          keys, stars: +target.toFixed(1), audioFilename: body.audioName, title: opts.title, artist: opts.artist,
          requestedTags: opts.descriptors, audioProfile: bodyProfile, bpm: bodyBpm, respectCeiling, range,
          sameAudioCounts: body.sameAudioCounts === true, mode,
        }),
        mode, maxIterations: mode ? 6 : undefined,
        shapeDistance: body.shapeDistance === true, shapeMix: body.shapeMix ?? body.advanced?.patterns?.mix,
        log: pushLog, cancelled: () => sj.state === 'cancelled', analyze: mode ? analyzeSong : () => audioAnalysis(audioPath),
        extraScore: adv.active ? (p) => adv.extraScore(p.map) : undefined,
        audioProfile: bodyProfile, range,
      }).then(({ best: post, scores, picked, all }) => {
        if (scores.length) sj.candidates = { scores, picked };
        if (mode) logSelectedStars(post.map, target, pushLog);
        // Advanced Settings: section-wise pick and forced patterns first, so the star fit sees them
        post.map = adv.shape(post.map, all.map((p) => p.map));
        sj.stars = starRating(post.map).stars;
        if (mode && body.fit === true) {
          const f = fitSelectedCandidate(post.map, target, {
            tolerance: selectFitTol, seed: opts.seed, profile: bodyProfile, analysis: analyzeSong, range, log: pushLog,
          });
          sj.fitFrom = sj.stars;
          sj.fitPartial = f.partial;
          post.map = f.map;
          sj.stars = f.stars;
        } else if (!mode && body.fit && !range && Math.abs(sj.stars - target) > fitTol) {
          // aim at the near edge of the tolerance band and never rewrite most of the model's chart
          const analysis = audioAnalysis(audioPath);
          const f = guardedFitDifficulty(post.map, target, {
            tolerance: fitTol, startStars: sj.stars, seed: opts.seed,
            loudness: analysis ? loudnessForMap(analysis, post.map) : undefined,
            audio: { analysis, profile: bodyProfile },
          });
          sj.fitFrom = sj.stars;
          sj.fitPartial = f.partial;
          post.map = f.map;
          sj.stars = f.stars;
          pushLog(`star fit: ${f.startStars.toFixed(2)} -> ${f.stars.toFixed(2)} (aim ${f.aim.toFixed(2)}, +${f.added}/-${f.removed} notes${f.partial ? ', limited to keep the model\'s rhythm' : ''})`);
        }
        // Advanced Settings' edits have the last word (after the star fit, so it does not undo them)
        const fin = adv.refine(post.map);
        if (fin) {
          post.map = fin.map; sj.advanced = fin.report; sj.stars = starRating(post.map).stars;
          if (mode) for (const [edit, count] of Object.entries(fin.report.refine)) {
            if (typeof count === 'number' && count > 0) pushLog(`select: explicit Advanced edit ${edit} (${count})`);
          }
        }
        if (body.sectionConstraints) {
          if (mode) pushLog('select: applying explicit section constraints');
          const rLo = range?.lo ?? 0;
          const rHi = range?.hi ?? (bodyProfile?.durationMs ?? 1e9);
          post.map = enforceSectionConstraints(post.map, { t0: rLo, t1: rHi, stars: target }, body.sectionConstraints as SectionConstraints, { accent: accentFromProfile(bodyProfile) }).map;
          sj.stars = starRating(post.map).stars;
        }
        sj.osu = writeOsu(post.map);
        // checked on the final chart: forced patterns, the star fit and the edits all change it
        sj.styleCheck = checkStyle(post.map, opts.descriptors);
        sj.removedOverlaps = post.removedOverlaps;
        sj.postTrace = post.trace;
        if (post.trace?.length) {
          const active = post.trace.filter((t) => t.status !== 'skipped');
          if (active.length) pushLog(`postprocess trace: ${active.map((t) => `${t.step}=${t.status}(${t.changed})`).join(', ')}`);
        }
        sj.state = 'done';
      }).catch((e: Error) => {
        sj.state = sj.state === 'cancelled' ? 'cancelled' : 'error';
        sj.error = e.message;
      }).finally(() => { pushAiStatus(sj); rmSync(work, { recursive: true, force: true }); });
      console.log(`AI job ${sj.id}: ${keys}K ${opts.stars}*${opts.descriptors ? ' ' + opts.descriptors.join(',') : ''}`);
      return sendJson(res, 200, { id: sj.id });
    }
    const m = /^\/api\/ai\/jobs\/(\w+)(\/events)?$/.exec(path);
    if (m) {
      const sj = currentJob && currentJob.id === m[1] ? currentJob : null;
      if (!sj) return sendJson(res, 404, { error: 'no such job' });
      if (m[2]) return req.method === 'GET' ? sj.events.subscribe(req, res) : sendJson(res, 405, { error: 'GET only' });
      if (req.method === 'DELETE') {
        if (sj.state === 'running') { sj.state = 'cancelled'; sj.job?.cancel(); pushAiStatus(sj); }
        return sendJson(res, 200, { state: sj.state });
      }
      return sendJson(res, 200, aiStatus(sj));
    }
    return sendJson(res, 404, { error: 'unknown endpoint' });
  } catch (e) {
    return sendJson(res, 500, { error: (e as Error).message });
  }
}

/** is maniamap already serving on this port? (a second launch then just opens it) */
function probeEditor(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const req = httpGet({ host: '127.0.0.1', port, path: '/api/doctor', headers: { 'x-maniamap': '1' }, timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body).version ? `http://127.0.0.1:${port}/` : null); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function openBrowser(url: string) {
  openUrl(url, () => console.log(`open ${url} in your browser`));
}

let editorServer: ReturnType<typeof createServer> | null = null;

async function startEditor(a: Args) {
  { const plat = checkThisSystem(); if (!plat.ok) die(plat.reason); }
  // dist/cli.mjs -> dist/web ; src/cli.ts (dev, via tsx) -> ../dist/web
  const here = dirname(fileURLToPath(import.meta.url));
  const root = [join(here, 'web'), join(here, '..', 'dist', 'web')].find((d) => existsSync(join(d, 'index.html')));
  if (!root) die(`the app files are missing (dist/web). Reinstall maniamap: ${IS_WINDOWS ? 'install.ps1' : './install.sh'}`);
  const first = num(a, 'port', 5173)!;
  // started from the applications menu (no terminal): keep a log for "maniamap doctor"-style help
  if (typeof a.log === 'string') {
    mkdirSync(dirname(a.log), { recursive: true });
    const sink = createWriteStream(a.log, { flags: 'a' });
    const write = (...x: unknown[]) => sink.write(`[${new Date().toISOString()}] ${x.map(String).join(' ')}\n`);
    console.log = write; console.warn = write; console.error = write;
  }
  // a folder set by environment variable (e.g. in ~/.bashrc) is remembered for menu launches
  for (const [v, key] of [['MAPPERATORINATOR_DIR', 'aiDir'], ['MUG_DIFFUSION_DIR', 'mugDir'], ['MANIAMAP_LORA_DIR', 'loraDir']] as const) {
    const d = process.env[v];
    if (d && existsSync(d)) { try { saveConfig({ [key]: d }); } catch { /* read-only config */ } }
  }
  // one instance: a second launch opens the running app instead of starting another server
  const running = await probeEditor(first);
  if (running) {
    console.log(`maniamap is already running at ${running}; opening it`);
    if (!a['no-open']) openBrowser(running);
    return;
  }
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (urlPath.startsWith('/api/')) { void handleApi(req, res, urlPath, a); return; }
    const file = normalize(join(root, urlPath === '/' ? 'index.html' : urlPath));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(readFileSync(file));
  });
  editorServer = server;
  // a setup runs in its own process group, out of reach of the terminal's Ctrl+C: stop it as Quit does
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, quitEditor);
  let port = first;
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE' && port < first + 20) server.listen(++port, '127.0.0.1');
    else die(`cannot start the editor server: ${e.message}`);
  });
  server.on('listening', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log(`maniamap ${VERSION} running at ${url}  (Quit in the app, or Ctrl+C)`);
    if (!a['no-open']) openBrowser(url);
  });
  server.listen(port, '127.0.0.1');
}

const RELEASES = 'https://api.github.com/repos/WaterLily5297/mapping/releases/latest';

async function runUpdate(a: Args) {
  const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  if (existsSync(join(appRoot, '.git'))) {
    // a git checkout: pull and reinstall
    if (a.check) { spawnSync('git', ['-C', appRoot, 'fetch', '--quiet'], { stdio: 'inherit' }); spawnSync('git', ['-C', appRoot, 'status', '-sb'], { stdio: 'inherit' }); return; }
    console.log(`updating the git checkout in ${appRoot}`);
    const inst = installerCommand(appRoot);
    if (spawnSync('git', ['-C', appRoot, 'pull', '--ff-only'], { stdio: 'inherit' }).status !== 0) die(`git pull failed (local changes?). Resolve it, then run ${IS_WINDOWS ? 'install.ps1' : './install.sh'}`);
    const r = spawnSync(inst.cmd, inst.args, { stdio: 'inherit', cwd: appRoot });
    if (r.status !== 0) die('the install step failed; see above');
    return;
  }
  // a native desktop package (bundled Node.js runtime, .deb / setup.exe): the system package manager
  // or the installer owns the files, so only check and point to the new installer
  const desktop = join(appRoot, '..', 'desktop-package.json');
  const isDesktop = existsSync(desktop);
  // a release package: download the newest release next to this one and install it
  let rel: { tag_name: string; assets: { name: string; browser_download_url: string }[] };
  try {
    const res = await fetch(RELEASES, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'maniamap-updater' } });
    if (res.status === 404) { console.log(`no release has been published yet; you have maniamap ${VERSION}.`); return; }
    if (!res.ok) die(`could not check for updates (HTTP ${res.status})`);
    rel = await res.json() as typeof rel;
  } catch (e) { return die(`could not check for updates: ${(e as Error).message}`); }
  const latest = rel.tag_name.replace(/^v/, '');
  if (!newerVersion(latest, VERSION)) { console.log(`maniamap ${VERSION} is up to date.`); return; }
  console.log(`maniamap ${latest} is available (you have ${VERSION}).`);
  if (isDesktop) {
    console.log(`This is the desktop package: install the new ${IS_WINDOWS ? 'setup.exe' : '.deb or desktop .tar.gz'} from https://github.com/WaterLily5297/mapping/releases/tag/${rel.tag_name}`);
    return;
  }
  if (a.check) return;
  const asset = rel.assets.find((x) => RELEASE_ASSET.test(x.name));
  const sum = rel.assets.find((x) => x.name === `${asset?.name}.sha256`);
  if (!asset) die(`the release has no ${IS_WINDOWS ? 'Windows' : 'Linux'} package; see https://github.com/WaterLily5297/mapping/releases`);
  const work = mkdtempSync(join(tmpdir(), 'maniamap-update-'));
  const tgz = join(work, asset!.name);
  console.log(`downloading ${asset!.name}...`);
  writeFileSync(tgz, Buffer.from(await (await fetch(asset!.browser_download_url)).arrayBuffer()));
  if (sum) {
    const want = (await (await fetch(sum.browser_download_url)).text()).trim().split(/\s+/)[0];
    const got = createHash('sha256').update(readFileSync(tgz)).digest('hex');
    if (want !== got) die('the download does not match its checksum; not installing it');
  }
  const parent = dirname(appRoot);
  if (IS_WINDOWS) {
    // the Windows package is a .zip: unpack it with the zip library maniamap already has
    for (const [name, data] of Object.entries(unzipSync(readFileSync(tgz)))) {
      const to = normalize(join(parent, name));
      if (!to.startsWith(normalize(parent) + sep)) die(`refusing to unpack ${name} outside ${parent}`);
      if (name.endsWith('/')) { mkdirSync(to, { recursive: true }); continue; }
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, data);
    }
  } else if (spawnSync('tar', ['-xzf', tgz, '-C', parent], { stdio: 'inherit' }).status !== 0) die('could not unpack the update');
  const fresh = join(parent, `maniamap-${latest}`);
  const inst = installerCommand(fresh);
  const r = spawnSync(inst.cmd, inst.args, { stdio: 'inherit', cwd: fresh });
  if (r.status !== 0) die('the install step failed; see above');
  console.log(`installed maniamap ${latest} in ${fresh}. The old folder ${appRoot} can be deleted.`);
}

/** stop everything the server started, then exit (the app's Quit button) */
function quitEditor() {
  console.log('quit from the app');
  killTree(setupJob?.child);
  try { (currentJob?.job as { cancel?: () => void } | undefined)?.cancel?.(); } catch { /* gone */ }
  try { sepJob?.job?.cancel(); if (sepJob) rmSync(sepJob.work, { recursive: true, force: true }); } catch { /* gone */ }
  editorServer?.close();
  setTimeout(() => process.exit(0), 300).unref();
}

function writeChart(map: Beatmap, audioPath: string, out: string, stableArchive = false) {
  if (out.endsWith('.osz')) {
    writeFileSync(out, zipSync({
      [osuFileName(map)]: strToU8(writeOsu(map)),
      [basename(audioPath)]: [readFileSync(audioPath), { level: 0 }],
    }, stableArchive ? { mtime: new Date(1980, 0, 1) } : undefined));
  } else writeFileSync(out, writeOsu(map));
  console.log(`wrote ${out}`);
}

function runPython(python: string, args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { cwd, stdio: 'inherit', env: { ...process.env, PYTHONUNBUFFERED: '1', WANDB_MODE: 'disabled' } });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
    process.on('SIGINT', () => child.kill('SIGINT'));
  });
}

async function runLoraDataset(a: Args) {
  const inputs = a._.slice(1);
  const out = a.o as string;
  if (!inputs.length || !out) die('usage: maniamap lora-dataset <maps.osz | folders ...> -o DATASET_DIR');
  // --dry-run: collect, tag and gate the maps (and write the report) without the AI install
  const dry = !!a['dry-run'];
  const install = dry ? null : findAiInstall((a['ai-dir'] as string) || undefined);
  if (install && !install.available) die(install.problem!);
  const list = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
  const gate = gateFromArgs((k) => num(a, k));
  let scores: Map<string, ChartMetrics> | undefined;
  if (typeof a.scores === 'string') {
    if (!existsSync(a.scores)) die(`--scores: not found: ${a.scores}`);
    scores = new Map([...parseMetricsCsv(readFileSync(a.scores, 'utf8'))].map(([file, m]) => [chartKey(file), m]));
    console.log(`${scores.size} precomputed scores from ${a.scores}`);
  }
  if (gateActive(gate) && gate.minSync !== undefined && !hasFfmpeg()) die(`--min-sync needs ffmpeg to read each song: ${installHint('ffmpeg')}`);
  const decodeAudio = (bytes: Uint8Array, name: string) => {
    const work = mkdtempSync(join(tmpdir(), 'maniamap-gate-'));
    try {
      const p = join(work, basename(name));
      writeFileSync(p, bytes);
      return { pcm: decodeWithFfmpeg(p, 22050), rate: 22050 };
    } finally { rmSync(work, { recursive: true, force: true }); }
  };
  const decisions: QualityDecision[] = [];
  console.log(gateActive(gate) ? 'collecting osu!mania maps and checking their scores...' : 'collecting osu!mania maps...');
  const entries = buildDataset({
    inputs, out, keys: list('keys')?.map(Number), extraTags: list('tags'), autoTags: !a['no-auto-tags'],
    convertKeys: list('convert-keys')?.map(Number), lnPresets: list('ln-aug') as never,
    year: num(a, 'year', 2023), gate, scores, decodeAudio, decisions, log: (s) => console.log(s),
  });
  if (gateActive(gate)) {
    const kept = decisions.filter((d) => d.pass).length;
    console.log(`quality gate: kept ${kept} of ${decisions.length} charts (${decisions.filter((d) => d.scoredFrom === 'csv').length} scored from --scores); reasons in ${join(out, 'quality-report.csv')}`);
  }
  if (!entries.length) die(gateActive(gate) ? 'no chart passed the quality gate (see quality-report.csv)' : 'no usable osu!mania maps found (each needs its audio file and at least 32 notes)');
  const sets = new Set(entries.map((e) => e.BeatmapSetId)).size;
  if (dry || !install) { console.log(`${entries.length} maps from ${sets} songs collected in ${out} (dry run: no metadata.parquet)`); return; }
  console.log(`${entries.length} maps from ${sets} songs. Computing star ratings...`);
  const here = dirname(fileURLToPath(import.meta.url));
  const code = await runPython(install.python, [join(scriptsDir(here), 'lora', 'build_metadata.py'), out]);
  if (code !== 0) die('building metadata.parquet failed');
  if (entries.length < 20) console.log(`note: ${entries.length} maps is very little for a LoRA; 30-200 maps of one style work better.`);
  console.log(`dataset ready: ${out}\nnext: maniamap lora-train ${out} --name my-style`);
}

async function runLoraTrain(dataset: string, a: Args) {
  if (!dataset || !existsSync(join(dataset, 'metadata.parquet'))) die('usage: maniamap lora-train DATASET_DIR --name NAME  (make DATASET_DIR with lora-dataset)');
  const name = a.name as string;
  if (!name || !/^[\w.-]+$/.test(name)) die('--name is required (letters, digits, . _ -)');
  const install = findAiInstall((a['ai-dir'] as string) || undefined);
  if (!install.available) die(install.problem!);
  const here = dirname(fileURLToPath(import.meta.url));
  const out = join(loraStoreDir(), name);
  // presets: cpu = small memory (batch 1) and lighter training; gpu = Mapperatorinator-like defaults
  const hasGpu = spawnSync('nvidia-smi', ['-L'], { stdio: 'ignore' }).status === 0;
  const preset = (a.preset as string) ?? (a.device === 'cpu' || !hasGpu ? 'cpu' : 'gpu');
  if (!['cpu', 'gpu'].includes(preset)) die('--preset must be cpu or gpu');
  if (preset === 'cpu' && !a.preset && !a.device) console.log('no NVIDIA GPU found: using --preset cpu (or train for free on a cloud GPU: maniamap lora-notebook)');
  const P = preset === 'cpu'
    ? { steps: 300, batch: 1, 'grad-acc': 4, rank: 16, device: 'cpu' }
    : { steps: 300, batch: 4, 'grad-acc': 8, rank: 64, device: 'gpu' };
  const v = (k: keyof typeof P) => (typeof a[k] === 'string' ? (a[k] as string) : String(P[k]));
  const args = [join(scriptsDir(here), 'lora', 'train_lora.py'), '--mai-dir', install.dir, '--dataset', dataset, '--out', out,
    '--steps', v('steps'), '--batch', v('batch'), '--grad-acc', v('grad-acc'), '--rank', v('rank'), '--device', v('device')];
  for (const k of ['lr', 'workers', 'save-every', 'precision']) if (typeof a[k] === 'string') args.push(`--${k}`, a[k] as string);
  if (a.resume) args.push('--resume');
  if (a.compile) args.push('--compile');
  if (v('device') === 'cpu') {
    // measured: about 21 s per training window (batch 1) on 4 cores; scale by core count
    const windows = Number(v('steps')) * Number(v('grad-acc')) * Number(v('batch'));
    const hours = (windows * 21 * (4 / Math.max(1, cpus().length))) / 3600;
    console.log(`CPU training: ${windows} windows, roughly ${hours < 1 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)} h`} on ${cpus().length} cores (rough estimate).`);
    console.log(`A usable LoRA is saved every ${typeof a['save-every'] === 'string' ? a['save-every'] : 25} steps; Ctrl+C keeps the latest one, --resume continues later.`);
    if (totalmem() < 12e9) console.log(`warning: ${(totalmem() / 1e9).toFixed(0)} GB RAM; training needs about 10 GB. Close other programs, or use: maniamap lora-notebook`);
    if (Number(v('batch')) > 1) console.log('warning: batch > 1 on CPU needs a lot of RAM (batch 4 did not fit in 15 GB)');
  }
  console.log(`training LoRA "${name}" (Ctrl+C to stop)...`);
  const code = await runPython(install.python, args, install.dir);
  if (code === 130) {
    console.log(`\nstopped. The latest checkpoint is saved as LoRA "${name}" (usable now);`);
    console.log(`continue training with: maniamap lora-train ${dataset} --name ${name} --resume  (same options)`);
    process.exit(130);
  }
  if (code !== 0) die(`training failed (exit ${code})`);
  console.log(`\nuse it with: maniamap ai song.mp3 --keys K --lora ${name}`);
}

/** a style asked for on the command line: style tags, or patterns forced in --advanced */
function styleAsked(a: Args): boolean {
  if (typeof a.tags === 'string' && a.tags.trim()) return true;
  if (typeof a.advanced !== 'string') return false;
  try { const src = a.advanced.trim().startsWith('{') ? a.advanced : readFileSync(a.advanced, 'utf8'); return JSON.parse(src)?.patterns?.force === true; } catch { return false; }
}

/** --mapper auto | name | id -> a mapper id the model knows */
function resolveMapperArg(v: unknown, keys: number, officialStars: number): number | undefined {
  if (v === undefined || v === false) return undefined;
  if (v === true || v === 'auto') {
    const best = referenceMappers(keys, officialStars)[0];
    if (!best) { console.warn(`no reference mapper known for ${keys}K around ${officialStars.toFixed(1)} stars; generating without one`); return undefined; }
    return best.id;
  }
  if (/^\d+$/.test(String(v))) return Number(v);
  const m = MAPPERS.find((x) => x.name?.toLowerCase() === String(v).toLowerCase());
  if (!m) die(`mapper "${v}" is not known to the model (see: maniamap ai-mappers)`);
  return m!.id;
}

async function runAi(input: string, a: Args) {
  const keys = num(a, 'keys');
  if (!keys) die('--keys N is required (1..18)');
  if (!input || !existsSync(input)) die('missing audio file');
  const mode = a.select === true ? 'select' : undefined;
  if (a.critic !== undefined && (a.critic !== 'v32' || !mode)) die('--critic v32 requires --select');
  if (a['shape-distance'] && !mode) die('--shape-distance requires --select');
  if (mode && a.mix === true) die('--mix requires ranked or shape=weight entries');
  const rankedMix = a.mix === 'ranked';
  const shapeDistance = mode && (a['shape-distance'] === true || rankedMix) ? true : undefined;
  const shapeMix = mode && typeof a.mix === 'string' && !rankedMix ? parseMix(a.mix) : undefined;
  const criticAbort = a.critic === 'v32' ? new AbortController() : undefined;
  const criticScript = fileURLToPath(new URL('../scripts/rerank/v32_score.py', import.meta.url));
  if (criticAbort && !existsSync(criticScript)) die('V32 critic script is missing from the maniamap installation.');
  const requestedCandidates = mode ? (a.candidates === true ? NaN : num(a, 'candidates', 1)!) : undefined;
  const selectFitTol = mode ? num(a, 'tol') ?? num(a, 'tolerance') ?? 0.25 : 0.25;
  let songAnalysis: ReturnType<typeof audioAnalysis> | null = null;
  const analyzeSong = () => songAnalysis === null ? (songAnalysis = audioAnalysis(input)) : songAnalysis;
  const log = (line: string) => console.log(line);
  const install = findAiInstall((a['ai-dir'] as string) || undefined);
  if (!install.available) die(install.problem!);
  const criticFor = (opts: AiOptions, range?: { lo: number; hi: number }) => criticAbort
    ? (texts: string[]) => scoreV32Candidates(texts, opts, install, { range, signal: criticAbort.signal, script: criticScript })
    : undefined;
  const stop = (job?: AiJob) => {
    if (!criticAbort) { job?.cancel(); process.exit(130); }
    criticAbort.abort();
    if (job?.child.exitCode === null && job.child.signalCode === null) job.cancel();
  };
  const failGeneration = (error: Error): never => {
    if (criticAbort?.signal.aborted) process.exit(130);
    return die(error.message);
  };
  const list = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
  const msdStar = num(a, 'msd') !== undefined ? msdToRebirth(num(a, 'msd')!) : undefined;
  const reqRebirth = msdStar ?? num(a, 'stars', 3.5)!;
  const opts: AiOptions = {
    audioPath: input, keys,
    stars: num(a, 'model-stars') ?? rebirthToOfficial(reqRebirth, num(a, 'ln', 0.1)), holdNoteRatio: num(a, 'ln', 0.1), scrollSpeedRatio: num(a, 'sv', 0),
    descriptors: list('tags'), negativeDescriptors: list('avoid'), year: num(a, 'year', 2023),
    // cfg_scale is resolved from the tags actually sent, right before the model runs (resolveCfgScale)
    cfgScale: 1, seed: num(a, 'seed'),
    startTime: num(a, 'start'), endTime: num(a, 'end'), device: (a.device as string) ?? 'auto',
    loraPath: a.lora === 'none' ? undefined : typeof a.lora === 'string' ? resolveLora(a.lora)
      : (() => { const d = defaultLora(keys, listLoras().map((l) => l.name)); return d ? resolveLora(d) : undefined; })(),
    model: a.model === 'mini' || a.model === 'v32-mini' ? 'v32-mini' : a.model === 'v32' ? 'v32' : aiDefaultsFor(keys).model,
    // --mapper auto picks a mapper by keys and stars only; with style tags or forced patterns asked
    // for, that mapper's own style would override them, so the default then is no mapper
    mapperId: resolveMapperArg(a.mapper === 'none' ? undefined : a.mapper ?? (aiDefaultsFor(keys).mapper === 'auto' && !styleAsked(a) ? 'auto' : undefined), keys, num(a, 'model-stars') ?? rebirthToOfficial(reqRebirth, num(a, 'ln', 0.1))),
    title: (a.title as string) ?? basename(input, extname(input)), artist: a.artist as string,
    lookback: num(a, 'lookback'), lookahead: num(a, 'lookahead'),
    temperature: num(a, 'temp'), topP: num(a, 'top-p'), timeshiftBias: num(a, 'timeshift-bias'),
  };
  let aiAudioProfile: AudioProfile | undefined;
  let aiBpm = 140;
  if (typeof a.timing === 'string') {
    // only the red lines of that map, in a complete file (the AI rejects files with missing fields)
    const reds = loadMap(a.timing).timingPoints.filter((p) => p.uninherited && p.beatLength > 0);
    if (!reds.length) die(`${a.timing} has no timing (red lines)`);
    aiBpm = 60000 / reds[0].beatLength;
    const tm = createBeatmap({ keys, bpm: aiBpm, offset: reds[0].time, audioFilename: basename(input), title: opts.title });
    tm.timingPoints = reds.map((p) => ({ ...p }));
    opts.timingOsuText = writeOsu(tm);
    console.log(`using the timing of ${a.timing} (${reds.length} red line${reds.length === 1 ? '' : 's'})`);
    if (a['fit-ceiling'] || !a['no-ceiling-trim']) {
      const pcm = decodeWithFfmpeg(input, 22050);
      aiAudioProfile = analyzeAudioProfile(pcm, 22050, { bpm: aiBpm, offset: reds[0].time });
    }
  } else if (!a['ai-timing']) {
    // detecting the BPM here is much faster than letting the model generate timing
    const sr = 22050;
    const pcm = decodeWithFfmpeg(input, sr);
    const lines = detectTiming(analyze(pcm, sr));
    const bpm = Math.round(60000 / lines[0].beatLength * 100) / 100, beat = lines[0].beatLength;
    const offset = ((lines[0].time % beat) + beat) % beat;
    aiBpm = bpm;
    aiAudioProfile = analyzeAudioProfile(pcm, sr, { bpm, offset });
    const tm = createBeatmap({ keys, bpm, offset, audioFilename: basename(input), title: opts.title });
    if (lines.length > 1) {
      tm.timingPoints = toTimingPoints(lines);
      console.log(`detected ${lines.length} tempo sections: ${lines.map((l) => `${(60000 / l.beatLength).toFixed(1)} BPM at ${(l.time / 1000).toFixed(1)} s`).join(', ')} (use --timing map.osu or --ai-timing to change)`);
    } else console.log(`detected ${bpm} BPM, offset ${Math.round(offset)} ms (use --timing map.osu or --ai-timing to change)`);
    opts.timingOsuText = writeOsu(tm);
  }
  let target = num(a, 'model-stars') !== undefined ? officialToRebirth(opts.stars!, opts.holdNoteRatio ?? 0.1) : reqRebirth;
  if (aiAudioProfile) {
    const sc = estimateSongCeiling(aiAudioProfile, aiBpm, keys);
    console.log(`song ceiling: ${sc.genre} · natural max ≤ ${sc.recommendedMaxSr.toFixed(2)}★ XXY (${sc.recommendedMaxMsd.toFixed(1)} MSD) · ${sc.recommendedStyle}`);
    console.log(`section arc:  ${sc.arcSummary}`);
    if (a['fit-ceiling'] && !a['allow-overmap'] && target > sc.recommendedMaxSr) {
      console.log(`  --fit-ceiling: clamping target ${target.toFixed(2)}★ -> ${sc.recommendedMaxSr.toFixed(2)}★ to avoid over-stuffing`);
      target = sc.recommendedMaxSr;
      if (num(a, 'model-stars') === undefined) opts.stars = rebirthToOfficial(target, opts.holdNoteRatio ?? 0.1);
    }
  }
  // Optional reference chart (--ref map.osu|.osz) to borrow stars, tags & strict NPS/chord constraints
  const cliConstraints: SectionConstraints = {};
  if (typeof a.ref === 'string' && existsSync(a.ref)) {
    const refOsu = a.ref.endsWith('.osz')
      ? (() => {
          const files = unzipSync(readFileSync(a.ref as string));
          const k = Object.keys(files).find((n) => n.endsWith('.osu'));
          return k ? strFromU8(files[k]) : die(`no .osu inside ${a.ref}`);
        })()
      : readFileSync(a.ref, 'utf8');
    const refProf = analyzeReferenceChart(refOsu);
    const derived = settingsFromReference(refProf, keys);
    console.log(`reference chart: ${refProf.label} · avg ${refProf.avgNps} / peak ${refProf.peakNps} NPS · LN ${Math.round(refProf.lnRatio * 100)}% · max chord ${refProf.maxChord}`);
    if (a.stars === undefined && a.msd === undefined) {
      target = derived.stars;
      opts.stars = rebirthToOfficial(target, derived.constraints.lnRatio ?? opts.holdNoteRatio ?? 0.1);
    }
    if (!opts.descriptors?.length && derived.tags.length) {
      opts.descriptors = derived.tags;
    }
    if (a.ln === undefined && derived.constraints.lnRatio !== undefined) opts.holdNoteRatio = derived.constraints.lnRatio;
    if (!opts.mapperId && derived.mapperId) opts.mapperId = derived.mapperId;
    Object.assign(cliConstraints, derived.constraints);
  }
  if (num(a, 'min-nps') !== undefined) cliConstraints.minNps = num(a, 'min-nps');
  if (num(a, 'max-nps') !== undefined) cliConstraints.maxNps = num(a, 'max-nps');
  if (num(a, 'min-chord') !== undefined) cliConstraints.minChord = num(a, 'min-chord');
  if (num(a, 'max-chord') !== undefined) cliConstraints.maxChord = num(a, 'max-chord');

  // Part-by-part CLI generation: --sections auto | "0:00-0:30@4.0:stream,..." | --sections-file plan.json
  if (typeof a.sections === 'string' || typeof a['sections-file'] === 'string') {
    const audioData = advancedAudio(input);
    const durMs = aiAudioProfile?.durationMs ?? (audioData ? (audioData.mono.length / audioData.rate) * 1000 : 120000);
    const cues = audioData ? extractCues(audioData.mono, audioData.rate, { left: audioData.left, right: audioData.right, beatMs: 60000 / aiBpm }) : null;
    let plan: SectionSpec[];
    if (typeof a['sections-file'] === 'string') {
      plan = JSON.parse(readFileSync(a['sections-file'], 'utf8')) as SectionSpec[];
    } else if (a.sections === 'auto') {
      plan = planSections({
        durationMs: durMs, bpm: aiBpm, keys, baseStars: target,
        audioProfile: aiAudioProfile, breaks: cues?.breaks, respectCeiling: !a['allow-overmap'],
      });
    } else {
      plan = parseSectionsArg(a.sections as string, target, durMs);
    }
    const regenIdx = num(a, 'regen-section');
    const baseMap = typeof a.base === 'string' && existsSync(a.base)
      ? loadMap(a.base)
      : opts.timingOsuText ? parseOsu(opts.timingOsuText) : createBeatmap({ keys, bpm: aiBpm, offset: 0, title: opts.title, artist: opts.artist, audioFilename: basename(input) });
    const toRun = (regenIdx !== undefined ? [plan[regenIdx - 1]].filter(Boolean) : plan.filter((s) => s.enabled !== false))
      .map((s) => ({ ...s, constraints: Object.keys(cliConstraints).length || s.constraints ? { ...cliConstraints, ...(s.constraints ?? {}) } : undefined }));
    if (!toRun.length) die('no sections selected to generate');
    console.log(`part-by-part AI generation: ${toRun.length} of ${plan.length} section(s)`);
    const resolved = resolveGenerationParams({
      engine: 'ai', keys, stars: target, tolerance: num(a, 'tol') ?? num(a, 'tolerance') ?? 0.15, respectCeiling: !a['allow-overmap'],
      ceiling: aiAudioProfile ? estimateSongCeiling(aiAudioProfile, aiBpm, keys) : null,
      tags: opts.descriptors ?? [], avoid: opts.negativeDescriptors ?? [], sections: toRun, sectionsInheritTags: true,
    });
    for (const iss of resolved.issues) console.log(`  ${formatIssue(iss)}`);
    const accent = combineAccents(accentFromCues(cues?.cues), accentFromProfile(aiAudioProfile));
    const slices = new Map<string, Beatmap>();
    let job: AiJob | undefined;
    process.on('SIGINT', () => stop(job));
    for (let i = 0; i < toRun.length; i++) {
      const sec = toRun[i];
      console.log(`  [${i + 1}/${toRun.length}] ${sec.name} (${fmtSectionTime(sec.t0)}–${fmtSectionTime(sec.t1)}, ${sec.pattern}, ★${sec.stars.toFixed(2)})`);
      if (sec.isBreak || sec.pattern === 'break') {
        const empty = cloneBeatmap(baseMap); empty.notes = [];
        slices.set(sec.id, empty);
        continue;
      }
      const rs = resolved.sections[i];
      const win = sectionInferenceWindow(sec.t0, sec.t1, durMs);
      const secOpts: AiOptions = {
        ...opts,
        stars: modelStars(keys, rebirthToOfficial(rs.stars, rs.lnRatio), !!opts.mapperId),
        holdNoteRatio: rs.lnRatio,
        descriptors: rs.tags.length ? rs.tags : undefined,
        negativeDescriptors: rs.avoid.length ? rs.avoid : undefined,
        startTime: win.start,
        endTime: win.end,
      };
      const cfgR = resolveCfgScale({ positive: secOpts.descriptors, negative: secOpts.negativeDescriptors, requested: num(a, 'cfg') });
      secOpts.cfgScale = cfgR.cfg;
      for (const iss of cfgR.issues) console.log(`    ${formatIssue(iss)}`);
      const range = { lo: sec.t0, hi: sec.t1 };
      const { best: post } = await aiBestOf(requestedCandidates ?? 1, secOpts, rs.stars, {
        start: (o) => { job = runMapperatorinator(o, () => {}, install); return job; },
        post: (text) => {
          const p = postprocessAiMap(text, {
            keys, stars: +rs.stars.toFixed(1), audioFilename: basename(input), title: opts.title, artist: opts.artist,
            requestedTags: secOpts.descriptors, audioProfile: aiAudioProfile, bpm: aiBpm,
            respectCeiling: !a['allow-overmap'], range, mode, varyLoops: !a['keep-loops'], sameAudioCounts: !!a['same-audio-counts'], seed: opts.seed,
          });
          if (!mode) p.map = keepRange(p.map, sec.t0, sec.t1);
          return p;
        },
        mode, log: mode ? log : undefined, analyze: mode ? analyzeSong : () => audioAnalysis(input),
        critic: criticFor(secOpts, range),
        shapeDistance, shapeMix: rankedMix ? undefined : shapeMix ?? sec.advanced?.patterns?.mix,
        audioProfile: mode ? aiAudioProfile : undefined, range: mode ? range : undefined,
      }).catch(failGeneration);
      if (mode) logSelectedStars(post.map, rs.stars, log);
      let secMap = post.map;
      if (mode && a.fit === true) secMap = fitSelectedCandidate(secMap, rs.stars, {
        tolerance: selectFitTol, seed: secOpts.seed, profile: aiAudioProfile, analysis: analyzeSong, range, log,
      }).map;
      const explicitConstraints = typeof a['sections-file'] === 'string' ? sec.constraints : cliConstraints;
      if (!mode || explicitConstraints && Object.keys(explicitConstraints).length) {
        if (mode) log('select: applying explicit section constraints');
        const constraints = mode ? Object.fromEntries(Object.entries(rs.constraints ?? {}).filter(([k]) => k in (explicitConstraints ?? {}))) : rs.constraints;
        secMap = enforceSectionConstraints(secMap, { ...sec, pattern: rs.pattern, stars: rs.stars }, constraints, { accent }).map;
      }
      if (sec.applyReferenceFlow === true) {
        if (mode) log('select: applying explicit reference flow');
        secMap = applySectionReferenceFlow(secMap, sec);
      }
      slices.set(sec.id, secMap);
      const got = measureSection(secMap, sec.t0, sec.t1);
      console.log(`      target ★${rs.stars.toFixed(2)} -> ★${got.stars.toFixed(2)} · ${got.nps} NPS · LN ${Math.round(got.lnShare * 100)}% · chords ≤${got.maxChord}`);
    }
    const stitched = stitchSections(baseMap, slices, plan, { keepBaseOutsideSections: regenIdx !== undefined, preserveNotes: !!mode });
    if (regenIdx === undefined && !mode) stitched.map = harmonizeRecurringSections(stitched.map, plan).map;
    console.log(`stitched ${plan.length} sections: ${stitched.map.notes.length} notes, ${starRating(stitched.map).stars.toFixed(2)}★ (seam trims: ${stitched.seamFixes.lnsTrimmed} LNs, ${stitched.seamFixes.overlapsRemoved} overlaps, ${stitched.seamFixes.seamJacksMoved} seam jacks)`);
    printInfo(stitched.map);
    printFeel(stitched.map);
    writeChart(stitched.map, input, (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${keys}k-sections.osz`), !!mode);
    return;
  }
  if (num(a, 'model-stars') === undefined) opts.stars = modelStars(keys, opts.stars!, !!opts.mapperId);
  console.log(`running Mapperatorinator ${opts.model === 'v32-mini' ? 'V32-mini' : 'V32'} mania model (${keys}K, target ${target.toFixed(2)} stars = model difficulty ${opts.stars!.toFixed(2)} osu!${opts.mapperId ? `, style of mapper ${mapperName(opts.mapperId)}` : ''}${opts.loraPath ? `, LoRA ${basename(opts.loraPath)}` : ''}${opts.descriptors ? `, ${opts.descriptors.join(', ')}` : ''})... the first run downloads the model (~0.9 GB)`);
  let last = 0;
  let job: AiJob | undefined;
  const onLine = (line: string) => {
    // keep the terminal readable: show progress bars at most once per second
    const now = Date.now();
    if (/\d+%\|/.test(line)) { if (now - last > 1000) { last = now; process.stdout.write(`\r  ${line.slice(0, 110).padEnd(110)}`); } return; }
    if (/error|warn|saved|Using|seed|LoRA|Model loaded/i.test(line)) console.log(`\n  ${line.slice(0, 160)}`);
  };
  process.on('SIGINT', () => stop(job));
  const candidates = requestedCandidates ?? Math.max(1, Math.round(num(a, 'candidates', 1)!));
  if (!mode && candidates > 1) console.log(`best of ${candidates}: the model runs ${candidates} times and the chart with the best quality score is kept`);
  let advRaw: unknown;
  if (typeof a.advanced === 'string') {
    const src = a.advanced.trim().startsWith('{') ? a.advanced : existsSync(a.advanced) ? readFileSync(a.advanced, 'utf8') : die(`--advanced: not found: ${a.advanced}`);
    try { advRaw = JSON.parse(src as string); } catch (e) { die(`--advanced: not valid JSON (${(e as Error).message})`); }
  }
  const advancedMix = (advRaw as { patterns?: { mix?: Partial<ShapeMix> } } | undefined)?.patterns?.mix;
  const range = opts.startTime !== undefined || opts.endTime !== undefined ? { lo: opts.startTime ?? 0, hi: opts.endTime ?? Infinity } : undefined;
  const adv = advancedSession(advRaw, {
    audio: () => advancedAudio(input), sections: aiAudioProfile?.sections, stars: target, log: (l) => console.log(l),
    range,
  });
  {
    const resolvedCli = resolveGenerationParams({
      engine: 'ai', keys, stars: target, tolerance: num(a, 'tol') ?? num(a, 'tolerance') ?? 0.25,
      respectCeiling: !a['allow-overmap'], ceiling: a['fit-ceiling'] && aiAudioProfile ? estimateSongCeiling(aiAudioProfile, aiBpm, keys) : null,
      tags: opts.descriptors ?? [], avoid: opts.negativeDescriptors ?? [], advanced: normalizeAdvanced(advRaw),
    });
    opts.descriptors = resolvedCli.tags.length ? resolvedCli.tags : undefined;
    opts.negativeDescriptors = resolvedCli.avoid.length ? resolvedCli.avoid : undefined;
    for (const iss of resolvedCli.issues) console.log(formatIssue(iss));
  }
  adv.patch(opts);
  {
    const cfgR = resolveCfgScale({ positive: opts.descriptors, negative: opts.negativeDescriptors, requested: adv.settings.model.cfgScale ?? num(a, 'cfg') });
    opts.cfgScale = cfgR.cfg;
    for (const iss of cfgR.issues) console.log(formatIssue(iss));
    console.log(`cfg_scale ${opts.cfgScale} (${opts.descriptors?.length ?? 0} asked-for, ${opts.negativeDescriptors?.length ?? 0} avoided tags)`);
  }
  const { best: post, scores, picked, all } = await aiBestOf(candidates, opts, target, {
    start: (o) => { job = runMapperatorinator(o, onLine, install); return job; },
    post: (text) => postprocessAiMap(text, {
      keys, stars: +target.toFixed(1), audioFilename: basename(input), title: opts.title, artist: opts.artist,
      requestedTags: opts.descriptors, alignMotifs: !a['no-align-motifs'], varyLoops: !a['keep-loops'], sameAudioCounts: !!a['same-audio-counts'], seed: opts.seed,
      audioProfile: a['no-ceiling-trim'] || a['allow-overmap'] ? undefined : aiAudioProfile,
      bpm: aiBpm,
      respectCeiling: !a['allow-overmap'] && !!a['fit-ceiling'],
      mode, range: mode ? range : undefined,
    }),
    mode,
    critic: criticFor(opts, range),
    shapeDistance, shapeMix: rankedMix ? undefined : shapeMix ?? advancedMix,
    log: mode ? log : (l) => { if (/quality|score/.test(l)) console.log(`\n${l}`); }, analyze: mode ? analyzeSong : () => audioAnalysis(input),
    extraScore: adv.active ? (p) => adv.extraScore(p.map) : undefined,
    audioProfile: aiAudioProfile, range: mode ? range : undefined,
  }).catch(failGeneration);
  console.log('');
  if (mode) logSelectedStars(post.map, target, log);
  // Advanced Settings: section-wise pick and forced patterns first, so the star fit sees them
  post.map = adv.shape(post.map, all.map((p) => p.map));
  if (scores.length) console.log(`kept candidate ${picked + 1} of ${scores.length} (score ${scores.map((q) => q.toFixed(2)).join(', ')})`);
  if (post.removedOverlaps) console.log(`removed ${post.removedOverlaps} overlapping notes`);
  const postNotes = [
    post.fastJacksMoved ? `${post.fastJacksMoved} stream jacks re-homed` : '',
    post.trimmedOvermapNotes ? `${post.trimmedOvermapNotes} quiet/bloat notes trimmed (anti-overmap)` : '',
    post.lnReleasesAligned ? `${post.lnReleasesAligned} LN tail staggers aligned` : '',
    post.motifBarsReused ? `${post.motifBarsReused} repeating bars motif-unified` : '',
    post.loopBarsVaried ? `${post.loopBarsVaried} looping bars varied` : '',
  ].filter(Boolean);
  if (postNotes.length) console.log(`post-process: ${postNotes.join(' · ')}`);
  const got = starRating(post.map).stars;
  console.log(`AI result: ${got.toFixed(2)} stars (target ${target.toFixed(2)})`);
  const cliFitTol = Math.max(0.20, num(a, 'tol') ?? num(a, 'tolerance') ?? 0.25);
  if (mode && a.fit === true) {
    post.map = fitSelectedCandidate(post.map, target, {
      tolerance: selectFitTol, seed: opts.seed, profile: aiAudioProfile, analysis: analyzeSong, range, log,
    }).map;
  } else if (!mode && a.fit && !range && Math.abs(got - target) > cliFitTol) {
    const analysis = audioAnalysis(input);
    const f = guardedFitDifficulty(post.map, target, {
      tolerance: cliFitTol, startStars: got, seed: num(a, 'seed'),
      loudness: analysis ? loudnessForMap(analysis, post.map) : undefined,
      audio: { analysis, profile: aiAudioProfile },
    });
    console.log(`  --fit: ${f.stars.toFixed(2)} stars (aimed at ${f.aim.toFixed(2)}, the near edge of ±${cliFitTol})${f.removed ? ` (removed ${f.removed} notes)` : ''}${f.added ? ` (added ${f.added} notes)` : ''}${f.partial ? ' — limited so most of the model\'s rhythm stays' : f.reached ? '' : ' — closest clean result'}`);
    post.map = f.map;
  }
  // Advanced Settings' edits have the last word (after the star fit, so it does not undo them)
  const fin = adv.refine(post.map);
  if (fin) {
    post.map = fin.map;
    const r = fin.report, parts = (x: typeof r.before) => Object.entries(x.parts).filter(([k]) => x.weights[k as keyof typeof x.weights] > 0).map(([k, v]) => `${k} ${v}`).join(', ');
    console.log(`advanced settings: score ${r.before.total} -> ${r.after.total} (${parts(r.after)})`);
    const done = Object.entries(r.refine).filter(([k, v]) => k !== 'rejected' && v).map(([k, v]) => `${k} ${v}`);
    if (done.length) console.log(`  refined: ${done.join(', ')}`);
    for (const x of r.refine.rejected) console.log(`  kept as generated (harder to play otherwise): ${x}`);
    if (r.sections) console.log(`  sections from candidates: ${r.sections.map((x) => x.candidate + 1).join(' ')}`);
  }
  if (Object.keys(cliConstraints).length > 0) {
    if (mode) log('select: applying explicit section constraints');
    const rLo = opts.startTime ?? 0;
    const rHi = opts.endTime ?? (aiAudioProfile?.durationMs ?? 1e9);
    const enforced = enforceSectionConstraints(post.map, { t0: rLo, t1: rHi, stars: target }, cliConstraints, { accent: accentFromProfile(aiAudioProfile) });
    post.map = enforced.map;
    const er = enforced.report;
    console.log(`strict constraints: +${er.notesAddedForMinNps} min-NPS, -${er.notesTrimmedForMaxNps} max-NPS, -${er.chordNotesTrimmed}/+${er.chordNotesAdded} chords, ${er.jacksMoved} jacks moved`);
  }
  printInfo(post.map);
  printFeel(post.map);
  const r = classifyPatterns(post.map);
  console.log(`\npatterns: ${r.category} — ${summarize(r, 4)}`);
  // checked on the final chart: forced patterns, the star fit and the edits all change it
  for (const c of checkStyle(post.map, opts.descriptors)) console.log(`  requested ${c.tag.padEnd(22)} ${c.matched ? 'found' : 'NOT found'}${c.score !== undefined ? ` (score ${c.score.toFixed(2)})` : ''}${!c.matched && c.judgedOn === 'rhythm' ? ' — judged on rhythm variety, which forced patterns keep from the AI' : ''}`);
  writeChart(post.map, input, (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${keys}k-ai.osz`), !!mode);
}

/** MuG Diffusion (4K): the runner script that ships with maniamap */
/** maniamap automap --engine sound: notes from the song's own sounds (sounddriven.ts) */
async function runSoundCli(input: string, keys: number, a: Args) {
  const stars = num(a, 'stars') ?? 3.5;
  console.log('engine: sound-driven (notes at the song\'s own attack times; lanes follow the sound)');
  console.log('decoding audio...');
  const sr = 22050;
  const st = decodeStereoWithFfmpeg(input, sr);
  const mono0 = st ? null : decodeWithFfmpeg(input, sr);
  const [L, R] = st ?? [mono0!, mono0!];
  const mono = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) mono[i] = (L[i] + R[i]) / 2;
  const timing = typeof a.timing === 'string' ? loadMap(a.timing).timingPoints.filter((p) => p.uninherited) : detectTiming(analyze(mono, sr));
  const soundBpm = timing[0]?.beatLength ? 60000 / timing[0].beatLength : 140;
  const soundProfile = a['fit-ceiling'] ? analyzeAudioProfile(mono, sr, { left: L, right: R, bpm: soundBpm, offset: timing[0]?.time ?? 0 }) : undefined;
  if (soundProfile) {
    const sc = estimateSongCeiling(soundProfile, soundBpm, keys);
    console.log(`song ceiling: ${sc.genre} · natural max ≤ ${sc.recommendedMaxSr.toFixed(2)}★ XXY (${sc.recommendedMaxMsd.toFixed(1)} MSD) · ${sc.arcSummary}`);
  }
  const opts = {
    keys, stars, holds: num(a, 'holds') ?? 0.5, timing,
    audioProfile: soundProfile, respectCeiling: !!a['fit-ceiling'],
    metadata: { title: (a.title as string) ?? basename(input, extname(input)), artist: a.artist as string, creator: (a.creator as string) ?? 'maniamap', version: `Sound-driven ${keys}K ${stars}`, audioFilename: basename(input) },
  };
  const out = (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${keys}k.sound.osz`);
  if (a.instruments) {
    const install = findSeparationInstall();
    const work = install.available ? mkdtempSync(join(tmpdir(), 'maniamap-instruments-')) : null;
    try {
      console.log(work ? 'Separating and analysing six instrument stems...' : 'Estimating instruments from the mix (guesses).');
      const files = work ? (await runSeparation(input, work, sepRunner(), { parts: 'instruments' }, undefined, install).done).files : null;
      const music = buildMusicMap(files ? INSTRUMENT_PARTS.map((name) => ({
        instrument: instrumentName(name), pcm: decodeWithFfmpeg(files[name], sr), rate: sr, source: 'separated',
      })) : [{ instrument: 'other', pcm: mono, rate: sr, left: L, right: R, source: 'mix-guess' }]);
      const r = generateFromMusic(music, opts);
      writeChart(r.map, input, out);
      console.log(`${r.stars} stars, ${r.report.notes} notes from ${r.report.chosen} of ${r.report.events} musical events (${r.report.holds} holds).`);
      printFeel(r.map);
      console.log(`wrote ${out}`);
      return;
    } finally { if (work) rmSync(work, { recursive: true, force: true }); }
  }
  console.log('finding attacks...');
  const atk = detectAttacks(mono, sr, { left: L, right: R, sensitivity: num(a, 'sensitivity') ?? 0.5, detect: 'both', timeFrom: 'band', timePoint: 'slope' });
  console.log(`${atk.length} sounds; searching for ${stars} stars...`);
  const r = generateSoundDriven(atk, opts);
  writeChart(r.map, input, out);
  const d = r.report;
  console.log(`${r.stars} stars, ${r.map.notes.length} notes from ${d.chosen} of ${d.sounds} sounds (${d.chords} chords, ${d.holds} holds); direction kept on ${d.directionKept} of ${d.directionSteps} steps; ${d.moved} moved and ${d.dropped} left out for playability`);
  printFeel(r.map);
  console.log(`wrote ${out}`);
}

function sepRunner(): string {
  return join(scriptsDir(dirname(fileURLToPath(import.meta.url))), 'sep', 'separate.py');
}

function mugRunner(): string {
  return join(scriptsDir(dirname(fileURLToPath(import.meta.url))), 'mug', 'mug_generate.py');
}

async function runMugCli(input: string, a: Args) {
  if (!input || !existsSync(input)) die('missing audio file');
  if ((num(a, 'keys') ?? 4) !== 4) die('MuG Diffusion maps 4K only (use the AI or rules engine for other key counts)');
  const install = findMugInstall((a['mug-dir'] as string) || undefined);
  if (!install.available) die(install.problem!);
  const target = num(a, 'stars', 3.5)!;
  const ln = num(a, 'ln', a.style === 'ln' ? 0.5 : 0.05)!;
  let bpm: number | undefined, offset: number | undefined;
  if (typeof a.timing === 'string') {
    const red = loadMap(a.timing).timingPoints.find((p) => p.uninherited);
    if (red) { bpm = 60000 / red.beatLength; offset = red.time; console.log(`using the timing of ${a.timing}`); }
  } else {
    const t = estimateTempo(analyze(decodeWithFfmpeg(input, 22050), 22050));
    const beat = 60000 / t.bpm;
    bpm = t.bpm; offset = ((t.offset % beat) + beat) % beat;
    console.log(`detected ${t.bpm} BPM, offset ${Math.round(offset)} ms (use --timing map.osu to change)`);
  }
  const title = (a.title as string) ?? basename(input, extname(input));
  const opts: MugOptions = {
    audioPath: input, audioName: basename(input), stars: rebirthToOfficial(target, ln), lnRatio: ln,
    patterns: mugPatternsForStyle(a.style as string), count: 1, steps: num(a, 'steps', 50), cfg: num(a, 'cfg', 5), seed: num(a, 'seed'),
    bpm, offset, title, artist: a.artist as string,
  };
  console.log(`running MuG Diffusion (4K, target ${target.toFixed(2)} stars = ${opts.stars.toFixed(2)} osu!${opts.patterns ? `, more ${Object.keys(opts.patterns).join(', ')}` : ''}, ${opts.steps} steps)`);
  console.log('note: MuG Diffusion weights and the charts they create are non-commercial');
  let last = 0;
  const job = runMug(opts, mugRunner(), (line) => {
    const now = Date.now();
    if (/\d+%\|/.test(line)) { if (now - last > 1000) { last = now; process.stdout.write(`\r  ${line.slice(-90).padEnd(90)}`); } return; }
    if (/model loaded|prompt|first run|error|Error/i.test(line)) console.log(`\n  ${line.slice(0, 160)}`);
  }, install);
  process.on('SIGINT', () => { job.cancel(); process.exit(130); });
  const res = await job.done.catch((e: Error) => die(e.message));
  console.log('');
  const post = postprocessAiMap(res.osuTexts[0], { keys: 4, stars: +target.toFixed(1), audioFilename: basename(input), title, artist: opts.artist, engine: 'mug' });
  const got = starRating(post.map).stars;
  console.log(`MuG result: ${got.toFixed(2)} stars (target ${target.toFixed(2)})`);
  if (!a['no-fit'] && Math.abs(got - target) > 0.1) {
    const f = fitDifficulty(post.map, target, { seed: num(a, 'seed'), loudness: loudnessFromAudio(input, post.map) });
    console.log(`  fit: ${f.stars.toFixed(2)} stars${f.removed ? ` (removed ${f.removed} notes)` : ''}${f.added ? ` (added ${f.added} notes)` : ''}`);
    post.map = f.map;
  }
  printInfo(post.map);
  printFeel(post.map);
  const r = classifyPatterns(post.map);
  console.log(`\npatterns: ${r.category} — ${summarize(r, 4)}`);
  writeChart(post.map, input, (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.4k-mug.osz`));
}

async function main() {
  const plat = checkThisSystem();
  if (!plat.ok) die(plat.reason);
  const a = parseArgs(process.argv.slice(2));
  const [cmd, input] = a._;
  if (a.version || cmd === 'version') { console.log(`maniamap ${VERSION}`); return; }
  if (!cmd || cmd === 'help' || a.help) { console.log(HELP); return; }

  switch (cmd) {
    case 'doctor': {
      console.log(`maniamap ${VERSION}\n`);
      console.log(formatChecks(runChecks()));
      return;
    }
    case 'update': return void (await runUpdate(a));
    case 'setup': {
      const what = input;
      if (what !== 'ai' && what !== 'mug' && what !== 'separation') die('usage: maniamap setup ai|mug|separation [--cpu]   (ai: Mapperatorinator, the best engine; mug: MuG Diffusion, 4K only; separation: voice and background for Editor > Sources)');
      const S = SETUPS[what];
      const script = scriptCommand(scriptsDir(dirname(fileURLToPath(import.meta.url))), S.script, a.cpu ? ['--cpu'] : []);
      const dir = S.dir();
      const r = spawnSync(script.cmd, script.args, { stdio: 'inherit', env: { ...process.env, [S.dirVar]: dir } });
      if (r.status !== 0) die(`setup stopped (exit ${r.status}). Run "maniamap doctor" to see what is missing; running the setup again continues where it stopped.`);
      // remembered for every launch, including the applications menu (which does not read ~/.bashrc)
      saveConfig({ [S.key]: dir });
      console.log('\n' + formatChecks(runChecks().filter((c) => ['ai', 'mug', 'separation', 'gpu'].includes(c.id))));
      return;
    }
    case 'editor': return void (await startEditor(a));
    case 'patterns': {
      if (input?.endsWith('.osz')) {
        for (const [name, data] of Object.entries(unzipSync(readFileSync(input)))) {
          if (!name.endsWith('.osu')) continue;
          try { printPatterns(parseOsu(strFromU8(data)), a); console.log(''); } catch (e) { console.log(`skipped ${name}: ${(e as Error).message}`); }
        }
      } else printPatterns(loadMap(input), a);
      return;
    }
    case 'sr': {
      const maps: [string, Beatmap][] = [];
      if (input?.endsWith('.osz')) {
        for (const [name, data] of Object.entries(unzipSync(readFileSync(input)))) {
          if (!name.endsWith('.osu')) continue;
          try { maps.push([name, parseOsu(strFromU8(data))]); } catch (e) { console.log(`skipped ${name}: ${(e as Error).message}`); }
        }
      } else maps.push([input, loadMap(input)]);
      const rate = num(a, 'rate', 1)!;
      const rows = maps.map(([name, m]) => {
        const r = starRating(m, { rate });
        const ln = m.notes.length ? m.notes.filter((n) => n.endTime !== undefined).length / m.notes.length : 0;
        return { name, version: m.metadata.get('Version'), keys: getKeys(m), stars: +r.stars.toFixed(3), osu: +rebirthToOfficial(r.stars, ln).toFixed(2), r };
      });
      if (a.json) { console.log(JSON.stringify(rows.map(({ r, ...x }) => x), null, 2)); return; }
      for (const x of rows) {
        console.log(`${x.version} (${x.keys}K${rate !== 1 ? `, ${rate}x` : ''}): ${x.stars.toFixed(2)} stars (Rebirth) ~ ${x.osu.toFixed(2)} osu!${x.r.extrapolated ? '  [key count outside the paper table: weights extrapolated]' : ''}`);
        console.log(`  ${sparkline(x.r.curve, 60)}  difficulty over time`);
      }
      return;
    }
    case 'feel': {
      if (!input) die('usage: maniamap feel <map.osu|.osz|dir> [--from ms --to ms] [--osr replay.osr] [--align] [--kinematics] [--msd] [--mod] [--audio song] [--batch-csv out.csv] [--json]');
      const maps: [string, Beatmap][] = [];
      const addOsuTarget = (p: string) => {
        if (statSync(p).isDirectory()) {
          for (const e of readdirSync(p)) {
            const full = join(p, e);
            if (statSync(full).isDirectory()) addOsuTarget(full);
            else if (e.endsWith('.osu') || e.endsWith('.osz')) addOsuTarget(full);
          }
        } else if (p.endsWith('.osz')) {
          for (const [name, data] of Object.entries(unzipSync(readFileSync(p)))) {
            if (!name.endsWith('.osu')) continue;
            try { maps.push([`${basename(p)}:${name}`, parseOsu(strFromU8(data))]); } catch (e) { console.log(`skipped ${name}: ${(e as Error).message}`); }
          }
        } else if (p.endsWith('.osu')) {
          maps.push([p, loadMap(p)]);
        }
      };
      addOsuTarget(input);
      const lo = num(a, 'from', -Infinity)!;
      const hi = num(a, 'to', Infinity)!;
      const withAlign = !!a.align || typeof a['batch-csv'] === 'string';
      const withKin = !!a.kinematics || typeof a['batch-csv'] === 'string';
      const withMsd = !!a.msd || typeof a['batch-csv'] === 'string';
      const withMod = !!a.mod || typeof a['batch-csv'] === 'string';
      const audioArg = typeof a.audio === 'string' && existsSync(a.audio) ? { pcm: decodeWithFfmpeg(a.audio, 22050), rate: 22050 } : null;
      const audioProfileForFeel = audioArg ? analyzeAudioProfile(audioArg.pcm, audioArg.rate, {}) : null;
      const osrPath = typeof a.osr === 'string' ? a.osr : undefined;
      const osrBytes = osrPath ? new Uint8Array(readFileSync(osrPath)) : undefined;
      const rows = maps.map(([name, m]) => {
        const f = scoreFeel(m, { lo, hi });
        const alignment = withAlign ? evaluateTourneyAlignment(m) : undefined;
        const kinematics = !withAlign && withKin ? analyzeKinematics(m) : undefined;
        const msd = withMsd ? computeMsd(m) : undefined;
        const mod = withMod ? auditChartMod(m, audioArg) : undefined;
        let replay: { player: string; accuracy: number; misses: number; meanAbsErrorMs: number } | undefined;
        if (osrBytes) {
          try {
            const rep = parseOsr(osrBytes, f.keys);
            const j = judge(m.notes, rep.events, Number(m.difficulty.get('OverallDifficulty') ?? 8));
            const errs = j.results.map((h) => (h.error !== null ? Math.abs(h.error) : NaN)).filter(Number.isFinite);
            const meanAbs = errs.length ? errs.reduce((s, v) => s + v, 0) / errs.length : 0;
            replay = { player: rep.player, accuracy: +(j.accuracy * 100).toFixed(2), misses: j.counts.miss, meanAbsErrorMs: +meanAbs.toFixed(1) };
          } catch (e) { console.error(`replay not used for ${name}: ${(e as Error).message}`); }
        }
        return { name, version: m.metadata.get('Version') ?? '', ...f, ...(alignment ? { alignment } : {}), ...(kinematics ? { kinematics } : {}), ...(msd ? { msd } : {}), ...(mod ? { mod } : {}), ...(replay ? { replay } : {}) };
      });
      if (typeof a['batch-csv'] === 'string') {
        const csvLines = [METRICS_CSV_HEADER, ...rows.map((x, i) => metricsCsvRow(x.name, metricsFrom(maps[i][1], x.score, x)))];
        writeFileSync(a['batch-csv'], csvLines.join('\n') + '\n');
        console.log(`wrote multi-dimensional batch CSV (${rows.length} charts) to ${a['batch-csv']}`);
      }
      if (a.json) { console.log(JSON.stringify(rows, null, 2)); return; }
      for (const x of rows) {
        console.log(`${x.version || x.name} (${x.keys}K, ${x.notes} notes, ${x.holds} holds)`);
        if (x.msd) {
          const sk = x.msd.skillsets;
          console.log(`  difficulty: XXY ${x.msd.xxySr.toFixed(2)}★ | MSD ${x.msd.overall.toFixed(1)} [${x.msd.dominant}] (str ${sk.stream.toFixed(1)} | js ${sk.jumpstream.toFixed(1)} | hs ${sk.handstream.toFixed(1)} | cj ${sk.chordjack.toFixed(1)} | tech ${sk.technical.toFixed(1)})`);
        }
        console.log(`  feel score: ${x.score.toFixed(1)} / 100  (logit ${x.logit.toFixed(2)}, 4K tightness κ=${x.keyTightness.toFixed(2)})`);
        console.log(`  sub-scores: flow ${x.subScores.flow} | jack comfort ${x.subScores.jackComfort} | hand balance ${x.subScores.handBalance} | LN indep ${x.subScores.lnIndependence} | rhythm ${x.subScores.rhythmicCoherence} | peak ${x.subScores.peakComfort}`);
        if (x.alignment) {
          const d = x.alignment.dimensions;
          console.log(`  tourney/ranked alignment: ${x.alignment.alignmentScore.toFixed(1)} / 100 [${x.alignment.band}]  (ranked dist sim ${x.alignment.rankedSimilarity.toFixed(1)}% | motif ${d.motifConsistency} | readability ${d.visualReadability} | contrast ${d.dynamicContrast} | grammar ${d.patternGrammar})`);
        }
        const kin = x.alignment?.kinematics ?? x.kinematics;
        if (kin) {
          const gf = kin.geometricFlows;
          const rs = kin.regimeShare;
          console.log(`  hand kinematics: ${kin.kinematicsScore.toFixed(1)} / 100  (flow ${kin.flowScore} | chord/slur/split ${Math.round(rs.chord * 100)}/${Math.round(rs.slur * 100)}/${Math.round(rs.split * 100)}% | hidden anchors ${kin.hiddenAnchors.length} | asym strain ${kin.asymmetricStrain.toFixed(2)})`);
          console.log(`  2K cyclic flows: linear ${gf.linearCount} (wrap ${gf.cyclicWrapLinearCount}) | parabolic ${gf.parabolicCount} | log ${gf.logarithmicCount} | parallel ${gf.parallelCount} (split-edge ${gf.splitEdgeParallelCount}) | coverage ${Math.round(gf.flowCoverage * 100)}%`);
        }
        if (x.mod) {
          console.log(`  osu! mod self-check: ${x.mod.modScore.toFixed(1)} / 100${x.mod.syncScore !== null ? ` (beat-sync ${x.mod.syncScore.toFixed(1)})` : ''} | issues ${x.mod.issues.length} (${x.mod.fixableCount} fixable)`);
        }
        if (audioProfileForFeel) {
          const m = maps.find(([n]) => n === x.name)?.[1];
          const red = m?.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
          const bpm = red ? 60000 / red.beatLength : 140;
          const sc = estimateSongCeiling(audioProfileForFeel, bpm, x.keys);
          console.log(`  song ceiling: ${sc.genre} · natural max ≤ ${sc.recommendedMaxSr.toFixed(2)}★ XXY (${sc.recommendedMaxMsd.toFixed(1)} MSD) · ${sc.arcSummary}`);
        }
        if (x.windows.length) {
          console.log(`  ${sparkline(Float32Array.from(x.windows.map((w) => w.score)), 60)}  feel over time`);
        }
        if (x.hotspots.length) {
          console.log('  top strain hotspots:');
          for (const h of x.hotspots.slice(0, 5)) console.log(`    ${fmtMs(h.timeMs).padStart(9)}  [${h.kind}]  sev=${h.severity.toFixed(2)}  ${h.detail}`);
        }
        if (x.replay) {
          console.log(`  replay (${x.replay.player}): acc ${x.replay.accuracy}% | misses ${x.replay.misses} | mean |err| ${x.replay.meanAbsErrorMs} ms`);
        }
      }
      return;
    }
    case 'adjust': {
      const target = num(a, 'stars');
      if (target === undefined) die('--stars X is required');
      const src = loadMap(input);
      // contrast-aware when the song is found: --audio FILE, or the map's AudioFilename next to it
      const audioFile = typeof a.audio === 'string' ? a.audio : src.general.get('AudioFilename') ? join(dirname(input), src.general.get('AudioFilename')!) : undefined;
      const loudness = a['no-contrast'] ? undefined : loudnessFromAudio(audioFile, src);
      if (loudness) console.log(`contrast-aware: notes leave quiet parts first and join loud parts (${basename(audioFile!)})`);
      const r = fitDifficulty(src, target!, { tolerance: num(a, 'tolerance', 0.1), seed: num(a, 'seed'), allowJacks: !!a['allow-jacks'], loudness });
      console.log(`stars ${r.startStars.toFixed(2)} -> ${r.stars.toFixed(2)} (target ${target!.toFixed(2)})${r.removed ? `, removed ${r.removed} notes` : ''}${r.added ? `, added ${r.added} notes` : ''}`);
      if (!r.reached) {
        console.log(r.stars < target!
          ? `  could not reach ${target} cleanly: there is no room for more notes without jacks.${a['allow-jacks'] ? '' : ' Try --allow-jacks,'} or a rate change (maniamap rate --rate 1.1)`
          : `  could not reach ${target}`);
      }
      printDirt(src, r.map);
      return saveMap(r.map, input, `${target}stars`, a);
    }
    case 'info': {
      if (input?.endsWith('.osz')) {
        const files = unzipSync(readFileSync(input));
        for (const [name, data] of Object.entries(files)) {
          if (!name.endsWith('.osu')) continue;
          console.log(`--- ${name}`);
          try { printInfo(parseOsu(strFromU8(data))); } catch (e) { console.log(`  skipped: ${(e as Error).message}`); }
        }
      } else printInfo(loadMap(input));
      return;
    }
    case 'convert': {
      const keys = num(a, 'keys');
      if (!keys) die('--keys N is required');
      const src = loadMap(input);
      const out = T.convertKeys(src, keys, { seed: num(a, 'seed', 1), fill: num(a, 'fill', 0), spreadJacks: !!a['spread-jacks'], segmentBeats: num(a, 'segment', 4) });
      printDirt(src, out);
      return saveMap(out, input, `${keys}k`, a);
    }
    case 'ln': {
      const src = loadMap(input);
      const pair = (k: string) => {
        if (typeof a[k] !== 'string') return undefined;
        const [ratio, level] = (a[k] as string).split(',').map(Number);
        return { ratio, level: level ?? 0.7 };
      };
      const preset = (a.preset as T.LnPreset) ?? 'hybrid';
      if (!(preset in T.LN_PRESETS)) die('--preset must be light, hybrid, full or inverse');
      const out = T.lnConvert(src, {
        preset, short: pair('short'), long: pair('long'), threshold: num(a, 'threshold'), align: num(a, 'align'),
        releaseGap: num(a, 'release-gap'), minBeats: num(a, 'min'), random: num(a, 'random'), seed: num(a, 'seed', 1),
        allowLocks: a['allow-locks'] ? true : undefined,
      });
      printDirt(src, out);
      return saveMap(out, input, `ln-${preset}`, a);
    }
    case 'mirror': return saveMap(T.mirror(loadMap(input)), input, cmd, a);
    case 'shuffle': {
      const map = loadMap(input);
      const seed = num(a, 'seed', Date.now())!;
      return saveMap(a.mode === 'random' ? T.randomize(map, seed) : T.permuteColumns(map, seed), input, cmd, a);
    }
    case 'fullln': return saveMap(T.fullLN(loadMap(input), { gapBeats: num(a, 'gap', 0.25), maxBeats: num(a, 'max-beats', 0) }), input, cmd, a);
    case 'inverse': return saveMap(T.inverseLN(loadMap(input), { gapBeats: num(a, 'gap', 0.125) }), input, cmd, a);
    case 'noln': return saveMap(T.removeLNs(loadMap(input)), input, cmd, a);
    case 'quantize': return saveMap(T.quantize(loadMap(input), num(a, 'divisor', 4)), input, cmd, a);
    case 'fix': return saveMap(T.fixOverlaps(loadMap(input)), input, cmd, a);
    case 'rate': {
      const rate = num(a, 'rate');
      if (!rate) die('--rate is required, e.g. --rate 1.2');
      const map = T.changeRate(loadMap(input), rate);
      const audio = map.general.get('AudioFilename');
      const audioPath = audio ? join(dirname(input), audio) : '';
      if (audio && existsSync(audioPath) && hasFfmpeg()) {
        const newAudio = `${basename(audio, extname(audio))}_${rate}x${extname(audio) || '.mp3'}`;
        // atempo supports 0.5..2 per filter; chain for other values
        const filters: string[] = [];
        let r = rate;
        while (r > 2) { filters.push('atempo=2'); r /= 2; }
        while (r < 0.5) { filters.push('atempo=0.5'); r /= 0.5; }
        filters.push(`atempo=${r}`);
        const res = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', audioPath, '-filter:a', filters.join(','), join(dirname(input), newAudio)]);
        if (res.status === 0) {
          map.general.set('AudioFilename', newAudio);
          console.log(`wrote audio ${newAudio}`);
        } else console.warn('ffmpeg audio rate change failed; only the chart was changed');
      } else console.warn('audio not changed (audio file or ffmpeg not found)');
      return saveMap(map, input, `${rate}x`, a);
    }
    case 'vibe': {
      const keys = num(a, 'keys');
      if (!keys || keys < 1 || keys > 18) die('--keys N is required (1..18)');
      if (!input || !existsSync(input)) die('missing audio file');
      const sr = num(a, 'rate', 22050)!;
      const holdFromMs = num(a, 'hold-from', 100)!;
      const endDropDb = num(a, 'end-drop', 10)!;
      const offsetMs = num(a, 'offset', 0)!;
      const centre: CentreRule = a.centre === 'right' ? 'odd-middle-even-right' : 'odd-middle-even-left';
      const st = decodeStereoWithFfmpeg(input, sr);
      const mono0 = st ? null : decodeWithFfmpeg(input, sr);
      const [L, R] = st ?? [mono0!, null];
      const sha256 = createHash('sha256').update(readFileSync(input)).digest('hex');
      const base = basename(input, extname(input));
      const res = runVibe2(
        [{
          name: base,
          rate: sr,
          left: L,
          right: R,
          info: {
            originalSampleRate: sr,
            sha256,
            decode: `ffmpeg stereo f32le @ ${sr} Hz`,
            offsetMs,
          },
        }],
        {
          keys,
          holdFromMs,
          endDropDb,
          centreRule: centre,
        },
      );
      res.map.general.set('AudioFilename', basename(input));
      res.map.metadata.set('Title', (a.title as string) ?? base);
      if (typeof a.artist === 'string') res.map.metadata.set('Artist', a.artist);
      if (typeof a.creator === 'string') res.map.metadata.set('Creator', a.creator);
      const out = (a.o as string) ?? join(dirname(input), `${base}.${keys}k.vibe.osz`);
      writeChart(res.map, input, out);
      if (typeof a.trace === 'string') {
        writeFileSync(a.trace, JSON.stringify(res.trace, null, 2));
        console.log(`wrote trace ${a.trace}`);
      }
      const s = res.trace.summary;
      const rt = res.trace.exportVerification;
      console.log(
        `vibe2 (${keys}K, ${sr} Hz): ${s.written}/${s.events} notes (${s.holds} holds, ${s.blocked} collisions, ${s.centred} centred), ` +
        `readout ${res.trace.stars.toFixed(2)} stars, round-trip ${rt.ok ? 'OK' : `FAILED (${rt.errors.join('; ')})`}`,
      );
      return;
    }
    case 'automap': {
      const keys = num(a, 'keys');
      if (!keys) die('--keys N is required (1..18)');
      if (!input || !existsSync(input)) die('missing audio file');
      // the AI model (Mapperatorinator V32 mania) when installed; quick rules only on request or as fallback
      const engine = (a.engine as string) ?? 'auto';
      if (!['auto', 'ai', 'rules', 'mug', 'sound'].includes(engine)) die('bad --engine (ai, mug, sound, rules)');
      if (engine === 'mug') return void (await runMugCli(input, a));
      if (engine === 'sound') return void (await runSoundCli(input, keys, a));
      const ai = findAiInstall((a['ai-dir'] as string) || undefined);
      if (engine === 'ai' && !ai.available) die(ai.problem!);
      if (engine !== 'rules' && ai.available) {
        console.log('engine: AI model (Mapperatorinator V32, osu!mania) — use --engine rules for an instant rule-based draft');
        const styleTags: Record<string, string> = { stream: 'skillset/streams', jumpstream: 'style/jumpstream', chordjack: 'style/chordjack', tech: 'skillset/tech', ln: 'style/LN mixed' };
        const st = a.style as string | undefined;
        return void (await runAi(input, {
          ...a, mapper: a.mapper ?? 'auto', fit: a.fit ?? true, stars: a.stars ?? '3.5',
          ...(st && styleTags[st] && !a.tags ? { tags: styleTags[st] } : {}),
          ...(a.ln === undefined ? { ln: st === 'ln' ? '0.5' : '0.05' } : {}),
          o: (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${keys}k.osz`),
        }));
      }
      console.log(ai.available
        ? 'engine: quick rules (instant draft, not the AI model)'
        : `engine: quick rules — the AI model is not installed (${ai.problem}); quality is much lower. Install it: maniamap setup ai`);
      const diff = (a.difficulty as Difficulty) ?? 'hard';
      if (a.stars === true) die('--stars needs a number, e.g. --stars 3.5');
      const style = (a.style as StyleChoice | undefined) ?? 'auto';
      if (style !== 'auto' && !(style in STYLES)) die(`bad --style (auto, ${Object.keys(STYLES).join(', ')})`);
      if (!['easy', 'normal', 'hard', 'insane', 'expert'].includes(diff)) die('bad --difficulty');
      console.log('decoding audio...');
      const sr = 22050;
      const direction = ((a.direction as string) ?? 'auto') as 'auto' | 'stereo' | 'pitch';
      if (!['auto', 'stereo', 'pitch'].includes(direction)) die('bad --direction (auto, stereo, pitch)');
      // stereo only matters for sound direction; mono analysis is the same either way
      const stereo = direction !== 'pitch' ? decodeStereoWithFfmpeg(input, sr) : null;
      const samples = stereo ? (() => { const [L, R] = stereo; const m = new Float32Array(L.length); for (let i = 0; i < L.length; i++) m[i] = (L[i] + R[i]) / 2; return m; })() : decodeWithFfmpeg(input, sr);
      const analysisOf = () => (stereo ? analyzeStereo(stereo[0], stereo[1], sr) : analyze(samples, sr));
      const audioFilename = basename(input);
      let lastStage = '';
      const targetStars = num(a, 'msd') !== undefined ? msdToRebirth(num(a, 'msd')!) : num(a, 'stars');
      const targetTol = num(a, 'tol') ?? num(a, 'tolerance');
      const timingPoints = typeof a.timing === 'string' ? loadMap(a.timing).timingPoints.filter((p) => p.uninherited) : undefined;
      if (timingPoints) console.log(`using the timing of ${a.timing} (${timingPoints.length} red line${timingPoints.length === 1 ? '' : 's'})`);
      const genOpts = {
        keys, difficulty: diff, style, timingPoints,
        bpm: num(a, 'bpm'), offset: num(a, 'offset'), divisor: num(a, 'divisor'),
        density: num(a, 'density'), lnRatio: num(a, 'ln'), maxChord: num(a, 'max-chord'), energyChords: a['energy-chords'] === true || a['energy-chords'] === 'true' ? true : undefined,
        autoShapes: a['auto-shapes'] === true || a['auto-shapes'] === 'true' ? true : undefined,
        layout: typeof a.layout === 'string' ? (layoutsFor(keys).includes(a.layout as KeyLayout) ? (a.layout as KeyLayout) : die(`--layout ${a.layout} is not available for ${keys}K (${layoutsFor(keys).join(', ')})`)) : undefined,
        shapeMix: typeof a.mix === 'string' ? (a.mix === 'ranked' ? rankedShapeDefault(keys, targetStars ?? 3.5)?.mix : parseMix(a.mix)) : undefined,
        pitchFollow: num(a, 'pitch'), direction, seed: num(a, 'seed'),
        metadata: {
          title: (a.title as string) ?? basename(input, extname(input)),
          artist: a.artist as string, creator: a.creator as string, audioFilename,
        },
        onProgress: (stage: string) => { if (stage !== lastStage) { lastStage = stage; console.log(`${stage}...`); } },
      };
      let map: Beatmap;
      if (targetStars !== undefined) {
        const an = analysisOf();
        // detected tempo changes become red lines (unless --timing or --bpm says otherwise)
        if (!genOpts.timingPoints && genOpts.bpm === undefined) {
          const lines = detectTiming(an);
          if (lines.length > 1) { genOpts.timingPoints = toTimingPoints(lines); console.log(`detected ${lines.length} tempo sections`); }
        }
        const dir = resolveDirection(an, direction);
        console.log(`sound direction: ${dir}${an.pan ? ` (stereo width ${stereoWidth(an).toFixed(2)})` : ' (mono)'}`);
        const qrBpm = genOpts.bpm ?? (genOpts.timingPoints?.[0]?.beatLength ? 60000 / genOpts.timingPoints[0].beatLength : estimateTempo(an).bpm);
        const qrFitCeiling = !!a['fit-ceiling'] && !a['allow-overmap'];
        const qrProfile = qrFitCeiling ? analyzeAudioProfile(samples, sr, { left: stereo?.[0], right: stereo?.[1], bpm: qrBpm, offset: genOpts.offset ?? 0 }) : undefined;
        if (qrProfile) {
          const sc = estimateSongCeiling(qrProfile, qrBpm, keys);
          console.log(`song ceiling: ${sc.genre} · natural max ≤ ${sc.recommendedMaxSr.toFixed(2)}★ XXY (${sc.recommendedMaxMsd.toFixed(1)} MSD) · ${sc.arcSummary}`);
        }
        console.log(`searching for ${targetStars} stars...`);
        // best of several seeds by the quality score (--candidates N; 1 = one seed)
        const r = generateBestOf(an, { ...genOpts, audioProfile: qrProfile, respectCeiling: qrFitCeiling, difficulty: a.difficulty ? diff : undefined, targetStars, tolerance: targetTol ?? 0.1 }, num(a, 'candidates', QR_CANDIDATES));
        map = r.map;
        if (!a.difficulty) map.metadata.set('Version', `${keys}K ${r.stars.toFixed(1)}* (auto)`);
        console.log(`got ${r.stars.toFixed(2)} stars (${r.difficulty}, density ${r.density.toFixed(2)}${r.intensity > 1 ? `, intensity ${r.intensity.toFixed(2)}` : ''}; ${r.tries} tries${r.ceilingTrimmed ? `; anti-overmap trimmed ${r.ceilingTrimmed} notes` : ''})`);
        if (!r.reached) console.log(`  ${r.stars < targetStars ? `this song cannot go higher cleanly at ${keys}K (around ${r.stars.toFixed(1)} stars max); try more keys or a rate change` : 'could not go lower'}`);
      } else if (a['align-rerank']) {
        const an = analysisOf();
        const baseSeed = genOpts.seed ?? 12345;
        const cands = [0, 101, 202].map((off) => ({ map: generateFromAnalysis(an, { ...genOpts, seed: baseSeed + off }) }));
        const picked = rerankForTourneyAlignment(cands);
        map = picked.best.map;
        console.log(`align-rerank: picked candidate #${picked.index + 1}/3 (${picked.report.alignmentScore.toFixed(1)} / 100 · ${picked.report.band}; scores [${picked.scores.map((s) => s.toFixed(1)).join(', ')}])`);
      } else map = generateFromAnalysis(analysisOf(), genOpts);
      printInfo(map);
      printFeel(map);
      if (genOpts.shapeMix) {
        const t = genOpts.shapeMix, tot = MIX_SHAPES.reduce((x, k) => x + Math.max(0, t[k] ?? 0), 0) || 1, got = shapeMixOf(analyzeShapes(map).share);
        const dist = MIX_SHAPES.reduce((x, k) => x + Math.abs(got[k] - Math.max(0, t[k] ?? 0) / tot), 0) / 2;
        console.log(`mix       ${MIX_SHAPES.filter((k) => (t[k] ?? 0) > 0 || got[k] >= 0.01).map((k) => `${SHAPE_INFO[k].name.toLowerCase()} ${Math.round(got[k] * 100)}%/${Math.round(Math.max(0, t[k] ?? 0) / tot * 100)}%`).join(', ')}  (chart/target, distance ${Math.round(dist * 100)}%)`);
      }
      const out = (a.o as string) ?? join(dirname(input), `${basename(input, extname(input))}.${keys}k.osz`);
      if (out.endsWith('.osz')) {
        const zip = zipSync({
          [osuFileName(map)]: strToU8(writeOsu(map)),
          [audioFilename]: [readFileSync(input), { level: 0 }],
        });
        writeFileSync(out, zip);
      } else writeFileSync(out, writeOsu(map));
      console.log(`wrote ${out}`);
      return;
    }
    case 'ai-mappers': {
      const keys = num(a, 'keys'), stars = num(a, 'stars');
      const list = keys && stars !== undefined ? referenceMappers(keys, rebirthToOfficial(stars), [], 25) : MAPPERS.filter((m) => m.name).slice(0, 40);
      for (const m of list) console.log(`  ${(m.name ?? '').padEnd(22)} id ${String(m.id).padEnd(9)} ${Object.entries(m.byKeys).map(([k, v]) => `${k}K ${v.min}-${v.max}* (${v.n})`).join(', ')}`);
      return;
    }
    case 'ai-status': {
      const inst = findAiInstall((a['ai-dir'] as string) || undefined);
      console.log(inst.available ? `Mapperatorinator found: ${inst.dir}\npython: ${inst.python}` : inst.problem);
      console.log('\nstyle tags for --tags / --avoid:');
      for (const d of MANIA_DESCRIPTORS) console.log(`  ${d.group.padEnd(11)} ${d.tag}`);
      return;
    }
    case 'ai': return void (await runAi(input, a));
    case 'mug': return void (await runMugCli(input, a));
    case 'separation-status': {
      const sp = findSeparationInstall();
      console.log(sp.available ? `Voice and background separation found: ${sp.dir}\npython: ${sp.python}\nmodel: Demucs htdemucs_ft (MIT)` : sp.problem);
      return;
    }
    case 'separate': {
      if (!input) die('usage: maniamap separate <song.mp3> [--out DIR] [--parts voice|all|instruments] [--device auto|cpu|cuda]');
      const out = (a.out as string) || join(dirname(input), `${basename(input).replace(/\.[^.]+$/, '')} stems`);
      const parts = separationMode(a.parts);
      const device = a.device === 'cpu' || a.device === 'cuda' ? a.device : 'auto';
      let last = -1;
      const onProgress = (progress: number) => { const p = Math.floor(progress * 10); if (p !== last) { last = p; process.stdout.write(`  ${p * 10}%\r`); } };
      const job = runSeparation(input, out, sepRunner(), { parts, device, onProgress }, (line) => { if (!/Warning: You are sending/.test(line)) console.log(line); });
      try {
        const r = await job.done;
        console.log(`\nwrote ${Object.values(r.files).join(', ')}${r.info.seconds ? ` in ${r.info.seconds} s on the ${r.info.device}` : ''}`);
      } catch (e) { die((e as Error).message); }
      return;
    }
    case 'mug-status': {
      const m = findMugInstall((a['mug-dir'] as string) || undefined);
      console.log(m.available ? `MuG Diffusion found: ${m.dir}\npython: ${m.python}\nlicence: weights and generated charts are non-commercial` : m.problem);
      return;
    }
    case 'lora-dataset': return void (await runLoraDataset(a));
    case 'data-fetch': {
      const out = a.o as string;
      if (!out) die('usage: maniamap data-fetch -o DIR [--max-maps 200] [--keys 4,7] [--stars 2-5] ...');
      const list = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
      const range = (k: string): [number | undefined, number | undefined] => {
        if (typeof a[k] !== 'string') return [undefined, undefined];
        const [x, y] = (a[k] as string).split('-');
        return [x === '' ? undefined : Number(x), y === undefined ? Number(x) : y === '' ? undefined : Number(y)];
      };
      const [minStars, maxStars] = range('stars');
      const [minLn, maxLn] = range('ln');
      const [fromYear, toYear] = range('years');
      const variant = ((a.variant as string) ?? 'compressed') as Variant;
      if (!(variant in SHARDS)) die('--variant must be compressed or original');
      console.log('Data: project-riz/osu-beatmaps (osu! Terms of Service; research/personal use only).');
      const r = await fetchManiaData({
        out, maxMaps: num(a, 'max-maps', 200)!, variant, startShard: num(a, 'shard'), maxShards: num(a, 'max-shards'),
        filter: {
          keys: list('keys')?.map(Number), minStars, maxStars, mappers: list('mapper'), mapperIds: list('mapper-id')?.map(Number),
          minLn, maxLn, fromYear, toYear, statuses: list('status')?.map(Number),
          setIds: list('sets')?.map(Number), complexTiming: !!a['complex-timing'],
        },
        log: (s) => console.log(s),
      });
      console.log(`done: ${r.maps} maps from ${r.sets} songs in ${out} (${r.scannedMaps} maps scanned in ${r.shardsRead} shard(s))`);
      if (r.maps) console.log(`next: maniamap lora-dataset ${out} -o ${out}-dataset`);
      return;
    }
    case 'lora-train': return void (await runLoraTrain(input, a));
    case 'lora-notebook': {
      const name = a.name as string;
      if (!input || !name || !/^[\w.-]+$/.test(name)) die('usage: maniamap lora-notebook DATASET_DIR --name NAME [-o DIR]');
      const outDir = (a.o as string) ?? '.';
      const here = dirname(fileURLToPath(import.meta.url));
      const zipPath = join(outDir, `${name}-dataset.zip`);
      const nbPath = join(outDir, `${name}-train.ipynb`);
      const size = zipDataset(input, zipPath);
      writeFileSync(nbPath, makeNotebook({
        name, trainScript: readFileSync(join(scriptsDir(here), 'lora', 'train_lora.py'), 'utf8'),
        steps: num(a, 'steps'), batch: num(a, 'batch'), gradAcc: num(a, 'grad-acc'), rank: num(a, 'rank'),
      }));
      console.log(`wrote ${zipPath} (${(size / 1e6).toFixed(1)} MB) and ${nbPath}`);
      console.log(`
Free GPU training:
  Kaggle: kaggle.com -> Create -> New Notebook -> File -> Import Notebook (${name}-train.ipynb)
          Settings: Accelerator "GPU T4 x2" or "P100", Internet on; Add Input -> Upload ${name}-dataset.zip
          Run All, then download ${name}-lora.zip from the Output tab.
  Colab:  colab.research.google.com -> File -> Upload notebook; Runtime -> Change runtime type -> T4 GPU;
          Run all and upload ${name}-dataset.zip when asked; the LoRA zip downloads at the end.
Then:   maniamap lora-import ${name}-lora.zip --name ${name}`);
      return;
    }
    case 'lora-import': {
      const name = a.name as string;
      if (!input || !name) die('usage: maniamap lora-import NAME-lora.zip --name NAME');
      const dest = importLora(input, loraStoreDir(), name);
      console.log(`installed LoRA "${name}" in ${dest}\nuse it with: maniamap ai song.mp3 --keys K --lora ${name}`);
      return;
    }
    case 'lora-list': {
      const ls = listLoras();
      console.log(`LoRA store: ${loraStoreDir()}`);
      if (!ls.length) console.log('  (none yet: maniamap lora-dataset ... then maniamap lora-train ...)');
      for (const l of ls) {
        const i = l.info as { beatmaps?: number; keys?: number[]; steps?: number; tags?: string[]; partial?: boolean; checkpoint?: string };
        const done = i.partial ? ` (partial: ${i.checkpoint ?? 'stopped early'})` : '';
        console.log(`  ${l.name.padEnd(20)} ${i.beatmaps ?? '?'} maps, ${(i.keys ?? []).join('/')}K, ${i.steps ?? '?'} steps${done}  ${(i.tags ?? []).slice(0, 6).join(', ')}`);
      }
      return;
    }
    default:
      die(`unknown command "${cmd}". Run "maniamap help".`);
  }
}

main().catch((e) => die((e as Error).message));

/** --mix "stream=20,jumptrill=30" (any scale; "ranked" is resolved where keys and stars are known) */
function parseMix(v: string): Partial<ShapeMix> {
  const out: Partial<ShapeMix> = {};
  for (const part of v.split(',')) {
    const [k, n] = part.split('=').map((x) => x.trim());
    if (!(MIX_SHAPES as readonly string[]).includes(k) || !Number.isFinite(Number(n))) die(`bad --mix entry "${part}": use shape=number with shapes ${MIX_SHAPES.join(', ')}`);
    out[k as MixShape] = Number(n);
  }
  return out;
}
