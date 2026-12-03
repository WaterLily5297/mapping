/** Read-only evaluation of Strict Vibe events against independently reviewed audio annotations. */
import type { EventStatus, SoundEvent, SourceInfo, VibeTrace } from '../../../src/vibe/types';

export interface AnnotatedEvent {
  id: string;
  source: string;
  startMs: number;
  /** Omit an uncertain release, or give an acceptable interval instead of inventing a point. */
  endMs?: number | { minMs: number; maxMs: number };
  /** When supplied, pitch is part of event identity and must pass the reported matching gate. */
  pitchHz?: number;
}

export interface VibeAnnotations {
  schemaVersion: 1;
  id: string;
  status: 'reviewed';
  timebase: 'trace-ms';
  coverage: 'exhaustive' | 'positive-only';
  review: { kind: 'human' | 'synthetic'; reviewer: string; notes?: string };
  sources: { name: string; sha256: string; offsetMs: number }[];
  range: { startMs: number; endMs: number };
  ignoreRanges?: { startMs: number; endMs: number; reason: string }[];
  events: AnnotatedEvent[];
}

export type AnnotationTrace = Pick<VibeTrace, 'engine' | 'version' | 'guardStoppedBy'> & {
  sources: Pick<SourceInfo, 'name' | 'sha256' | 'offsetMs'>[];
  events: Pick<SoundEvent, 'id' | 'source' | 'startMs' | 'endMs' | 'pitchHz' | 'status'>[];
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function nonempty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string`);
}
function finite(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be finite`);
}
function array(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
}
function unique(value: string, seen: Set<string>, label: string) {
  if (seen.has(value)) throw new Error(`Duplicate ${label}: ${value}`);
  seen.add(value);
}
function interval(value: unknown, label: string): { startMs: number; endMs: number } {
  const v = record(value, label);
  finite(v.startMs, `${label}.startMs`); finite(v.endMs, `${label}.endMs`);
  if (v.endMs <= v.startMs) throw new Error(`${label} must have positive duration`);
  return { startMs: v.startMs, endMs: v.endMs };
}

/** Reject drafts and incomplete provenance; an empty exhaustive annotation is a reviewed silence. */
export function parseVibeAnnotations(value: unknown): VibeAnnotations {
  const a = record(value, 'annotations');
  if (a.schemaVersion !== 1 || a.timebase !== 'trace-ms') throw new Error('Expected annotations schemaVersion 1 and timebase trace-ms');
  if (a.status !== 'reviewed') throw new Error('Annotations are a draft: review the audio before scoring');
  nonempty(a.id, 'annotations.id');
  if (a.coverage !== 'exhaustive' && a.coverage !== 'positive-only') throw new Error('Declare exhaustive or positive-only annotation coverage');
  const review = record(a.review, 'review');
  if (review.kind !== 'human' && review.kind !== 'synthetic') throw new Error('Declare human or synthetic review provenance');
  nonempty(review.reviewer, 'review.reviewer');
  if (review.notes !== undefined && typeof review.notes !== 'string') throw new Error('review.notes must be a string');
  const scope = interval(a.range, 'range');
  array(a.sources, 'sources');
  if (!a.sources.length) throw new Error('At least one annotated source is required');
  const sources = new Set<string>();
  for (const raw of a.sources) {
    const s = record(raw, 'source');
    nonempty(s.name, 'source.name'); unique(s.name, sources, 'source name');
    if (typeof s.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(s.sha256)) throw new Error('source.sha256 must identify the audio bytes');
    finite(s.offsetMs, 'source.offsetMs');
  }
  if (a.ignoreRanges !== undefined) {
    array(a.ignoreRanges, 'ignoreRanges');
    for (const raw of a.ignoreRanges) {
      const r = interval(raw, 'ignore range');
      nonempty(record(raw, 'ignore range').reason, 'ignore range reason');
      if (r.startMs < scope.startMs || r.endMs > scope.endMs) throw new Error('Ignore ranges must stay inside the annotation range');
    }
  }
  array(a.events, 'events');
  const ids = new Set<string>();
  for (const raw of a.events) {
    const e = record(raw, 'event');
    nonempty(e.id, 'event.id'); unique(e.id, ids, 'annotation event ID');
    nonempty(e.source, 'event.source');
    if (!sources.has(e.source)) throw new Error(`Unknown annotated source: ${e.source}`);
    finite(e.startMs, 'event.startMs');
    if (e.startMs < scope.startMs || e.startMs >= scope.endMs) throw new Error(`Annotation ${e.id} starts outside the half-open range`);
    if (e.endMs !== undefined) {
      let lo: unknown, hi: unknown;
      if (typeof e.endMs === 'number') lo = hi = e.endMs;
      else { const end = record(e.endMs, 'event.endMs'); lo = end.minMs; hi = end.maxMs; }
      finite(lo, 'event end minimum'); finite(hi, 'event end maximum');
      if (lo < e.startMs || hi < lo) throw new Error(`Invalid end interval for ${e.id}`);
    }
    if (e.pitchHz !== undefined) {
      finite(e.pitchHz, 'event.pitchHz');
      if (e.pitchHz <= 0) throw new Error('Annotated pitch must be positive');
    }
  }
  return a as unknown as VibeAnnotations;
}

/** Validate only the trace fields used by this evaluator, without trusting saved summary counts. */
export function parseAnnotationTrace(value: unknown): AnnotationTrace {
  const t = record(value, 'trace');
  if (t.engine !== 'vibe2' || t.version !== 2) throw new Error('Expected a Strict Vibe v2 trace');
  if (t.guardStoppedBy !== null) throw new Error('Cannot score an incomplete or unverified analysis (guardStoppedBy must be null)');
  array(t.sources, 'trace.sources'); array(t.events, 'trace.events');
  const sources = new Set<string>();
  for (const raw of t.sources) {
    const s = record(raw, 'trace source');
    nonempty(s.name, 'trace source name'); unique(s.name, sources, 'trace source name');
    finite(s.offsetMs, 'trace source offsetMs');
  }
  const ids = new Set<string>();
  const statuses: EventStatus[] = ['written', 'blocked', 'out-of-range', 'merged', 'dropped'];
  for (const raw of t.events) {
    const e = record(raw, 'trace event');
    nonempty(e.id, 'trace event ID'); unique(e.id, ids, 'trace event ID');
    nonempty(e.source, 'trace event source');
    if (!sources.has(e.source)) throw new Error(`Unknown trace source: ${e.source}`);
    finite(e.startMs, 'trace event startMs'); finite(e.endMs, 'trace event endMs');
    if (e.endMs < e.startMs) throw new Error(`Invalid trace duration: ${e.id}`);
    if (e.pitchHz !== null) { finite(e.pitchHz, 'trace pitchHz'); if (e.pitchHz <= 0) throw new Error('Trace pitch must be positive or null'); }
    if (!statuses.includes(e.status as EventStatus)) throw new Error(`Unknown event status: ${e.status}`);
  }
  return t as unknown as AnnotationTrace;
}

type Edge = { to: number; reverse: number; capacity: number; cost: number };
const COST_EPSILON = 1e-9;

/** Residual zero-cost cycles describe alternative equally optimal event identities. */
function optimalResidualComponents(graph: Edge[][]) {
  // A virtual zero-cost source reaches every vertex. Optimal flow has no negative residual cycle.
  const potential = new Float64Array(graph.length), queue = graph.map((_, i) => i);
  const queued = new Uint8Array(graph.length).fill(1);
  for (let head = 0; head < queue.length; head++) {
    const v = queue[head]; queued[v] = 0;
    for (const e of graph[v]) {
      if (!e.capacity || potential[v] + e.cost >= potential[e.to] - COST_EPSILON) continue;
      potential[e.to] = potential[v] + e.cost;
      if (!queued[e.to]) { queued[e.to] = 1; queue.push(e.to); }
    }
  }
  const zero = graph.map(() => [] as number[]), reverse = graph.map(() => [] as number[]);
  const isZero = (from: number, e: Edge) => Math.abs(e.cost + potential[from] - potential[e.to]) <= COST_EPSILON;
  graph.forEach((edges, from) => edges.forEach((e) => {
    if (e.capacity && isZero(from, e)) { zero[from].push(e.to); reverse[e.to].push(from); }
  }));
  // Iterative Kosaraju avoids a call-stack limit on large reviewed excerpts.
  const visited = new Uint8Array(graph.length), order: number[] = [];
  for (let start = 0; start < graph.length; start++) {
    if (visited[start]) continue;
    visited[start] = 1;
    const stack = [{ v: start, next: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.next === zero[top.v].length) { order.push(top.v); stack.pop(); continue; }
      const next = zero[top.v][top.next++];
      if (!visited[next]) { visited[next] = 1; stack.push({ v: next, next: 0 }); }
    }
  }
  const component = new Int32Array(graph.length).fill(-1);
  let id = 0;
  for (const start of order.reverse()) {
    if (component[start] !== -1) continue;
    component[start] = id;
    const stack = [start];
    while (stack.length) {
      const v = stack.pop()!;
      for (const next of reverse[v]) if (component[next] === -1) { component[next] = id; stack.push(next); }
    }
    id++;
  }
  return { component, isZero };
}

/** Maximum-cardinality, then minimum total onset-error bipartite matching; no greedy double counts. */
function matchEvents(reference: AnnotatedEvent[], detected: AnnotationTrace['events'], onsetMs: number, pitchCents: number) {
  const sink = 1 + reference.length + detected.length;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const add = (from: number, to: number, cost: number) => {
    const edge = { to, reverse: graph[to].length, capacity: 1, cost };
    graph[from].push(edge);
    graph[to].push({ to: from, reverse: graph[from].length - 1, capacity: 0, cost: -cost });
    return edge;
  };
  reference.forEach((_, i) => add(0, i + 1, 0));
  detected.forEach((_, j) => add(1 + reference.length + j, sink, 0));
  const candidates: { i: number; j: number; edge: Edge }[] = [];
  for (let i = 0; i < reference.length; i++) for (let j = 0; j < detected.length; j++) {
    const r = reference[i], d = detected[j];
    if (r.source !== d.source || Math.abs(r.startMs - d.startMs) > onsetMs) continue;
    if (r.pitchHz !== undefined && (d.pitchHz === null || Math.abs(1200 * Math.log2(d.pitchHz / r.pitchHz)) > pitchCents)) continue;
    if (candidates.length >= 100_000) throw new Error('Too many ambiguous candidate pairs; evaluate shorter excerpts or label source/pitch');
    candidates.push({ i, j, edge: add(i + 1, 1 + reference.length + j, Math.abs(r.startMs - d.startMs)) });
  }
  for (;;) {
    const distance = new Float64Array(graph.length).fill(Infinity);
    const prevNode = new Int32Array(graph.length).fill(-1), prevEdge = new Int32Array(graph.length).fill(-1);
    const queued = new Uint8Array(graph.length), queue = [0];
    distance[0] = 0; queued[0] = 1;
    for (let head = 0; head < queue.length; head++) {
      const v = queue[head]; queued[v] = 0;
      for (let k = 0; k < graph[v].length; k++) {
        const e = graph[v][k], next = distance[v] + e.cost;
        if (!e.capacity || next >= distance[e.to] - COST_EPSILON) continue;
        distance[e.to] = next; prevNode[e.to] = v; prevEdge[e.to] = k;
        if (!queued[e.to]) { queue.push(e.to); queued[e.to] = 1; }
      }
    }
    if (prevNode[sink] === -1) break;
    for (let v = sink; v !== 0; v = prevNode[v]) {
      const edge = graph[prevNode[v]][prevEdge[v]];
      edge.capacity--; graph[v][edge.reverse].capacity++;
    }
  }
  const { component, isZero } = optimalResidualComponents(graph);
  return candidates.filter(({ edge }) => edge.capacity === 0).map(({ i, j, edge }) => {
    const from = i + 1, to = edge.to, back = graph[to][edge.reverse];
    const ambiguous = component[from] === component[to] && isZero(to, back);
    return { reference: reference[i], detected: detected[j], ambiguous };
  });
}

function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), index = (sorted.length - 1) * q;
  const lo = Math.floor(index), hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}
function errors(values: number[]) {
  const absolute = values.map(Math.abs);
  return { count: values.length, signedMedianMs: quantile(values, 0.5), absoluteMedianMs: quantile(absolute, 0.5), absoluteP95Ms: quantile(absolute, 0.95), maxAbsoluteMs: absolute.length ? Math.max(...absolute) : null };
}
function endError(end: number, expected: NonNullable<AnnotatedEvent['endMs']>) {
  const lo = typeof expected === 'number' ? expected : expected.minMs;
  const hi = typeof expected === 'number' ? expected : expected.maxMs;
  return end < lo ? end - lo : end > hi ? end - hi : 0;
}

/** Compare acoustic events, including collisions, before any chart-format selection. Never mutates inputs. */
export function evaluateVibeAnnotations(traceValue: unknown, annotationValue: unknown, options: { onsetToleranceMs?: number; pitchToleranceCents?: number; endToleranceMs?: number } = {}) {
  const trace = parseAnnotationTrace(traceValue), annotations = parseVibeAnnotations(annotationValue);
  const onsetToleranceMs = options.onsetToleranceMs ?? 25, pitchToleranceCents = options.pitchToleranceCents ?? 50, endToleranceMs = options.endToleranceMs ?? 25;
  for (const [name, value] of Object.entries({ onsetToleranceMs, pitchToleranceCents, endToleranceMs })) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be finite and nonnegative`);
  }
  const selected = new Set(annotations.sources.map((s) => s.name));
  for (const expected of annotations.sources) {
    const actual = trace.sources.find((s) => s.name === expected.name);
    if (!actual || actual.sha256?.toLowerCase() !== expected.sha256.toLowerCase()) throw new Error(`Audio identity mismatch for ${expected.name}`);
    if (actual.offsetMs !== expected.offsetMs) throw new Error(`Timebase offset mismatch for ${expected.name}`);
  }
  const inRange = (t: number) => t >= annotations.range.startMs && t < annotations.range.endMs;
  const ignored = (t: number) => (annotations.ignoreRanges ?? []).some((r) => t >= r.startMs && t < r.endMs);
  const ordered = <T extends { id: string; startMs: number }>(items: T[]) => [...items].sort((a, b) => a.startMs - b.startMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const reference = ordered(annotations.events.filter((e) => !ignored(e.startMs)));
  const eligible = trace.events.filter((e) => selected.has(e.source) && inRange(e.startMs) && e.status !== 'merged' && e.status !== 'dropped');
  const detected = ordered(eligible.filter((e) => !ignored(e.startMs)));
  if (reference.length + detected.length > 10_000) throw new Error('Evaluate shorter excerpts (at most 10,000 reference and detected events together)');
  const pairs = matchEvents(reference, detected, onsetToleranceMs, pitchToleranceCents);
  const matchedReference = new Set(pairs.map((p) => p.reference.id)), matchedDetected = new Set(pairs.map((p) => p.detected.id));
  const missed = reference.filter((e) => !matchedReference.has(e.id)), extra = detected.filter((e) => !matchedDetected.has(e.id));
  const onsetErrors = pairs.map((p) => p.detected.startMs - p.reference.startMs);
  const matchedEnds = pairs.filter((p) => p.reference.endMs !== undefined);
  const endPairs = matchedEnds.filter((p) => !p.ambiguous);
  const endErrors = endPairs.map((p) => endError(p.detected.endMs, p.reference.endMs!));
  const complete = annotations.coverage === 'exhaustive';
  return {
    schemaVersion: 1, annotationId: annotations.id, coverage: annotations.coverage, review: annotations.review,
    sources: annotations.sources, range: annotations.range, matching: { onsetToleranceMs, pitchToleranceCents, endToleranceMs, objective: 'maximum cardinality, then minimum total absolute onset error', pitchGate: 'applies only to references with pitchHz' },
    counts: { reference: reference.length, detected: detected.length, matched: pairs.length, missed: missed.length, unmatchedDetections: extra.length, falsePositives: complete ? extra.length : null, annotatedEnds: reference.filter((e) => e.endMs !== undefined).length, matchedEnds: matchedEnds.length, scoredEnds: endPairs.length, ambiguousEnds: matchedEnds.length - endPairs.length, ambiguousMatches: pairs.filter((p) => p.ambiguous).length, matchedBlocked: pairs.filter((p) => p.detected.status === 'blocked').length, ignoredReference: annotations.events.length - reference.length, ignoredDetected: eligible.length - detected.length },
    precision: complete && detected.length ? pairs.length / detected.length : null,
    recall: reference.length ? pairs.length / reference.length : null,
    f1: complete && reference.length + detected.length ? 2 * pairs.length / (reference.length + detected.length) : null,
    onsetError: errors(onsetErrors),
    endError: { ...errors(endErrors), early: endErrors.filter((e) => e < -endToleranceMs).length, late: endErrors.filter((e) => e > endToleranceMs).length },
    matches: pairs.map(({ reference: r, detected: d, ambiguous }) => ({ referenceId: r.id, eventId: d.id, status: d.status, ambiguousIdentity: ambiguous, onsetErrorMs: d.startMs - r.startMs, endErrorMs: r.endMs === undefined || ambiguous ? null : endError(d.endMs, r.endMs) })),
    missedReferenceIds: missed.map((e) => e.id), unmatchedEventIds: extra.map((e) => e.id),
  };
}
