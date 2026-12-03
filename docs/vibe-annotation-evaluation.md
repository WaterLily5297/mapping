# Evaluate Strict Vibe against reviewed sound events

The existing real-audio CI job checks reproducibility, export integrity, runtime and memory. It has
no manually annotated acoustic reference. A passing run is therefore not evidence of onset accuracy,
instrument recognition or correct hold ends.

`scripts/bench/evaluate-vibe.ts` adds a separate, local evaluation of an existing Strict Vibe v2 trace
against reviewed sound-event annotations. It does not run a transcription model, alter the trace,
change generation or upload audio. The annotations and trace can stay outside the repository.

## Produce a trace and an annotation draft

From a built checkout:

```sh
node dist/cli.mjs vibe song.ogg --keys 7 --trace song.trace.json -o song.vibe.osz
node --import tsx scripts/bench/evaluate-vibe.ts song.trace.json --template song.annotations.json
```

The template contains audio source names, SHA-256 hashes, offsets and the full time range. It contains
**no reference events**. Its status is `draft`, so it cannot be scored. An existing annotation file
is never overwritten by `--template`.

Choose a short excerpt, listen independently and annotate the sounds that belong to the declared
scope. Do not copy detected events into the reference and then report agreement as acoustic accuracy.
Use the waveform, spectrogram and stems to resolve difficult cases. Mark uncertain regions or leave
an uncertain end unlabelled. Review provenance is a reviewer declaration; the tool cannot certify
that someone listened.

## Annotation format

The following is a format illustration, not a real recording's ground truth. Replace its hash,
source, range, review details and events with independently checked values.

```json
{
  "schemaVersion": 1,
  "id": "song-excerpt-01",
  "status": "reviewed",
  "timebase": "trace-ms",
  "coverage": "exhaustive",
  "review": {
    "kind": "human",
    "reviewer": "reviewer-name",
    "notes": "All audible target events in the selected input source and range were reviewed."
  },
  "sources": [
    {
      "name": "song",
      "sha256": "REPLACE_WITH_THE_64_CHARACTER_AUDIO_HASH_FROM_THE_TRACE",
      "offsetMs": 0
    }
  ],
  "range": { "startMs": 30000, "endMs": 50000 },
  "ignoreRanges": [
    { "startMs": 42100, "endMs": 42400, "reason": "Unresolvable overlap" }
  ],
  "events": [
    { "id": "sound-001", "source": "song", "startMs": 30123.5 },
    {
      "id": "sound-002",
      "source": "song",
      "startMs": 30480,
      "endMs": { "minMs": 30900, "maxMs": 30925 },
      "pitchHz": 220
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `status` | Only `reviewed` annotations can be scored. |
| `review.kind` | `human` for independently reviewed recordings; `synthetic` for known constructed signals. Keep the categories separate in claims. |
| `coverage` | `exhaustive` means every target event in the declared source/range has been reviewed. `positive-only` means only known positive events were marked. |
| `sources` | Selected input sources, with the names, encoded-audio hashes and explicit offsets from the trace. A source is an input file/stem, not a guessed instrument label. |
| `range` | Half-open interval `[startMs, endMs)` in the trace clock. Events are included by onset. |
| `ignoreRanges` | Unreviewable onset regions, excluded equally from references and detections; each needs a reason. |
| `startMs` | Reviewed onset; fractional milliseconds are allowed. |
| `endMs` | Optional measured acoustic end, or an acceptable end interval. Omit an unknown end. |
| `pitchHz` | Optional positive fundamental. When present it constrains identity matching to 50 cents by default. This is reported as a joint event-identity condition, not a pure timing result. |

Use the same clock as the trace: include any explicitly declared `offsetMs`. The evaluator rejects a
different audio hash, different source offset, unknown source, duplicate event ID, non-finite value,
invalid duration or interrupted analysis. It does not silently align clocks to improve a score.

An empty exhaustive label set is a deliberate annotation of silence. Never use it as a placeholder
for an unreviewed excerpt. With positive-only labels, unmatched detections remain **unlabelled**;
precision, false-positive count and F1 are `null` because the annotation does not support them.
Likewise, marking only a melody in a mixed input is not exhaustive annotation of that mixed input.
Use positive-only coverage, a genuinely isolated source, or annotate all target events.

## Run the comparison

```sh
node --import tsx scripts/bench/evaluate-vibe.ts song.trace.json song.annotations.json \
  --output song.evaluation.json --tolerances 10,25,50
```

`npx tsx` also works in environments that allow the CLI's IPC socket. The `node --import tsx` form
uses the same TypeScript entry point without that socket. The package's existing `tsx` dependency
is sufficient.

The output path must be new: reports never overwrite an existing file or follow an existing symlink.
Choose a new report filename for each run. The report pins the exact trace and annotation bytes with SHA-256 and contains one result per onset
tolerance. Each result includes source identities, scope, reviewer-declared provenance, matching
rules and event IDs for every match, miss and unmatched detection.

Matching is one-to-one, first maximizing matched event count, then minimizing total absolute onset
error among those matchings. It is not nearest-first greedy pairing, which can incorrectly lose a
match when two closely spaced notes compete for a candidate. Matching requires the same source and,
when annotated, the pitch gate. Release times are not used to select the pairing: doing so would
artificially improve the reported end error. Alternative equally optimal identities are flagged
`ambiguousIdentity` and excluded from release-error statistics. This covers simultaneous sounds
without distinguishing pitch/source as well as other equal-cost assignments. Matched counts still
include them, while `ambiguousEnds` and `scoredEnds` make the release coverage explicit. Onset error
distributions describe the reported deterministic pairing; other equally optimal pairings can have
the same total absolute onset error but different signed or percentile distributions.

The tool is intended for short reviewed excerpts. It rejects more than 10,000 combined reference
and detected events or 100,000 admissible candidate pairs instead of attempting an unbounded job.
The range and ignored regions use half-open onset boundaries. Leave at least the maximum matching
tolerance as context around reviewed attacks at those boundaries: an onset just outside the declared
scope is excluded even if it is close to a reference inside. Record boundary-ambiguous regions
explicitly instead of interpreting a one-millisecond boundary crossing as an acoustic regression.

## Interpret results

| Result | Interpretation |
|---|---|
| `counts.reference / detected / matched` | Reviewed events, eligible acoustic events and one-to-one matches. |
| `counts.missed / falsePositives` | Unmatched reference events and, only with exhaustive coverage, unmatched detections. |
| `precision / recall / f1` | Event agreement under the declared onset/source/pitch conditions. Undefined denominators are `null`. |
| `onsetError` | Signed median, absolute median, absolute 95th percentile and maximum among matched events. Negative means early. |
| `counts.annotatedEnds / matchedEnds / scoredEnds` | Annotated releases, matched releases and unambiguous releases actually scored; always report them beside end error. |
| `counts.ambiguousMatches / ambiguousEnds` | Matched identities that can change in an equally optimal assignment, and their releases excluded from error statistics. |
| `endError` | Error outside each annotated end interval, or relative to the annotated point. Within an accepted interval the error is zero. Early/late counts use a 25 ms threshold. |
| `counts.matchedBlocked` | Real annotated sounds detected but blocked during chart placement. They remain successful acoustic detections. |
| `ignoredReference / ignoredDetected` | Counts withheld because their onsets fall in explicitly ignored regions. |

Missing error samples produce `null`, not zero. A low end error on two matched tails must not be
reported as good overall sustain tracking when most annotated tails were not matched. Likewise,
reducing detections can improve conditional error while worsening recall. Always examine the counts
together.

Acoustic detection includes `written`, `blocked` and `out-of-range` events inside the annotation
scope. It excludes `merged` and `dropped` candidates. The evaluator does not mistake a valid sound
that could not fit the selected lanes for a detector miss. `.osu` export fidelity, playability and
human editing time remain separate evaluations.

## Build a useful small validation set

Start with 12–20 independently reviewed 15–30 second excerpts drawn from several recordings. Include
single instruments, simultaneous bass and drums, harmonic overlaps, repeated notes, slow attacks,
reverb and sustained sounds. Keep excerpts from one recording together when splitting development
and final evaluation data. Do not tune thresholds on the final held-out excerpts.

Before comparing versions, freeze the audio, annotations, selection scope and settings. Keep the
older trace so both versions can be scored against identical labels. Record per-song outcomes and
the time and number of manual fixes. A synthetic evaluator test establishes tool correctness only;
it does not establish real-music recognition quality.

This change supplies the evaluator and its synthetic/CLI regression tests. It does not supply new
human-reviewed real-song labels or claim an improvement in Strict Vibe's acoustic accuracy.
