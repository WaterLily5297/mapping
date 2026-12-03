/**
 * Real-audio benchmark for Strict Vibe Mapping v2 on open-license recordings.
 *
 *   npx tsx scripts/bench/real-audio-bench.ts [--local DIR] [--cache DIR] [--only id,id]
 *       [--json OUT] [--md OUT] [--baseline FILE] [--update-baseline]
 *
 * The recordings are listed in scripts/bench/real-audio/manifest.json (title, artist, licence, origin,
 * SHA-256). They are downloaded from a pinned commit into the cache folder (default .cache/real-audio)
 * and never committed. `--local DIR` reads them from a folder instead (for offline runs).
 *
 * There is no ground truth for real songs, so this is a regression and health benchmark, not an
 * accuracy score. Per track and analysis rate (22.05 / 44.1 kHz) it reports events, written notes,
 * holds, same-lane collisions, export share, centred shares with explicit populations, end reasons
 * and runtime for 4K and 7K.
 *
 * Hard gates (exit code 1 when broken):
 *   - every download matches its pinned SHA-256;
 *   - lossless .osu round trip for every track, rate and key count;
 *   - byte-identical .osu from a second, independent run (determinism);
 *   - the loop guard never stopped the analysis;
 *   - analysis time at 22.05 kHz at most RTF_MAX x the track length (plus a fixed allowance);
 *   - peak resident memory at most RSS_MAX_MB.
 * Changes against the committed baseline are reported as deltas but never fail the run, because
 * Strict Vibe v2 is still being tuned; human listening and playtest sign-off is a separate, manual
 * checklist (docs/real-audio-signoff.md).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSounds, placeVibe, type VibeInput } from '../../src/vibe';
import {
  measureVibePlacement,
  VIBE_METRIC_DEFINITIONS,
  VIBE_METRICS_SCHEMA_VERSION,
  type VibePlacementMetrics,
} from './lib/vibe-metrics';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(HERE, 'real-audio', 'manifest.json');
const RATES = [22050, 44100] as const;
const KEYS = [4, 7] as const;
/** analysis wall time at 22.05 kHz may be at most this share of the track length ... */
const RTF_MAX = 0.5;
/** ... plus this fixed allowance (slow CI runners, JIT warm-up) */
const RTF_SLACK_MS = 5000;
const RSS_MAX_MB = 2048;

interface Track {
  id: string; file: string; sha256: string; bytes: number; durationS: number; channels: number;
  layout: 'stereo' | 'stems'; stems?: string[]; title: string; artist: string; license: string;
  licenseUrl: string; origin: string; why: string;
}
interface Manifest { source: { repository: string; commit: string; urlTemplate: string }; tracks: Track[] }

interface KeyResult extends VibePlacementMetrics {
  keys: number; roundTrip: boolean; roundTripErrors: string[]; osuSha256: string; placeMs: number;
}
interface RateResult {
  rate: number; analysisMs: number; rtf: number; eventsPerS: number; guardStoppedBy: string | null;
  endReasons: Record<string, number>; keys: KeyResult[];
}
interface TrackResult {
  id: string; title: string; license: string; durationS: number; sources: number; decodeMs: number;
  rates: RateResult[]; deterministic: boolean; failures: string[];
}

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const flag = (k: string) => args.includes(k);
const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
const cacheDir = resolve(opt('--cache') ?? '.cache/real-audio');
const localDir = opt('--local');
const only = opt('--only')?.split(',');
const baselinePath = resolve(opt('--baseline') ?? join(HERE, 'real-audio', 'baseline.json'));
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

async function fetchTrack(t: Track): Promise<string> {
  if (localDir) {
    const p = join(localDir, t.file);
    if (!existsSync(p)) throw new Error(`${t.id}: ${p} not found`);
    return p;
  }
  mkdirSync(cacheDir, { recursive: true });
  const p = join(cacheDir, t.file);
  if (existsSync(p) && sha(readFileSync(p)) === t.sha256) return p;
  const url = manifest.source.urlTemplate.replace('{file}', encodeURIComponent(t.file));
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      writeFileSync(p, new Uint8Array(await r.arrayBuffer()));
      return p;
    } catch (e) {
      lastErr = e;
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
  throw new Error(`${t.id}: download failed (${String(lastErr)}) from ${url}`);
}

/** decode every channel at `rate` (f32le, de-interleaved) */
function decode(path: string, channels: number, rate: number): Float32Array[] {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', '-'], {
    maxBuffer: 2 * 1024 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`ffmpeg failed on ${path}: ${r.stderr?.toString()}`);
  const buf = r.stdout;
  const all = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
  const n = Math.floor(all.length / channels);
  const out = Array.from({ length: channels }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) out[c][i] = all[i * channels + c];
  return out;
}

function inputsFor(t: Track, ch: Float32Array[], rate: number, fileSha: string): VibeInput[] {
  const info = { originalSampleRate: 44100, sha256: fileSha, decode: `ffmpeg -ac ${t.channels} -ar ${rate} f32le` };
  if (t.layout === 'stereo') return [{ name: t.id, rate, left: ch[0], right: ch[1], info }];
  // multi-stem file: each channel is its own mono source (no stereo position of its own)
  return ch.map((c, i) => ({ name: `${t.id}:${t.stems?.[i] ?? `stem${i + 1}`}`, rate, left: c, right: null, info }));
}

function runRate(t: Track, ch: Float32Array[], rate: number, fileSha: string): RateResult {
  const t0 = performance.now();
  const found = findSounds(inputsFor(t, ch, rate, fileSha), 10, { maxMs: 600_000 });
  const analysisMs = performance.now() - t0;
  const keys: KeyResult[] = [];
  let endReasons: Record<string, number> = {};
  for (const k of KEYS) {
    const p0 = performance.now();
    const res = placeVibe(found, { keys: k });
    const placeMs = performance.now() - p0;
    const s = res.trace.summary;
    const rt = res.trace.exportVerification;
    endReasons = s.endReasons as Record<string, number>;
    keys.push({
      keys: k, ...measureVibePlacement(res.trace.events),
      roundTrip: rt.ok, roundTripErrors: rt.errors, osuSha256: sha(res.osu), placeMs,
    });
  }
  return {
    rate, analysisMs, rtf: analysisMs / 1000 / t.durationS, eventsPerS: found.events.length / t.durationS,
    guardStoppedBy: found.guardStoppedBy ?? null, endReasons, keys,
  };
}

const r1 = (x: number) => Math.round(x * 10) / 10;

async function main() {
  const tracks = manifest.tracks.filter((t) => !only || only.includes(t.id));
  const results: TrackResult[] = [];
  const failures: string[] = [];
  for (const t of tracks) {
    const path = await fetchTrack(t);
    const bytes = readFileSync(path);
    const fileSha = sha(bytes);
    const f: string[] = [];
    if (fileSha !== t.sha256) f.push(`SHA-256 mismatch (${fileSha})`);
    const rates: RateResult[] = [];
    let decodeMs = 0;
    let deterministic = true;
    for (const rate of RATES) {
      const d0 = performance.now();
      const ch = decode(path, t.channels, rate);
      decodeMs += performance.now() - d0;
      const rr = runRate(t, ch, rate, fileSha);
      rates.push(rr);
      for (const k of rr.keys) if (!k.roundTrip) f.push(`${rate} Hz ${k.keys}K round trip failed: ${k.roundTripErrors.join('; ')}`);
      if (rr.guardStoppedBy) f.push(`${rate} Hz analysis stopped by the loop guard (${rr.guardStoppedBy})`);
      if (rate === 22050) {
        const budget = RTF_MAX * t.durationS * 1000 + RTF_SLACK_MS;
        if (rr.analysisMs > budget) f.push(`22050 Hz analysis took ${Math.round(rr.analysisMs)} ms (budget ${Math.round(budget)} ms)`);
        // determinism: an independent second run must write the same bytes
        const again = runRate(t, ch, rate, fileSha);
        deterministic = again.keys.every((k, i) => k.osuSha256 === rr.keys[i].osuSha256);
        if (!deterministic) f.push('second run wrote a different .osu (not deterministic)');
      }
    }
    const sources = t.layout === 'stems' ? t.channels : 1;
    results.push({ id: t.id, title: t.title, license: t.license, durationS: t.durationS, sources, decodeMs, rates, deterministic, failures: f });
    failures.push(...f.map((x) => `${t.id}: ${x}`));
    const k7 = rates[0].keys.find((k) => k.keys === 7)!;
    console.log(
      `${t.id.padEnd(18)} ${t.durationS.toFixed(1).padStart(6)} s  22.05k: ${String(rates[0].keys[0].events).padStart(5)} events, ` +
      `7K ${k7.written} written / ${k7.collisions} collisions (${k7.exportPct.toFixed(1)}%), analysis ${(rates[0].analysisMs / 1000).toFixed(2)} s ` +
      `(RTF ${rates[0].rtf.toFixed(3)})  44.1k: ${rates[1].keys[0].events} events, ${(rates[1].analysisMs / 1000).toFixed(2)} s  ${f.length ? 'FAIL' : 'ok'}`,
    );
  }
  const rssMb = process.resourceUsage().maxRSS / 1024;
  if (rssMb > RSS_MAX_MB) failures.push(`peak RSS ${Math.round(rssMb)} MB > ${RSS_MAX_MB} MB`);

  // baseline deltas (reported, never gating)
  // Collision deltas are comparable with schema 1 baselines; its centredPct is not read or migrated.
  const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, 'utf8')) as {
    schemaVersion?: number;
    tracks: Record<string, Record<string, { collisions: number }>>;
  }) : null;
  const keyOf = (rate: number, k: number) => `${rate}/${k}K`;
  const snapshot: Record<string, Record<string, Omit<KeyResult, 'placeMs' | 'roundTripErrors'>>> = {};
  for (const r of results) {
    snapshot[r.id] = {};
    for (const rr of r.rates) for (const k of rr.keys) {
      const { placeMs: _p, roundTripErrors: _e, ...keep } = k;
      snapshot[r.id][keyOf(rr.rate, k.keys)] = {
        ...keep, exportPct: r1(k.exportPct), eventCentredPct: r1(k.eventCentredPct),
        writtenCentredPct: r1(k.writtenCentredPct), centredBlockedPct: r1(k.centredBlockedPct),
      };
    }
  }

  const md: string[] = [];
  md.push('## Real-audio benchmark (open-license recordings, Strict Vibe v2)', '');
  md.push(`Audio: ${manifest.source.repository} @ \`${manifest.source.commit.slice(0, 10)}\` (SHA-256 checked, not committed). No ground truth: these are health and regression numbers, not accuracy.`, '');
  md.push(`Metrics schema ${VIBE_METRICS_SCHEMA_VERSION}. Centred means ${VIBE_METRIC_DEFINITIONS.centred}`, '');
  md.push('The three centred columns respectively report centred / all events, centred written / written, and centred blocked / all centred events. All-event populations include out-of-range events. Empty-population percentages are 0; these ratios do not measure acoustic accuracy.', '');
  if (baseline && baseline.schemaVersion !== VIBE_METRICS_SCHEMA_VERSION) {
    md.push('The baseline uses the legacy metric schema. Only collision-count deltas are compared; its mixed-population `centredPct` is ignored.', '');
  }
  md.push('| track | licence | length | rate | events | 4K written / coll. | 7K written / coll. | 7K export | 7K centred events | 7K centred written | 7K centred blocked | analysis | RTF | Δ 7K coll. vs baseline |');
  md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of results) for (const rr of r.rates) {
    const [k4, k7] = rr.keys;
    const b = baseline?.tracks?.[r.id]?.[keyOf(rr.rate, 7)];
    const delta = b ? (k7.collisions - b.collisions >= 0 ? '+' : '') + (k7.collisions - b.collisions) : 'n/a';
    md.push(`| ${r.id}${r.sources > 1 ? ` (${r.sources} stems)` : ''} | ${r.license} | ${r.durationS.toFixed(1)} s | ${rr.rate} | ${k4.events} | ${k4.written} / ${k4.collisions} | ${k7.written} / ${k7.collisions} | ${k7.exportPct.toFixed(1)}% | ${k7.eventCentredPct.toFixed(1)}% | ${k7.writtenCentredPct.toFixed(1)}% | ${k7.centredBlockedPct.toFixed(1)}% | ${(rr.analysisMs / 1000).toFixed(2)} s | ${rr.rtf.toFixed(3)} | ${delta} |`);
  }
  md.push('', `Peak RSS ${Math.round(rssMb)} MB (budget ${RSS_MAX_MB} MB). Analysis budget at 22.05 kHz: ${RTF_MAX} x length + ${RTF_SLACK_MS / 1000} s.`);
  md.push(`Round trip, determinism and loop-guard gates: ${failures.length ? `**${failures.length} failure(s)**` : 'all passed'}.`);
  if (failures.length) md.push('', ...failures.map((x) => `- ${x}`));
  md.push('', 'Human listening and playtest sign-off is manual: see docs/real-audio-signoff.md.');
  const mdText = md.join('\n') + '\n';
  console.log(`\npeak RSS ${Math.round(rssMb)} MB`);

  const report = {
    schemaVersion: VIBE_METRICS_SCHEMA_VERSION, metricDefinitions: VIBE_METRIC_DEFINITIONS,
    generatedAt: new Date().toISOString(), node: process.version, platform: `${process.platform}-${process.arch}`,
    source: manifest.source, budgets: { RTF_MAX, RTF_SLACK_MS, RSS_MAX_MB }, peakRssMb: Math.round(rssMb), results, failures,
  };
  const jsonOut = opt('--json');
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
  const mdOut = opt('--md');
  if (mdOut) writeFileSync(mdOut, mdText);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, mdText, { flag: 'a' });
  if (flag('--update-baseline')) {
    writeFileSync(baselinePath, JSON.stringify({
      schemaVersion: VIBE_METRICS_SCHEMA_VERSION, metricDefinitions: VIBE_METRIC_DEFINITIONS,
      about: 'Real-audio benchmark snapshot. Regenerate with: npx tsx scripts/bench/real-audio-bench.ts --update-baseline. Deltas against it are reported, not gated.',
      source: manifest.source, tracks: snapshot,
    }, null, 2) + '\n');
    console.log(`wrote ${baselinePath}`);
  }
  if (failures.length) {
    console.error(`\n${failures.length} gate failure(s):\n${failures.map((x) => `  - ${x}`).join('\n')}`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
