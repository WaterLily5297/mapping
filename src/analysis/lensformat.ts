/**
 * Chart Lens (`maniamap.lens` v1) and Tension Curve (`maniamap.tension` v1) files:
 * strict validation and deterministic writing (auv1 PHASE_R §5.2–§5.5).
 *
 * Every violation is an error. Nothing is rounded, clamped, corrected or ignored. The Python
 * twin is `experiments/auv1/lens.py`; both must accept and reject the same files and write the
 * same bytes (`test/fixtures/lens-golden.json`).
 *
 * Applying a lens to a tension curve (`applyLensTension`) lives here too, because it is a pure
 * function of the validated values.
 */
import { JsonNumber, StrictJsonError, parseStrictJson, writeCanonicalJson, type JsonObject, type JsonValue } from './strictjson';

export const LENS_FORMAT = 'maniamap.lens';
export const TENSION_FORMAT = 'maniamap.tension';
export const MAX_FILE_BYTES = 64 * 1024;

export class LensFormatError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(`${path}: ${reason}`);
    this.name = 'LensFormatError';
  }
}

export interface SrControl { target: number; tolerance: number }

export interface LensControls {
  sr: SrControl | null;
  ln_ratio: number | null;
  ln_inverse: number | null;
  jack: number | null;
  hand_balance: number | null;
  chord: number | null;
  tech: number | null;
}

export interface LensTension {
  mode: 'auto' | 'shape';
  gain: number;
  contrast: number;
  floor: number;
  /** `null` for `auto`; `[t, τ]` points (t in [0, 1]) for `shape`. */
  shape: [number, number][] | null;
}

export type LensPriority =
  | { mode: 'auto' }
  | { mode: 'groups'; low: number; perc: number; voice: number; high: number };

export interface LensDrawnNote { beat: number; col: number; lnBeats?: number }

export type LensPattern =
  | { id: string; source: 'builtin' }
  | { id: string; source: 'user'; origin: 'drawn'; nativeKeys: number; beats: number; notes: LensDrawnNote[] };

export interface ChartLens {
  format: typeof LENS_FORMAT;
  version: 1;
  name: string;
  author: string;
  license: 'MIT';
  description: string;
  keys: number[];
  controls: LensControls;
  tension: LensTension;
  priority: LensPriority;
  articulation: { dump: number; ln: number; space: number };
  stereo: { follow: number };
  reference: { strength: number; patterns: LensPattern[] };
  candidates: number;
}

export interface TensionCurveFile {
  format: typeof TENSION_FORMAT;
  version: 1;
  audio_sha256: string;
  duration_ms: number;
  /** `[ms, τ]` points, ms strictly increasing in [0, duration_ms]. */
  points: [number, number][];
  interp: 'linear';
}

export interface Parsed<T> {
  value: T;
  /** Non-fatal findings (for example a reference strength with no pattern picked yet). */
  warnings: string[];
}

// ---------------------------------------------------------------- field readers

const fail = (path: string, reason: string): never => {
  throw new LensFormatError(path, reason);
};

function obj(v: JsonValue | undefined, path: string, required: readonly string[], optional: readonly string[] = []): JsonObject {
  if (!(v instanceof Map)) return fail(path, 'must be an object');
  for (const k of v.keys()) {
    if (!required.includes(k) && !optional.includes(k)) fail(`${path}.${k}`, 'unknown field');
  }
  for (const k of required) if (!v.has(k)) fail(`${path}.${k}`, 'missing field');
  return v;
}

function num(v: JsonValue | undefined, path: string, min: number, max: number): number {
  if (!(v instanceof JsonNumber)) return fail(path, 'must be a number');
  if (v.value < min || v.value > max) fail(path, `must be in [${min}, ${max}]`);
  return v.value;
}

function int(v: JsonValue | undefined, path: string, min: number, max: number): number {
  if (!(v instanceof JsonNumber) || !v.isIntegerLiteral) return fail(path, 'must be an integer');
  if (v.value < min || v.value > max) fail(path, `must be in [${min}, ${max}]`);
  return v.value;
}

function numOrNull(v: JsonValue | undefined, path: string, min: number, max: number): number | null {
  return v === null ? null : num(v, path, min, max);
}

function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function str(v: JsonValue | undefined, path: string, minLen: number, maxLen: number): string {
  if (typeof v !== 'string') return fail(path, 'must be a string');
  for (let k = 0; k < v.length; k++) {
    const c = v.charCodeAt(k);
    if (c <= 0x1f || c === 0x7f) fail(path, 'control characters are not allowed');
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = v.charCodeAt(k + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) fail(path, 'lone surrogate');
      k++;
    } else if (c >= 0xdc00 && c <= 0xdfff) fail(path, 'lone surrogate');
  }
  const n = codePoints(v);
  if (n < minLen || n > maxLen) fail(path, `length must be in [${minLen}, ${maxLen}]`);
  return v;
}

function lit<T extends string>(v: JsonValue | undefined, path: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    return fail(path, `must be one of ${allowed.map((a) => JSON.stringify(a)).join(', ')}`);
  }
  return v as T;
}

function arr(v: JsonValue | undefined, path: string, minLen: number, maxLen: number): JsonValue[] {
  if (!Array.isArray(v)) return fail(path, 'must be an array');
  if (v.length < minLen || v.length > maxLen) fail(path, `must have ${minLen} to ${maxLen} items`);
  return v;
}

function pair(v: JsonValue, path: string): [JsonValue, JsonValue] {
  const a = arr(v, path, 2, 2);
  return [a[0], a[1]];
}

function decodeText(input: string | Uint8Array): string {
  if (typeof input === 'string') {
    if (new TextEncoder().encode(input).length > MAX_FILE_BYTES) fail('$', `file is larger than ${MAX_FILE_BYTES} bytes`);
    if (input.charCodeAt(0) === 0xfeff) fail('$', 'byte order mark is not allowed');
    return input;
  }
  if (input.length > MAX_FILE_BYTES) fail('$', `file is larger than ${MAX_FILE_BYTES} bytes`);
  if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) fail('$', 'byte order mark is not allowed');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch (err) {
    throw new LensFormatError('$', `not valid UTF-8 (${(err as Error).message})`);
  }
}

function parseRoot(input: string | Uint8Array): JsonValue {
  const text = decodeText(input);
  try {
    return parseStrictJson(text);
  } catch (err) {
    if (err instanceof StrictJsonError) throw new LensFormatError(err.path ? `$.${err.path}` : '$', err.reason);
    throw err;
  }
}

// ---------------------------------------------------------------- ChartLens

const CONTROL_KEYS = ['sr', 'ln_ratio', 'ln_inverse', 'jack', 'hand_balance', 'chord', 'tech'] as const;
const LENS_KEYS = [
  'format', 'version', 'name', 'author', 'license', 'description', 'keys', 'controls', 'tension',
  'priority', 'articulation', 'stereo', 'reference', 'candidates',
] as const;

function readPattern(v: JsonValue, path: string): LensPattern {
  if (!(v instanceof Map)) return fail(path, 'must be an object');
  const source = lit(v.get('source'), `${path}.source`, ['builtin', 'user'] as const);
  if (source === 'builtin') {
    const o = obj(v, path, ['id', 'source']);
    return { id: str(o.get('id'), `${path}.id`, 1, 64), source };
  }
  const o = obj(v, path, ['id', 'source', 'origin', 'nativeKeys', 'beats', 'notes']);
  const id = str(o.get('id'), `${path}.id`, 1, 64);
  if (o.get('origin') !== 'drawn') fail(`${path}.origin`, 'only "drawn" user patterns can be embedded');
  const nativeKeys = int(o.get('nativeKeys'), `${path}.nativeKeys`, 1, 18);
  const beats = int(o.get('beats'), `${path}.beats`, 1, 64);
  const notes = arr(o.get('notes'), `${path}.notes`, 1, 4096).map((n, k): LensDrawnNote => {
    const p = `${path}.notes[${k}]`;
    const no = obj(n, p, ['beat', 'col'], ['lnBeats']);
    const beat = num(no.get('beat'), `${p}.beat`, 0, beats);
    if (beat >= beats) fail(`${p}.beat`, `must be < ${beats}`);
    const col = int(no.get('col'), `${p}.col`, 0, nativeKeys - 1);
    if (!no.has('lnBeats')) return { beat, col };
    const lnBeats = num(no.get('lnBeats'), `${p}.lnBeats`, 0, Number.MAX_VALUE);
    if (lnBeats <= 0) fail(`${p}.lnBeats`, 'must be > 0');
    return { beat, col, lnBeats };
  });
  return { id, source, origin: 'drawn', nativeKeys, beats, notes };
}

function readLens(root: JsonValue, warnings: string[]): ChartLens {
  const o = obj(root, '$', LENS_KEYS);
  lit(o.get('format'), '$.format', [LENS_FORMAT] as const);
  if (int(o.get('version'), '$.version', 1, 1) !== 1) fail('$.version', 'must be 1');
  const name = str(o.get('name'), '$.name', 1, 80);
  if (name.trim() !== name) fail('$.name', 'leading or trailing whitespace is not allowed');
  const author = str(o.get('author'), '$.author', 0, 80);
  lit(o.get('license'), '$.license', ['MIT'] as const);
  const description = str(o.get('description'), '$.description', 0, 1000);

  const keys = arr(o.get('keys'), '$.keys', 1, 7).map((k, i) => int(k, `$.keys[${i}]`, 4, 10));
  for (let i = 1; i < keys.length; i++) if (keys[i] <= keys[i - 1]) fail(`$.keys[${i}]`, 'keys must be strictly ascending (no duplicates)');

  const c = obj(o.get('controls'), '$.controls', CONTROL_KEYS);
  const srRaw = c.get('sr') as JsonValue;
  let sr: SrControl | null = null;
  if (srRaw !== null) {
    const s = obj(srRaw, '$.controls.sr', ['target', 'tolerance']);
    sr = { target: num(s.get('target'), '$.controls.sr.target', 0.5, 12), tolerance: num(s.get('tolerance'), '$.controls.sr.tolerance', 0.05, 2) };
  }
  const unit = (k: string) => numOrNull(c.get(k), `$.controls.${k}`, 0, 1);
  const controls: LensControls = {
    sr,
    ln_ratio: unit('ln_ratio'),
    ln_inverse: unit('ln_inverse'),
    jack: unit('jack'),
    hand_balance: numOrNull(c.get('hand_balance'), '$.controls.hand_balance', -1, 1),
    chord: unit('chord'),
    tech: unit('tech'),
  };

  const t = obj(o.get('tension'), '$.tension', ['mode', 'gain', 'contrast', 'floor', 'shape']);
  const mode = lit(t.get('mode'), '$.tension.mode', ['auto', 'shape'] as const);
  let shape: [number, number][] | null = null;
  if (mode === 'auto') {
    if (t.get('shape') !== null) fail('$.tension.shape', 'must be null when mode is "auto"');
  } else {
    shape = arr(t.get('shape'), '$.tension.shape', 2, 64).map((p, i) => {
      const [a, b] = pair(p, `$.tension.shape[${i}]`);
      return [num(a, `$.tension.shape[${i}][0]`, 0, 1), num(b, `$.tension.shape[${i}][1]`, 0, 1.5)];
    });
    if (shape[0][0] !== 0) fail('$.tension.shape[0][0]', 'first t must be 0');
    if (shape[shape.length - 1][0] !== 1) fail(`$.tension.shape[${shape.length - 1}][0]`, 'last t must be 1');
    for (let i = 1; i < shape.length; i++) if (shape[i][0] <= shape[i - 1][0]) fail(`$.tension.shape[${i}][0]`, 't must be strictly increasing');
  }
  const tension: LensTension = {
    mode,
    gain: num(t.get('gain'), '$.tension.gain', 0.5, 1.5),
    contrast: num(t.get('contrast'), '$.tension.contrast', 0, 2),
    floor: num(t.get('floor'), '$.tension.floor', 0, 1),
    shape,
  };

  const pr = o.get('priority');
  if (!(pr instanceof Map)) fail('$.priority', 'must be an object');
  let priority: LensPriority;
  if (lit((pr as JsonObject).get('mode'), '$.priority.mode', ['auto', 'groups'] as const) === 'auto') {
    obj(pr, '$.priority', ['mode']);
    priority = { mode: 'auto' };
  } else {
    const p = obj(pr, '$.priority', ['mode', 'low', 'perc', 'voice', 'high']);
    const w = (k: string) => num(p.get(k), `$.priority.${k}`, 0, 1);
    priority = { mode: 'groups', low: w('low'), perc: w('perc'), voice: w('voice'), high: w('high') };
    if (priority.low + priority.perc + priority.voice + priority.high <= 0) fail('$.priority', 'weights must sum to more than 0');
  }

  const a = obj(o.get('articulation'), '$.articulation', ['dump', 'ln', 'space']);
  const articulation = {
    dump: num(a.get('dump'), '$.articulation.dump', -1, 1),
    ln: num(a.get('ln'), '$.articulation.ln', -1, 1),
    space: num(a.get('space'), '$.articulation.space', -1, 1),
  };
  const st = obj(o.get('stereo'), '$.stereo', ['follow']);
  const stereo = { follow: num(st.get('follow'), '$.stereo.follow', 0, 1) };

  const r = obj(o.get('reference'), '$.reference', ['strength', 'patterns']);
  const strength = num(r.get('strength'), '$.reference.strength', 0, 1);
  const patterns = arr(r.get('patterns'), '$.reference.patterns', 0, 16).map((p, i) => readPattern(p, `$.reference.patterns[${i}]`));
  const seen = new Set<string>();
  patterns.forEach((p, i) => {
    if (seen.has(p.id)) fail(`$.reference.patterns[${i}].id`, 'duplicate id');
    seen.add(p.id);
  });
  if (strength > 0 && !patterns.length) warnings.push('reference.strength is above 0 but no pattern is selected');

  return {
    format: LENS_FORMAT,
    version: 1,
    name,
    author,
    license: 'MIT',
    description,
    keys,
    controls,
    tension,
    priority,
    articulation,
    stereo,
    reference: { strength, patterns },
    candidates: int(o.get('candidates'), '$.candidates', 1, 16),
  };
}

/** Parse and validate a Chart Lens file (UTF-8 bytes or already decoded text). */
export function parseLens(input: string | Uint8Array): Parsed<ChartLens> {
  const warnings: string[] = [];
  return { value: readLens(parseRoot(input), warnings), warnings };
}

/**
 * Validate a lens object built in code (for example from the Lens panel) by sending it through
 * the same reader a file goes through.
 */
export function validateLens(lens: ChartLens): Parsed<ChartLens> {
  return parseLens(writeCanonicalJson(lens));
}

/** Deterministic file text (validated first, so an invalid lens is never written). */
export function writeLens(lens: ChartLens): string {
  const text = writeCanonicalJson(lens);
  parseLens(text);
  return text;
}

// ---------------------------------------------------------------- TensionCurve

function readTensionCurve(root: JsonValue): TensionCurveFile {
  const o = obj(root, '$', ['format', 'version', 'audio_sha256', 'duration_ms', 'points', 'interp']);
  lit(o.get('format'), '$.format', [TENSION_FORMAT] as const);
  if (int(o.get('version'), '$.version', 1, 1) !== 1) fail('$.version', 'must be 1');
  const sha = str(o.get('audio_sha256'), '$.audio_sha256', 64, 64);
  if (!/^[0-9a-f]{64}$/.test(sha)) fail('$.audio_sha256', 'must be 64 lowercase hex digits');
  const durationMs = num(o.get('duration_ms'), '$.duration_ms', 0, 86_400_000);
  if (durationMs <= 0) fail('$.duration_ms', 'must be > 0');
  const points = arr(o.get('points'), '$.points', 1, 2048).map((p, i): [number, number] => {
    const [a, b] = pair(p, `$.points[${i}]`);
    return [num(a, `$.points[${i}][0]`, 0, durationMs), num(b, `$.points[${i}][1]`, 0, 1.5)];
  });
  for (let i = 1; i < points.length; i++) if (points[i][0] <= points[i - 1][0]) fail(`$.points[${i}][0]`, 'ms must be strictly increasing');
  lit(o.get('interp'), '$.interp', ['linear'] as const);
  return { format: TENSION_FORMAT, version: 1, audio_sha256: sha, duration_ms: durationMs, points, interp: 'linear' };
}

export function parseTensionCurve(input: string | Uint8Array): Parsed<TensionCurveFile> {
  return { value: readTensionCurve(parseRoot(input)), warnings: [] };
}

export function writeTensionCurve(curve: TensionCurveFile): string {
  const text = writeCanonicalJson(curve);
  parseTensionCurve(text);
  return text;
}

// ---------------------------------------------------------------- applying a lens

/** Piecewise-linear interpolation of sorted `[x, y]` points (held constant outside). */
export function interpolatePoints(points: readonly (readonly [number, number])[], x: number): number {
  if (!points.length) return 0;
  if (x <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (x >= last[0]) return last[1];
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= x) lo = mid;
    else hi = mid;
  }
  const [x0, y0] = points[lo];
  const [x1, y1] = points[hi];
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/**
 * The lens's tension transform (PHASE_R §5.3, "applied at use time"):
 * τ' = clip(floor + gain·(m + contrast·(τ − m)), 0, 1.5), m = mean τ over the given beats.
 * In `shape` mode τ is first replaced by the shape sampled at `beatTimes[b] / durationMs`.
 */
export function applyLensTension(tau: ArrayLike<number>, beatTimes: ArrayLike<number>, durationMs: number, t: LensTension): Float64Array {
  const n = tau.length;
  const base = new Float64Array(n);
  for (let b = 0; b < n; b++) {
    base[b] = t.mode === 'shape' && t.shape ? interpolatePoints(t.shape, durationMs > 0 ? beatTimes[b] / durationMs : 0) : tau[b];
  }
  let m = 0;
  for (let b = 0; b < n; b++) m += base[b];
  m = n ? m / n : 0;
  const out = new Float64Array(n);
  for (let b = 0; b < n; b++) out[b] = Math.min(1.5, Math.max(0, t.floor + t.gain * (m + t.contrast * (base[b] - m))));
  return out;
}
