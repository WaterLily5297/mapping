/**
 * Evaluate an existing Strict Vibe trace against reviewed sound-event annotations; no model or upload.
 * npx tsx scripts/bench/evaluate-vibe.ts TRACE.json ANNOTATIONS.json [--output REPORT.json]
 * npx tsx scripts/bench/evaluate-vibe.ts TRACE.json --template ANNOTATIONS.json
 * See docs/vibe-annotation-evaluation.md for annotation coverage, timebase and matching semantics.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateVibeAnnotations, parseAnnotationTrace } from './lib/vibe-annotations';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    output: { type: 'string' }, template: { type: 'string' }, tolerances: { type: 'string', default: '10,25,50' },
  } });
  if (!positionals[0] || positionals.length > 2 || (!values.template && !positionals[1]) || (values.template && positionals[1])) {
    throw new Error('Usage: evaluate-vibe.ts TRACE.json ANNOTATIONS.json [--output REPORT.json] [--tolerances 10,25,50], or TRACE.json --template DRAFT.json');
  }
  const traceBytes = readFileSync(positionals[0]);
  const trace = parseAnnotationTrace(JSON.parse(traceBytes.toString('utf8')));
  if (values.template) {
    const full = JSON.parse(traceBytes.toString('utf8')) as { sources: { durationMs: number; offsetMs: number }[] };
    const startMs = Math.min(...full.sources.map((s) => s.offsetMs));
    const endMs = Math.max(...full.sources.map((s) => s.durationMs + s.offsetMs));
    if (!trace.sources.length || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) throw new Error('Trace has no valid source duration for an annotation template');
    const draft = {
      schemaVersion: 1, id: 'replace-with-excerpt-id', status: 'draft', timebase: 'trace-ms', coverage: 'positive-only',
      review: { kind: 'human', reviewer: '', notes: 'Listen independently; do not copy detected events as reference labels. Set status to reviewed only after completing the review.' },
      sources: trace.sources.map(({ name, sha256, offsetMs }) => ({ name, sha256: sha256 ?? '', offsetMs })),
      range: { startMs, endMs }, ignoreRanges: [], events: [],
    };
    // Never overwrite an existing annotation file: it may contain expensive human review.
    writeFileSync(values.template, JSON.stringify(draft, null, 2) + '\n', { flag: 'wx' });
    console.log(`Wrote an unscored annotation draft to ${values.template}`);
  } else {
    if (values.output && positionals.some((p) => resolve(p) === resolve(values.output!))) throw new Error('Report output must not overwrite the trace or annotations');
    const annotationBytes = readFileSync(positionals[1]);
    const annotations: unknown = JSON.parse(annotationBytes.toString('utf8'));
    const tolerances = values.tolerances!.split(',').map((s) => s.trim());
    if (!tolerances.length || tolerances.some((s) => !s || !Number.isFinite(Number(s)) || Number(s) < 0)) throw new Error('Tolerances must be comma-separated finite nonnegative milliseconds');
    const results = [...new Set(tolerances.map(Number))].map((onsetToleranceMs) => evaluateVibeAnnotations(trace, annotations, { onsetToleranceMs }));
    const report = {
      schemaVersion: 1,
      traceSha256: createHash('sha256').update(traceBytes).digest('hex'),
      annotationsSha256: createHash('sha256').update(annotationBytes).digest('hex'),
      results,
      limitations: ['Annotation provenance is supplied by the reviewer, not independently certified by this tool.', 'Positive-only labels do not support precision, false-positive or F1 claims.', 'Timing and end errors are conditional on matched events; always inspect recall and end coverage.', 'Blocked acoustic events count as detections; chart export and playability are separate.'],
    };
    const json = JSON.stringify(report, null, 2) + '\n';
    // Reports are new artifacts: never follow an existing symlink or overwrite costly input labels.
    if (values.output) writeFileSync(values.output, json, { flag: 'wx' });
    else process.stdout.write(json);
    if (values.output) console.log(`Wrote ${results.length} tolerance reports to ${values.output}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
