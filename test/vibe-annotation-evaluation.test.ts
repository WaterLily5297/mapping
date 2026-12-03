import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateVibeAnnotations, parseVibeAnnotations, type AnnotationTrace, type AnnotatedEvent, type VibeAnnotations } from '../scripts/bench/lib/vibe-annotations';

const SHA = 'a'.repeat(64);
const source = { name: 'mix', sha256: SHA, offsetMs: 0 };
const reference = (id: string, startMs: number, extra: Partial<AnnotatedEvent> = {}): AnnotatedEvent => ({ id, source: 'mix', startMs, ...extra });
const event = (id: string, startMs: number, extra: Partial<AnnotationTrace['events'][number]> = {}): AnnotationTrace['events'][number] => ({ id, source: 'mix', startMs, endMs: startMs + 100, pitchHz: null, status: 'written', ...extra });
const trace = (events: AnnotationTrace['events']): AnnotationTrace => ({ engine: 'vibe2', version: 2, guardStoppedBy: null, sources: [source], events });
const annotations = (events: AnnotatedEvent[], extra: Partial<VibeAnnotations> = {}): VibeAnnotations => ({
  schemaVersion: 1, id: 'synthetic-evaluator-fixture', status: 'reviewed', timebase: 'trace-ms', coverage: 'exhaustive',
  review: { kind: 'synthetic', reviewer: 'automated evaluator test' }, sources: [source], range: { startMs: 0, endMs: 1000 }, events, ...extra,
});

describe('independently annotated Strict Vibe evaluation', () => {
  it('counts a true collision as a detected sound and reports a separate miss and extra', () => {
    const result = evaluateVibeAnnotations(trace([event('d1', 103, { status: 'blocked' }), event('extra', 600)]), annotations([
      reference('r1', 100, { endMs: 250 }), reference('missing', 400, { endMs: 700 }),
    ]));
    expect(result.counts).toMatchObject({ reference: 2, detected: 2, matched: 1, missed: 1, falsePositives: 1, matchedBlocked: 1, annotatedEnds: 2, matchedEnds: 1 });
    expect(result.precision).toBe(0.5); expect(result.recall).toBe(0.5); expect(result.f1).toBe(0.5);
    expect(result.onsetError).toMatchObject({ count: 1, signedMedianMs: 3, absoluteP95Ms: 3 });
    expect(result.endError).toMatchObject({ count: 1, signedMedianMs: -47, early: 1, late: 0 });
  });

  it('maximizes one-to-one matches when the nearest-first greedy pairing loses a real event', () => {
    const result = evaluateVibeAnnotations(trace([event('d-near', 109), event('d-late', 120)]), annotations([reference('r-early', 100), reference('r-late', 110)]), { onsetToleranceMs: 10 });
    expect(result.counts.matched).toBe(2);
    expect(result.matches.map((m) => [m.referenceId, m.eventId])).toEqual([['r-early', 'd-near'], ['r-late', 'd-late']]);
  });

  it('uses minimum total onset error among maximum-cardinality pairings, independently of input order', () => {
    const refs = [reference('r1', 100), reference('r2', 110)];
    const predictions = [event('d1', 101), event('d2', 109), event('d3', 120)];
    const a = evaluateVibeAnnotations(trace(predictions), annotations(refs));
    const b = evaluateVibeAnnotations(trace([...predictions].reverse()), annotations([...refs].reverse()));
    expect(a.matches).toEqual(b.matches);
    expect(a.matches.map((m) => m.onsetErrorMs)).toEqual([1, -1]);
    expect(a.unmatchedEventIds).toEqual(['d3']);
  });

  it('does not turn positive-only labels into precision, F1 or false-positive claims', () => {
    const result = evaluateVibeAnnotations(trace([event('d1', 100), event('unlabelled', 500)]), annotations([reference('r1', 100)], { coverage: 'positive-only' }));
    expect(result.recall).toBe(1);
    expect(result.precision).toBeNull(); expect(result.f1).toBeNull(); expect(result.counts.falsePositives).toBeNull();
    expect(result.counts.unmatchedDetections).toBe(1);
  });

  it('uses null for unavailable error statistics and declares the counts for reviewed silence', () => {
    const silence = evaluateVibeAnnotations(trace([]), annotations([]));
    expect(silence.counts).toMatchObject({ reference: 0, detected: 0, matched: 0, falsePositives: 0 });
    expect(silence.precision).toBeNull(); expect(silence.recall).toBeNull(); expect(silence.f1).toBeNull();
    expect(silence.onsetError.absoluteMedianMs).toBeNull(); expect(silence.endError.maxAbsoluteMs).toBeNull();
    const falseAlarm = evaluateVibeAnnotations(trace([event('false', 300)]), annotations([]));
    expect(falseAlarm.precision).toBe(0); expect(falseAlarm.f1).toBe(0); expect(falseAlarm.counts.falsePositives).toBe(1);
  });

  it('scores release uncertainty intervals without inventing a point and counts only annotated ends', () => {
    const result = evaluateVibeAnnotations(trace([event('d1', 100, { endMs: 260 }), event('d2', 400, { endMs: 690 }), event('d3', 800)]), annotations([
      reference('r1', 100, { endMs: { minMs: 240, maxMs: 280 } }),
      reference('r2', 400, { endMs: { minMs: 550, maxMs: 600 } }), reference('r3', 800),
    ]));
    expect(result.counts).toMatchObject({ annotatedEnds: 2, matchedEnds: 2 });
    expect(result.matches.map((m) => m.endErrorMs)).toEqual([0, 90, null]);
    expect(result.endError).toMatchObject({ early: 0, late: 1, absoluteMedianMs: 45 });
  });

  it('withholds release errors when equally optimal event identities are ambiguous', () => {
    const a = annotations([reference('r1', 100, { endMs: 200 }), reference('r2', 100, { endMs: 800 })]);
    const first = evaluateVibeAnnotations(trace([event('a', 100, { endMs: 800 }), event('b', 100, { endMs: 200 })]), a);
    const renamed = evaluateVibeAnnotations(trace([event('b', 100, { endMs: 800 }), event('a', 100, { endMs: 200 })]), a);
    for (const result of [first, renamed]) {
      expect(result.counts).toMatchObject({ matched: 2, matchedEnds: 2, scoredEnds: 0, ambiguousMatches: 2, ambiguousEnds: 2 });
      expect(result.endError.absoluteMedianMs).toBeNull();
      expect(result.matches.every((m) => m.ambiguousIdentity && m.endErrorMs === null)).toBe(true);
    }
  });

  it('detects non-simultaneous optimal ties and resolves identity with independent pitch labels', () => {
    const refs = [reference('r1', 100, { endMs: 200 }), reference('r2', 110, { endMs: 800 })];
    const events = [event('a', 115, { endMs: 200, pitchHz: 220 }), event('b', 120, { endMs: 800, pitchHz: 440 })];
    const ambiguous = evaluateVibeAnnotations(trace(events), annotations(refs));
    expect(ambiguous.counts.ambiguousMatches).toBe(2);
    const distinct = evaluateVibeAnnotations(trace(events), annotations([{ ...refs[0], pitchHz: 220 }, { ...refs[1], pitchHz: 440 }]));
    expect(distinct.counts).toMatchObject({ matched: 2, scoredEnds: 2, ambiguousMatches: 0 });
    expect(distinct.endError.absoluteMedianMs).toBe(0);
  });

  it('flags optimal identity alternatives involving an unmatched reference or detection', () => {
    const extraDetection = evaluateVibeAnnotations(trace([event('a', 99), event('b', 101)]), annotations([reference('r', 100, { endMs: 200 })]));
    expect(extraDetection.counts).toMatchObject({ matched: 1, ambiguousMatches: 1, ambiguousEnds: 1 });
    const extraReference = evaluateVibeAnnotations(trace([event('d', 100)]), annotations([reference('a', 99, { endMs: 200 }), reference('b', 101, { endMs: 500 })]));
    expect(extraReference.counts).toMatchObject({ matched: 1, ambiguousMatches: 1, ambiguousEnds: 1 });
  });

  it('uses optional pitch labels to distinguish simultaneous notes and never borrows a different source', () => {
    const refs = annotations([reference('a', 100, { pitchHz: 220 }), reference('b', 100, { pitchHz: 440 })]);
    const t = trace([event('high', 100, { pitchHz: 440, endMs: 400 }), event('low', 100, { pitchHz: 220, endMs: 300 }), event('wrong-source', 100, { source: 'other', pitchHz: 220 })]);
    t.sources.push({ name: 'other', sha256: 'b'.repeat(64), offsetMs: 0 });
    const result = evaluateVibeAnnotations(t, refs);
    expect(result.counts.detected).toBe(2);
    expect(result.matches.map((m) => [m.referenceId, m.eventId])).toEqual([['a', 'low'], ['b', 'high']]);
    expect(evaluateVibeAnnotations(trace([event('unpitched', 100)]), annotations([reference('pitched', 100, { pitchHz: 220 })])).counts.matched).toBe(0);
  });

  it('applies the same half-open scope and ignore windows to annotations and detections', () => {
    const t = trace([event('before', 99), event('start', 100), event('ignored', 200), event('ignored-end', 250), event('after', 500), event('dropped', 350, { status: 'dropped' })]);
    const a = annotations([reference('start', 100), reference('ignore', 200), reference('keep', 250)], {
      range: { startMs: 100, endMs: 500 }, ignoreRanges: [{ startMs: 200, endMs: 250, reason: 'unreviewable overlap' }],
    });
    const result = evaluateVibeAnnotations(t, a);
    expect(result.counts).toMatchObject({ reference: 2, detected: 2, matched: 2, ignoredReference: 1, ignoredDetected: 1 });
  });

  it('rejects wrong audio, shifted clocks and interrupted analysis instead of publishing misleading misses', () => {
    expect(() => evaluateVibeAnnotations(trace([]), annotations([], { sources: [{ ...source, sha256: 'b'.repeat(64) }] }))).toThrow('Audio identity');
    expect(() => evaluateVibeAnnotations(trace([]), annotations([], { sources: [{ ...source, offsetMs: 18 }] }))).toThrow('Timebase offset');
    expect(() => evaluateVibeAnnotations({ ...trace([]), guardStoppedBy: 'timeout' }, annotations([]))).toThrow('incomplete');
  });

  it('rejects drafts, duplicate labels, invalid durations and invalid tolerances', () => {
    expect(() => parseVibeAnnotations({ ...annotations([]), status: 'draft' })).toThrow('draft');
    expect(() => parseVibeAnnotations(annotations([reference('same', 100), reference('same', 200)]))).toThrow('Duplicate');
    expect(() => parseVibeAnnotations(annotations([reference('end', 100, { endMs: { minMs: 120, maxMs: 110 } })]))).toThrow('end interval');
    expect(() => evaluateVibeAnnotations(trace([]), annotations([]), { onsetToleranceMs: NaN })).toThrow('finite');
    expect(() => evaluateVibeAnnotations(trace([]), annotations([]), { onsetToleranceMs: -1 })).toThrow('nonnegative');
  });

  it('does not mutate either source object', () => {
    const t = trace([event('d', 105)]), a = annotations([reference('r', 100)]);
    const before = JSON.stringify({ t, a });
    evaluateVibeAnnotations(t, a);
    expect(JSON.stringify({ t, a })).toBe(before);
  });

  it('runs the CLI, produces unscored drafts, refuses overwrite, and writes a hash-pinned report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maniamap-annotation-'));
    const tracePath = join(dir, 'trace.json'), labelPath = join(dir, 'labels.json'), reportPath = join(dir, 'report.json');
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/bench/evaluate-vibe.ts', ...args], { cwd: process.cwd(), encoding: 'utf8' });
    try {
      const t = trace([event('d', 100)]);
      writeFileSync(tracePath, JSON.stringify({ ...t, sources: [{ ...source, durationMs: 1000 }] }));
      expect(run(tracePath, '--template', labelPath).status).toBe(0);
      const draft = JSON.parse(readFileSync(labelPath, 'utf8'));
      expect(draft.status).toBe('draft'); expect(draft.events).toEqual([]);
      expect(run(tracePath, labelPath).status).toBe(1);
      expect(run(tracePath, '--template', labelPath).status).toBe(1);
      writeFileSync(labelPath, JSON.stringify(annotations([reference('r', 100)])));
      const result = run(tracePath, labelPath, '--output', reportPath);
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      expect(report.traceSha256).toMatch(/^[a-f\d]{64}$/);
      expect(report.annotationsSha256).toMatch(/^[a-f\d]{64}$/);
      expect(report.results.map((r: { counts: { matched: number } }) => r.counts.matched)).toEqual([1, 1, 1]);
      expect(run(tracePath, labelPath, '--output', reportPath).status).toBe(1);
      expect(run(tracePath, labelPath, '--output', labelPath).status).toBe(1);
      expect(run(tracePath, labelPath, '--tolerances', '10,,25').status).toBe(1);
      if (process.platform !== 'win32') {
        const link = join(dir, 'report-link.json'), before = readFileSync(labelPath, 'utf8');
        symlinkSync(labelPath, link);
        expect(run(tracePath, labelPath, '--output', link).status).toBe(1);
        expect(readFileSync(labelPath, 'utf8')).toBe(before);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
