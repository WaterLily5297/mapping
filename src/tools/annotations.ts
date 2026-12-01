/**
 * Instrument and vocal annotations: three kinds of record, kept apart.
 *
 * - a found region (SourceEvent) is an acoustic finding: where a stem, a MIDI part or the mix
 *   estimate says a part plays, with its confidence, edge uncertainty and origin. It is never edited:
 *   finding again replaces the findings of that origin, nothing else.
 * - an annotation is the mapper's: a found region they accepted (and maybe corrected or renamed), or
 *   one they added by hand. It keeps its attribution (which finding, which origin) and whether its
 *   edges or name were changed. Only an approved annotation is a cue.
 * - chart notes live in the Beatmap; nothing here reads or changes them.
 *
 * A found region's id comes from its origin, part and span, so finding the same thing again keeps
 * rejections and the link from an annotation to its finding.
 */
import type { DetectedSource, Region } from '../automap/sources';

export type Origin =
  | { kind: 'mix-estimate' }
  | { kind: 'stem'; file: string; offsetMs: number }
  | { kind: 'midi'; file: string; part: string; offsetMs: number }
  /** separated from the mix by a model run on this computer (src/ai/separation.ts) */
  | { kind: 'separated'; model: string; part: string }
  | { kind: 'manual' };

export interface SourceEvent extends Region { id: string; source: string; origin: Origin }
export interface Annotation {
  id: string;
  source: string;
  t0: number;
  t1: number;
  origin: Origin;
  /** the finding it came from (absent for one added by hand) */
  from?: string;
  approved: boolean;
  /** the edges or the name differ from the finding */
  edited: boolean;
}
export interface AnnotationSet { version: 1; events: SourceEvent[]; annotations: Annotation[]; rejected: string[] }

export const ANNOTATIONS_FILE = 'maniamap-annotations.json';
export const emptySet = (): AnnotationSet => ({ version: 1, events: [], annotations: [], rejected: [] });

/** what a finding came from, as one key: re-finding from the same origin replaces these */
export function originKey(o: Origin): string {
  return o.kind === 'stem' ? `stem:${o.file}` : o.kind === 'midi' ? `midi:${o.file}` : o.kind === 'separated' ? 'separated' : o.kind;
}
export function originText(o: Origin): string {
  const off = (ms: number) => (ms ? ` (moved ${ms > 0 ? '+' : ''}${Math.round(ms)} ms to line up)` : '');
  switch (o.kind) {
    case 'mix-estimate': return 'estimate from the mix';
    case 'stem': return `stem ${o.file}${off(o.offsetMs)}`;
    case 'midi': return `MIDI ${o.file}: ${o.part}${off(o.offsetMs)}`;
    case 'separated': return `separated from the mix (${o.model})`;
    case 'manual': return 'added by hand';
  }
}

const eventId = (o: Origin, source: string, r: { t0: number; t1: number }) => `${originKey(o)}#${source}#${Math.round(r.t0)}-${Math.round(r.t1)}`;

/** the findings of one origin replaced by new ones (per part, each with its own origin details) */
export function replaceEvents(set: AnnotationSet, key: string, found: { origin: Origin; sources: DetectedSource[] }[]): AnnotationSet {
  const kept = set.events.filter((e) => originKey(e.origin) !== key);
  const fresh: SourceEvent[] = [];
  for (const { origin, sources } of found) for (const s of sources) for (const r of s.regions) fresh.push({ ...r, id: eventId(origin, s.source, r), source: s.source, origin });
  const events = [...kept, ...fresh].sort((a, b) => a.t0 - b.t0 || a.source.localeCompare(b.source));
  const ids = new Set(events.map((e) => e.id));
  return { ...set, events, rejected: set.rejected.filter((id) => ids.has(id)) };
}

const nextId = (set: AnnotationSet) => `a${1 + set.annotations.reduce((m, a) => Math.max(m, Number(a.id.slice(1)) || 0), 0)}`;

/** accept a finding as an annotation (approved unless asked otherwise); accepting it twice gives the same annotation */
export function adopt(set: AnnotationSet, eventIdOrIds: string | string[], approved = true): AnnotationSet {
  let next = set;
  for (const id of Array.isArray(eventIdOrIds) ? eventIdOrIds : [eventIdOrIds]) {
    const e = next.events.find((x) => x.id === id);
    if (!e || next.annotations.some((a) => a.from === id)) continue;
    next = {
      ...next,
      annotations: [...next.annotations, { id: nextId(next), source: e.source, t0: e.t0, t1: e.t1, origin: e.origin, from: e.id, approved, edited: false }],
      rejected: next.rejected.filter((r) => r !== id),
    };
  }
  return next;
}

/** a region added by hand */
export function addManual(set: AnnotationSet, source: string, t0: number, t1: number): AnnotationSet {
  const [a, b] = t0 <= t1 ? [t0, t1] : [t1, t0];
  return { ...set, annotations: [...set.annotations, { id: nextId(set), source: source.trim() || 'part', t0: Math.round(a), t1: Math.round(Math.max(b, a + 1)), origin: { kind: 'manual' }, approved: true, edited: false }] };
}

/**
 * Correct an annotation: its edges, its name, or whether it is approved. Edges stay in order (an end
 * set before the start swaps them) and at least 1 ms apart. The finding it came from is not touched.
 */
export function updateAnnotation(set: AnnotationSet, id: string, patch: Partial<Pick<Annotation, 't0' | 't1' | 'source' | 'approved'>>): AnnotationSet {
  return {
    ...set,
    annotations: set.annotations.map((a) => {
      if (a.id !== id) return a;
      let t0 = Math.round(patch.t0 ?? a.t0), t1 = Math.round(patch.t1 ?? a.t1);
      if (t1 < t0) [t0, t1] = [t1, t0];
      if (t1 === t0) t1 = t0 + 1;
      const source = patch.source !== undefined ? patch.source.trim() || a.source : a.source;
      const e = a.from ? set.events.find((x) => x.id === a.from) : undefined;
      const edited = e ? e.t0 !== t0 || e.t1 !== t1 || e.source !== source : a.edited || t0 !== a.t0 || t1 !== a.t1 || source !== a.source;
      return { ...a, t0, t1, source, approved: patch.approved ?? a.approved, edited };
    }),
  };
}

export const removeAnnotation = (set: AnnotationSet, id: string): AnnotationSet => ({ ...set, annotations: set.annotations.filter((a) => a.id !== id) });
export const rejectEvent = (set: AnnotationSet, id: string, rejected = true): AnnotationSet =>
  ({ ...set, rejected: rejected ? [...new Set([...set.rejected, id])] : set.rejected.filter((r) => r !== id) });

export type EventStatus = 'open' | 'accepted' | 'rejected';
export function eventStatus(set: AnnotationSet, e: SourceEvent): EventStatus {
  return set.annotations.some((a) => a.from === e.id) ? 'accepted' : set.rejected.includes(e.id) ? 'rejected' : 'open';
}

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const str = (x: unknown): x is string => typeof x === 'string';
function okOrigin(o: unknown): o is Origin {
  const v = o as Record<string, unknown>;
  if (!v || typeof v !== 'object') return false;
  if (v.kind === 'mix-estimate' || v.kind === 'manual') return true;
  if (v.kind === 'stem') return str(v.file) && num(v.offsetMs);
  if (v.kind === 'midi') return str(v.file) && str(v.part) && num(v.offsetMs);
  if (v.kind === 'separated') return str(v.model) && str(v.part);
  return false;
}

/** a saved set read back; anything malformed is left out rather than failing the whole file */
export function parseAnnotations(json: unknown): AnnotationSet {
  const v = json as Partial<AnnotationSet> | null;
  const set = emptySet();
  if (!v || typeof v !== 'object') return set;
  for (const e of Array.isArray(v.events) ? v.events : []) {
    if (e && str(e.id) && str(e.source) && num(e.t0) && num(e.t1) && e.t1 > e.t0 && okOrigin(e.origin)) {
      set.events.push({ id: e.id, source: e.source, t0: e.t0, t1: e.t1, t0Err: num(e.t0Err) ? e.t0Err : 0, t1Err: num(e.t1Err) ? e.t1Err : 0, confidence: num(e.confidence) ? Math.max(0, Math.min(1, e.confidence)) : 0, origin: e.origin });
    }
  }
  for (const a of Array.isArray(v.annotations) ? v.annotations : []) {
    if (a && str(a.id) && str(a.source) && num(a.t0) && num(a.t1) && a.t1 > a.t0 && okOrigin(a.origin)) {
      set.annotations.push({ id: a.id, source: a.source, t0: a.t0, t1: a.t1, origin: a.origin, ...(str(a.from) ? { from: a.from } : {}), approved: a.approved !== false, edited: !!a.edited });
    }
  }
  set.rejected = (Array.isArray(v.rejected) ? v.rejected : []).filter(str);
  return set;
}
