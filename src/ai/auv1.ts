/**
 * auv1 workbench protocol (PHASE_R §4.2), shared by the local server and the Editor.
 *
 * Pure TypeScript with no Node or DOM imports, so `src/ui/auv1client.ts` and
 * `src/ai/auv1server.ts` use the same types, bar arithmetic, event encoding and range rule.
 * It imports nothing from `src/analysis/feel*` or `src/vibe/`.
 *
 * Streams are Server-Sent Events (`src/sse.ts`) instead of the NDJSON the spec first named:
 * the user chose to reuse the SSE helpers. Event names and payloads keep the spec's fields.
 *
 * - `request`   `{ request }`                     first event of every stream, for /cancel
 * - `progress`  `{ progress: 0..1 }`              song preparation
 * - `song`      `{ song, beats, features }`       song preparation finished
 * - `candidate` `{ k, score, warnings, events }`  one per candidate; events = base64 Int32Array
 *                                                  of [time_ms, lane, release_ms (-1 = tap)]
 * - `done`      `{ done: true, ms }`              generation finished
 * - `error`     `{ error }`                       the request failed (reason given)
 */
import { rng } from '../core/rng';

export interface Auv1RedLine {
  /** anchor in ms */
  time: number;
  /** ms per quarter-note beat (> 0) */
  beatLength: number;
  meter: number;
}

export interface Auv1Status {
  available: boolean;
  /** why it is not available (shown to the user as is) */
  problem?: string;
  device: string;
  model_revision: string;
}

export interface Auv1GenerateRequest {
  song: string;
  timing: Auv1RedLine[];
  keys: number;
  /** canonical `maniamap.lens` text (validated on the server with the same rules) */
  lens: string;
  /** optional `maniamap.tension` text for this song */
  tension?: string;
  seed: number;
  candidates: number;
  /** optional reference chart for style (sent to serve.py as `ref`); absent = no reference */
  ref?: Auv1Ref;
}

/**
 * A reference chart for style. serve.py checks it strictly and answers with an error (key count
 * different from the target, bad bar range, strength out of range, empty section); nothing is
 * corrected silently.
 */
export interface Auv1Ref {
  /** the .osu text (the Editor reads the file in the browser; paths are never sent from the UI) */
  osu_text: string;
  /** [startBar, endBar), integers, 0 <= start < end; serve.py uses the first 16 bars when absent */
  bar_range?: [number, number];
  /** 0..3; serve.py uses lens.reference.strength * 2 when absent */
  strength?: number;
}

/** What serve.py reports about the reference in its `done` frame. */
export interface Auv1RefResult {
  ref_applied: boolean;
  ref_strength?: number;
  ref_dropped_bars?: number;
  /** five style descriptors of the reference */
  ref_style?: number[];
}

export interface Auv1Done extends Partial<Auv1RefResult> {
  done: true;
  ms: number;
}

/** .osu texts longer than this (in UTF-16 code units) are refused as references. */
export const AUV1_MAX_REF_CHARS = 8 * 1024 * 1024;

/** Shape check of a reference (the meaning is checked by serve.py). Returns the reason or null. */
export function refProblem(ref: unknown): string | null {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return 'ref must be an object';
  const r = ref as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== 'osu_text' && k !== 'bar_range' && k !== 'strength') return `ref.${k} is not a known field`;
  if (typeof r.osu_text !== 'string' || !r.osu_text.trim()) return 'ref.osu_text must be the text of a .osu file';
  if (r.osu_text.length > AUV1_MAX_REF_CHARS) return `ref.osu_text is longer than ${AUV1_MAX_REF_CHARS} characters`;
  if (r.bar_range !== undefined) {
    const b = r.bar_range;
    if (!Array.isArray(b) || b.length !== 2 || !b.every((x) => Number.isInteger(x)) || !(b[0] >= 0 && b[0] < b[1])) {
      return 'ref.bar_range must be [startBar, endBar] with integers 0 <= start < end';
    }
  }
  if (r.strength !== undefined && !(typeof r.strength === 'number' && r.strength >= 0 && r.strength <= 3)) return 'ref.strength must be a number in 0..3';
  return null;
}

export interface Auv1RegenerateRequest extends Auv1GenerateRequest {
  /** bar indices [bar0, bar1): bar0 inclusive, bar1 exclusive (see `barStarts`) */
  range: [number, number];
  /** base64 Int32Array of the chart's notes around the range (same layout as `events`) */
  context: string;
  reference?: { id: string; strength: number };
}

export interface Auv1Candidate {
  k: number;
  score: number;
  warnings: string[];
  events: string;
}

export interface Auv1Note {
  time: number;
  column: number;
  endTime?: number;
}

export const AUV1_MAX_CANDIDATES = 16;
export const AUV1_MAX_BARS = 100_000;

// ---------------------------------------------------------------- bars

/**
 * Bar start times (ms) of a chart's red lines up to `untilMs`, in order. Bars restart at every
 * red line (as in the beat-grid clock): segment i yields `anchor + n · beatLength · meter` for
 * n >= 0 while it stays before the next anchor. Bar index = position in this list.
 */
export function barStarts(timing: readonly Auv1RedLine[], untilMs: number): number[] {
  const reds = timing
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.time - b.r.time || a.i - b.i)
    .map(({ r }) => r);
  const out: number[] = [];
  for (let s = 0; s < reds.length; s++) {
    const { time, beatLength, meter } = reds[s];
    if (!(beatLength > 0) || !Number.isFinite(time)) throw new Error(`red line ${s} has no usable beat length`);
    const bar = beatLength * Math.max(1, meter);
    const end = s + 1 < reds.length ? reds[s + 1].time : untilMs + bar;
    for (let n = 0; ; n++) {
      const t = time + n * bar;
      if (t >= end || t > untilMs) break;
      if (out.length >= AUV1_MAX_BARS) throw new Error(`more than ${AUV1_MAX_BARS} bars`);
      out.push(t);
    }
  }
  return out;
}

/** Nearest bar index to `t` (ties to the earlier bar); -1 when there are no bars. */
export function nearestBar(starts: readonly number[], t: number): number {
  let best = -1;
  for (let i = 0; i < starts.length; i++) if (best < 0 || Math.abs(starts[i] - t) < Math.abs(starts[best] - t)) best = i;
  return best;
}

/** [lo, hi) in ms of bars [bar0, bar1); the last bar ends one bar length after its start. */
export function barRangeMs(starts: readonly number[], range: readonly [number, number]): [number, number] {
  const [b0, b1] = range;
  if (!Number.isInteger(b0) || !Number.isInteger(b1) || b0 < 0 || b1 <= b0 || b1 > starts.length) {
    throw new Error(`bar range [${b0}, ${b1}) is outside the chart's ${starts.length} bars`);
  }
  const lastLen = starts.length >= 2 ? starts[starts.length - 1] - starts[starts.length - 2] : 2000;
  return [starts[b0], b1 < starts.length ? starts[b1] : starts[starts.length - 1] + lastLen];
}

// ---------------------------------------------------------------- events

/** Notes as one Int32Array of [time_ms, lane, release_ms or -1] triples (rounded to ms). */
export function encodeEvents(notes: readonly Auv1Note[]): Int32Array {
  const out = new Int32Array(notes.length * 3);
  notes.forEach((n, i) => {
    out[i * 3] = Math.round(n.time);
    out[i * 3 + 1] = n.column;
    out[i * 3 + 2] = n.endTime === undefined ? -1 : Math.round(n.endTime);
  });
  return out;
}

export function decodeEvents(events: Int32Array, keys: number): Auv1Note[] {
  if (events.length % 3) throw new Error('events length is not a multiple of 3');
  const out: Auv1Note[] = [];
  for (let i = 0; i < events.length; i += 3) {
    const [time, column, release] = [events[i], events[i + 1], events[i + 2]];
    if (column < 0 || column >= keys) throw new Error(`event ${i / 3}: lane ${column} outside ${keys}K`);
    if (release !== -1 && release <= time) throw new Error(`event ${i / 3}: release ${release} is not after ${time}`);
    out.push(release === -1 ? { time, column } : { time, column, endTime: release });
  }
  return out;
}

/** base64 of the values as little-endian int32 (the wire format, whatever this machine's order). */
export function int32ToBase64(a: Int32Array): string {
  const bytes = new Uint8Array(a.length * 4);
  const view = new DataView(bytes.buffer);
  a.forEach((v, i) => view.setInt32(i * 4, v, true));
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToInt32(b64: string): Int32Array {
  const s = atob(b64);
  if (s.length % 4) throw new Error('event bytes are not a multiple of 4');
  const view = new DataView(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) view.setUint8(i, s.charCodeAt(i));
  const out = new Int32Array(s.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt32(i * 4, true);
  return out;
}

// ---------------------------------------------------------------- range rule

/**
 * Replace the notes whose head is in [lo, hi) by `candidate`. Every candidate head must lie in
 * [lo, hi); notes outside are kept as they are (same objects, same order), so the difference
 * outside the range is zero by construction. Throws when the candidate breaks the rule.
 */
export function replaceRange<T extends Auv1Note>(notes: readonly T[], lo: number, hi: number, candidate: readonly T[]): T[] {
  for (const n of candidate) {
    if (!(n.time >= lo && n.time < hi)) throw new Error(`candidate note at ${n.time} ms is outside the range [${lo}, ${hi})`);
  }
  const outside = notes.filter((n) => n.time < lo || n.time >= hi);
  return [...outside, ...candidate].sort((a, b) => a.time - b.time || a.column - b.column);
}

/** True when the notes outside [lo, hi) are identical (time, lane, release) in both lists. */
export function outsideUnchanged(before: readonly Auv1Note[], after: readonly Auv1Note[], lo: number, hi: number): boolean {
  const key = (ns: readonly Auv1Note[]) => ns
    .filter((n) => n.time < lo || n.time >= hi)
    .map((n) => `${n.time}:${n.column}:${n.endTime ?? -1}`)
    .sort()
    .join('|');
  return key(before) === key(after);
}

// ---------------------------------------------------------------- mock engine

/**
 * A deterministic stand-in for the model, for UI tests on machines without auv1. It is only
 * used when the server is started with MANIAMAP_AUV1_MOCK=1 and it says so in its status.
 * Each candidate places one note per half beat with a seeded chance, in seeded lanes.
 */
export function mockCandidates(req: { timing: Auv1RedLine[]; keys: number; seed: number; candidates: number }, lo: number, hi: number): Auv1Candidate[] {
  const out: Auv1Candidate[] = [];
  const reds = [...req.timing].sort((a, b) => a.time - b.time);
  for (let k = 0; k < req.candidates; k++) {
    const rand = rng((req.seed >>> 0) * 31 + k);
    const notes: Auv1Note[] = [];
    for (let s = 0; s < reds.length; s++) {
      const step = reds[s].beatLength / 2;
      const segEnd = s + 1 < reds.length ? reds[s + 1].time : Infinity;
      const first = Math.max(0, Math.ceil((lo - reds[s].time) / step));
      for (let i = first; ; i++) {
        const t = Math.round(reds[s].time + i * step);
        if (t >= hi || t >= segEnd) break;
        if (t < lo || rand() < 0.35) continue;
        notes.push({ time: t, column: Math.floor(rand() * req.keys) });
      }
    }
    out.push({ k, score: Math.round((1 - k / (req.candidates + 1)) * 1000) / 1000, warnings: k === 1 ? ['mock: jack rate above the Ranked band'] : [], events: int32ToBase64(encodeEvents(notes)) });
  }
  return out;
}
