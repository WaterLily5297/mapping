# Beat-grid representation for osu!mania 4K-10K: design, CPU prototype and pilot protocol

Status: experiment. Nothing here changes maniamap's generation, defaults, the editor, V32,
V33 or any trained weights. The code is a standard-library Python prototype under
`experiments/beatgrid/`. What was verified, and on what data, is listed in section 11.

## 1. Existing implementations this builds on

| Concern | Where | What is reused or followed |
|---|---|---|
| `.osu` parse/write, lane mapping, 1K-18K round trip | `src/core/beatmap.ts` `parseOsu`, `writeOsu`, `columnToX`, `xToColumn` | Untouched. The codec never rewrites a chart through another writer: it copies the source text and replaces only changed hit-object lines (section 2A). |
| Red lines, snapping, measures | `src/core/timing.ts` `redLineAt` (`r.time <= time + 0.5`), `snapTime` (`Math.round`, no snapping across the next red line), `gridTicks` (bar lines restart at each red line) | Ownership tolerance, half-up rounding and per-segment bars follow these. |
| Lane mapping in Python | `experiments/v33/lib/skeleton.py` `column_of`, `x_of` | Imported. |
| Equal-time event order, hold state, replay | `skeleton.py` `Skeleton.events` (releases before heads), `StateConfig(release_gap_ms=0)`, `ArrangementState`, `replay` | Same order and same legality policy; tests compare against `replay` and `ArrangementState`. |
| Lane freedom in TS | `src/tools/transforms.ts` `ColumnState(minGap=1)`, `fixOverlaps` | Same policy: a lane is free from `endTime + 1` ms. |
| V32 token budget estimate | `experiments/v33/data/audit.py` `TOKENS`, `token_windows`, `WINDOW_MS` | Imported for the *estimate* only; the real tokenizer runs on the owner's machine (section 5). |
| Corpus split, recording isolation | `experiments/v33/data/audit.py` (components joined by audio bytes, content, title, mapset, onsets; `split.json`, `charts.jsonl`); research held-out rule `set id % 3 == 0` (`docs/research.md`) | The audit reads either one; `final` is refused. |
| V33 skeleton decoding (V32 constrained to a skeleton) | `experiments/v33/lib/skeleton_decoding.py` `SkeletonController`, `run/generate_skeleton.py` | Source of raw V32 skeletons for the pilot. |
| Plain Arranger | `experiments/v33/model/arranger.py` `Arranger`, `arrange_window` (bidirectional note encoder + causal column decoder + legality mask); `arranger_data.py` `beat_position` (float beat phase) | Pilot baseline B; the beat-grid model replaces the float beat phase with exact (segment, tick) rows. |
| Fixed-skeleton evaluation | `experiments/v33/eval/chart_metrics.py` `skeleton_preservation`, `structure`, `column_agreement`, `bootstrap_mean`, `per_song_values`; `run/diagnostic_set.py` (failed runs stay in the counts) | Pilot metrics. |
| Repetition and cleanliness | `src/automap/repetition.ts` `measureRepetition`; `src/tools/cleanliness.ts` `dirt`; `src/analysis/modcheck.ts` | Pilot metrics (style, not legality). |
| Blind archives | `experiments/v33/eval/blind_review.py` (`anonymise`, key kept apart, `score`) | Human A/B. |
| Lane transfer from retrieved charts | `src/automap/retrieval.ts` `transferColumns` | Not used; its release convention issue (off by 1 ms) is why legality here is defined on exact ms, not on rows. |

## 2. Two representations

### A. Exact chart (`lib/gridcodec.py` `ExactChart`, `parse_exact`, `write_osu`)

* `keys`; the source text; red-line `Segment`s (exact `Fraction`s parsed from the decimal
  strings); one `Event` per hit object: integer `time`, `lane`, `release` (None for a tap,
  else the exact LN end) and `src` (its hit-object line index).
* Event ids are canonical: sorted by `(time, lane, kind, release, src)`. Chords are groups of
  equal `time` (exact onset), never of equal row.
* `write_osu(chart, events)` copies every byte of the source except hit-object lines whose
  `(time, lane, release)` changed; those keep their hitsound and sample fields. Timing points,
  SV, metadata, storyboard lines and line endings are untouched, so unchanged charts are
  byte-identical (tested).
* Not representable (reported with provenance, never dropped silently): non-mania files,
  non-integer key counts, unknown object types, non-integer times, LNs with `end <= head`.

### B. Model representation

Interchange (`GridChart`, `encode`/`decode`, `dumps`): each event as
`[id, lane, kind, head=[seg, tick, residual], release=[seg, tick, residual] | null, src]`
plus the clock (segments as exact strings, ownership, tie and rounding rules) and a
`sidecar` map `{event id: reason}`. Decoding with residuals is exact for every event.

Dense view (`DenseChart`, `build_dense`, `decode_dense`): rows x lanes, with

| channel | type | meaning |
|---|---|---|
| `attack` | u8 | NONE / TAP / LN_HEAD |
| `release` | u8 | an LN release edge in this cell |
| `sustain` | u8 | lane held after this row's edges (derived, `sustain_from_edges`) |
| `head_res`, `rel_res` | int16 | residuals (only used by the exact configuration) |
| `row_valid`, `lane_valid` | u8 | sequence padding; lanes `< K` of `K_MAX = 10` |
| `known`, `target` | u8 | context cells vs masked prediction targets (set by the task) |

Within a cell the order is release, then attack. A release and a new attack in the same row
are both kept, including a re-attack in the same lane at the same ms. An event goes to the
sidecar (and stays exact through the interchange form) when the dense view cannot hold it:
`lane_row_collision` (two attacks in one lane quantize to one row), `overlap` (an attack while
an earlier LN in the lane is held), `short_ln_collapse` (head and release in one row),
`release_collision`, `residual_overflow` (|residual| > 32767). Placement is atomic per
event. `roundtrip_dense` = dense decode + sidecar must equal the source event multiset; the
audit counts how often the sidecar is needed per key count.

Lane-free inputs (`skeleton_rows`): per row (heads, LN heads, releases, held lanes). They are
built from times, kinds and releases only, so changing any lane label leaves them unchanged
(tested). `mirror(events, K)` maps `lane -> K-1-lane`; 7K keeps lane 3.

## 3. Beat clock (`lib/beatclock.py`)

For each red line (sorted by offset, file order kept for equal offsets):
anchor `a` (ms, exact), beat length `b` (ms per quarter-note beat, exact), meter `m`,
active interval `[a, a_next)`.

```
owner(t)        = last segment with a <= t + 0.5      (first segment if none)   # redLineAt
x               = (t - a) * tpb / b                     (exact rational)
tick k          = floor(x + 1/2)                        (nearest, ties half-up)  # Math.round
                  if a + k*b/tpb >= a_next: k = floor(x), constrained            # stay in segment
                  if segment > 0 and k < 0: k = 0, constrained
grid_exact(k)   = a + k * b / tpb                       (from the anchor, never a running sum)
canonical_ms(k) = floor(grid_exact(k) + 1/2)
residual        = t - canonical_ms(k)                   (signed int)
source_ms       = canonical_ms(segment, k) + residual
```

Rows: segment 0 starts at `min(0, first needed tick)` (lead-in before the first red line);
later segments start at tick 0; a segment ends at its last tick strictly before `a_next`; the
last segment ends at the last needed tick. Global row = segment offset + tick - start. Bars
restart at each red line (`bar_position`). A guard (`MAX_ROWS`) rejects absurd tempos.

| Case | Behaviour |
|---|---|
| Tempo change at / before / after an event | Owner by the rule above; at the anchor itself the event is tick 0 of the new segment. |
| Fractional anchor (`1000.5`) | `t = 1000` is owned by it (tolerance 0.5 ms, as `redLineAt`). |
| Event or LN crossing a segment boundary | Head and release are quantized independently, each in its own owner segment; rows stay monotone. |
| Same BPM, different phase | Each segment uses its own anchor; on-phase notes get residual 0 in both. |
| Negative lead-in, nonzero offset, partial bars | Negative ticks in segment 0; partial bars simply end at the next anchor. |
| 1/16, 1/32 and other off-grid rhythms | Exact residuals; 1/16 is 1.5 ticks at 24 and 3 ticks at 48. |
| Adjacent notes rounding to one tick | Different lanes: a chord merge in the row (kept by residuals). Same lane: sidecar `lane_row_collision`. |
| Short LN (head and tail in one row) | Sidecar `short_ln_collapse`. |
| Release and re-attack in one lane at one ms | Both edges in one cell (release first); legality reports `reattack_at_release`. |
| Last event near a segment or window boundary | Nearest tick past the next anchor falls back to the floor tick (`constrained`); window membership is by row. |
| No red line, beat length `<= 0` or non-numeric | `TimingError` with reason; the chart keeps the exact layer only (exact-only fallback) and is counted as unsupported. |
| Duplicate anchors, meter `<= 0` | Reported in `timing_notes`; ownership takes the later line, ticks are unaffected. |

Inherited lines and SV never enter the clock; they are copied by `write_osu`.

Authored vs estimated timing: everything above assumes the chart's own red lines. 24 ticks
represent every subdivision whose denominator divides 24 (1/1, 1/2, 1/3, 1/4, 1/6, 1/8, 1/12,
1/24) *on an accurate clock*; it says nothing about whether a detected tempo or downbeat is
right. At 120 BPM a 24-tick step is 20.83 ms, so nearest-tick rounding alone can move a note
by up to ~10.4 ms; the audit reports signed and absolute errors separately.

Residual policy: the first fixed-skeleton pilot carries source residuals through exactly (the
skeleton is given). For free generation, zero-residual output and a learned residual head are
separate later configurations; a residual head may never change training or validation targets.

## 4. Hold state, legality and regional edits (`lib/holds.py`)

Equal-time order: all releases at t, then all attacks at t (as `Skeleton.events`).

Engine legality (the repository's existing policy; `validate`):

| Reason | Rule | Example (lane, ms) |
|---|---|---|
| `invalid_lane` | lane outside `[0, K)` | tap lane 4 in 4K |
| `nonpositive_ln` | `release <= head` | LN 10 -> 10 |
| `duplicate_attack` | two attacks in a lane at one ms | taps (1, 0), (1, 0) |
| `overlap_hold` | attack while the lane's LN has `head < t < release` | LN (1, 0->500), tap (1, 250) |
| `reattack_at_release` | attack at the ms the lane's LN releases | LN (1, 0->500), tap (1, 500) |

Legal: LN (1, 0->500) then tap (1, 501). This matches `StateConfig(release_gap_ms=0)` and
`ColumnState(minGap=1)`; on random charts with injected conflicts the number of violations
equals `replay`'s (tested). Fast jacks, hand balance, density and finger layout are style
criteria measured by the evaluation, not legality; no physical finger layout is inferred from
a lane number.

Windows: `state_at(events, t)` = holds with `head < t <= release` (a release exactly at t
belongs to the window starting at t). `window_events` returns (incoming, events with heads in
`[t0, t1)`, outgoing); the outgoing state equals the next window's incoming. The dense decoder
carries the same state across row ranges (`decode_dense(..., incoming=...)`), tested on 4K,
7K and 10K with LN-heavy fixtures.

Region edits: `region_edit(keys, events, t0, t1, replacement)` keeps every event whose head is
outside `[t0, t1)` exactly (LNs crossing a boundary keep lane and release), rejects heads
outside the region, and rejects any edit that adds a violation involving a new event, with
reasons. Nothing is repaired or dropped.

Fixed skeleton: `infeasible_onsets` reports onsets where chord size > `K - held` (exact under
this policy, because only the count of held lanes matters; equals an empty
`ArrangementState.legal_head_columns`, tested). `check_fixed_skeleton` requires the same
multiset of (head ms, release ms) and no violations.

## 5. CPU representation audit (`audit.py`)

Inputs: `--charts-jsonl W/audit/charts.jsonl --split dev` (V33 split and components),
`--data-dir RANKED --heldout` (research rule), `--osu`, or `--synthetic N`. Key scope 4-10 by
default; `final` is refused. Recordings: audio SHA-256 when the file exists, otherwise folder
+ `AudioFilename` (conservative).

Per chart and configuration (24/zero, 24/exact, 48/zero; 48/exact runs as part of the gate):
head and release error histograms (signed and absolute p50/p95/p99/max, counts over 2, 5,
10 ms), exact multiset equality and the first divergence with its segment line, sidecar
reasons, chord merges and splits, short-LN collapses, constrained ticks, new violations
created by zero-residual decoding, encode/decode seconds, interchange bytes, rows. Per section
(32/64/128 beats, identical ms intervals across configurations, taken from the 24-tick rows):
rows, padding, nonempty rows, active cells, dense bytes (fixed `K_MAX = 10` width, 5 u8
channels, plus 2 int16 residual channels in exact mode, plus row/lane masks), sparse bytes
(nonempty rows only with an int32 row index), and the V32 token *estimate*. Song-level
summary: per recording share of heads over 5 ms, mean, median and a seeded bootstrap 95% CI.
`sections.jsonl` gives each section's ms bounds so the real tokenizer can count the same
spans. Exit status 1 if the exact gate fails.

Gate: for every supported chart, 24/exact and 48/exact must reproduce the source event
multiset through the interchange form and through dense + sidecar, and the exact layer must
write the source bytes back. Sidecar use counts toward size and complexity figures.

Prior local evidence to reproduce or explain on the real split (owner's machine): 987 Ranked
validation charts; 24 ticks: heads over 5 ms 0.846% (4K) / 0.102% (7K), releases over 5 ms
1.405% / 0.047%; 48 ticks: 4K heads over 5 ms 0.008%; median 24-tick rows above a rough V32
token estimate in 4K and 7K. Compression is not claimed until the pinned tokenizer has counted
the same sections.

## 6. First learned pilot: fixed-skeleton lane placement

Same input for every arm: the original raw V32 skeleton (head ms, LN releases, chord sizes)
from the already generated dev charts, with the same audio. Arms:

1. A: raw V32 lanes on that skeleton.
2. B: plain Arranger (`experiments/v33/model/arranger.py`) on that skeleton.
3. C: small beat-grid row model (below) on that skeleton.
4. D (only if C passes): bidirectional masked refinement of C (section 7).

Training: human Ranked placements with their own audio, train split only. Targets: per-head
lane, plus the joint chord set. Row model C: one embedding per row from `skeleton_rows`,
`bar_position`, segment tempo, the cached audio frame features at the row time, and the
committed lanes of earlier rows (teacher-forced human lanes in training); a lightweight lane
interaction over `K_MAX` lanes with a K-valid mask. Chord head: score every legal lane set of
the required size (at most C(10,5) = 252 sets) so cardinality is exact; LNs inside a chord are
assigned to lanes by score with the state machine's legal set; the row's sustain mask then
comes from the edges. Backbone alternatives at a matched parameter and FLOP budget: local time
attention (2-4 beat window), sparse packing of nonempty rows with explicit gap embeddings, and
factorized time/lane attention. Dense joint cell attention is not the default: a 128-beat 7K
window is 3,072 rows and 21,504 cells at 24 ticks.

Leakage rule: future context is `skeleton_rows` and audio only. Test before training: change
future target lanes and assert identical model inputs (the lane-free half is already tested).
Mirroring (`mirror`) is an ablation, not evidence of hand balance.

Cases tracked separately: singleton heads, chords, LN heads, chords with an active hold.

Predeclared success metrics (dev split, 4K and 7K separately; 5K-10K with coverage and
uncertainty only):

| Metric | Requirement for C to "pass" |
|---|---|
| Completion; skeleton preservation (`skeleton_preservation`); legal rate (`validate`) | 100% of completed outputs keep the skeleton and are legal; failures stay in the denominator |
| Lane agreement with human on human skeletons (`column_agreement`, teacher-forced dev) | C > B, paired by song, 95% bootstrap CI of the difference above 0 |
| Skill distribution distance to Ranked (`structure`), repeated-pattern rate (`measureRepetition`), cleanliness (`dirt`), star error | C no worse than B beyond the CI; at least one strictly better |
| Blind A/B (3 archives each for 4K and 7K, same rhythm/holds/audio, fresh labels per song, key kept apart) | C preferred over B and A more often than not; ties and unplayable recorded |

Failure handling: an infeasible skeleton (`infeasible_onsets`) is a reported failure for every
arm, never repaired. Timeouts and crashes count as failures. No retries with changed settings.

Training budget to measure (not assumed): 200 optimizer updates with warmup and steady state
recorded separately; time per update, examples and scored notes per second, peak allocated
and reserved VRAM, host RAM, data loading time, power, temperatures, throttling; 32- and
64-beat windows first. Model sizes to test: 5-10M planner (later), 20-30M generator; pick
the smallest that passes.

## 7. Optional masked refinement (arm D)

Bidirectional model over the masked state, audio features and optional plan. Modes: fixed
skeleton (mask lanes only) and full chart (also attack presence, type, release). Corruptions:
independent cells, coherent row and beat blocks, region edits, fully masked; the mixture
matches the inference modes and the realized distribution of masked targets by type is logged.
Full chart mode reports attack and release precision/recall, density error and empty-row
prediction, with nonempty and empty confidence calibrated separately (or whole rows committed)
so confident silence does not use up early rounds. Each round: rank complete legal proposals
for the masked region, condition on committed prefix/suffix and boundary hold state, project
chords and hold edges through `validate`/`region_edit`, expose only consistent placements,
fixed seeds and stable tie order, bounded retries with rejected/repaired/infeasible logged.
Sweep 4, 8, 16 rounds for speed vs quality. No claim that early confident cells are musically
important until tested.

## 8. Audio cache and planner (independent stages)

Feature paths, measured separately for alignment, usefulness and throughput: a cheap baseline
(log-mel onset/energy), frozen V32 encoder features, then MERT-95M; MusicFM and Demucs only as
later ablations. Two resolutions if supported by measurements: beat-level for the planner,
compact sub-beat for the generator. Cache manifest per file: audio SHA-256, model and
preprocessing revision, frame hop, timing-map version (the clock JSON fingerprint), resampling
rule, dtype, feature shape, and causal vs centered alignment. Frame-to-row mapping is computed
from the clock at read time so a grid change does not invalidate the cache; free-generation
tests never read human timing from the held-out chart.

Storage = recordings x frames per recording x width x bytes. Example: 20,000 x (180 s, 150 BPM,
24 frames/beat = 10,800 frames) x 768 x 2 B = 332 GB; width 128 = 55 GB. Measure real
durations, compression and read throughput before scaling.

Planner (bar or beat resolution): note counts, NPS after local tempo, LN fraction, chord-size
distribution, local strain proxies (not a global star rating; any star-rater dependence is
stated), style distribution. Evaluate the generator with reference-derived plans and with
predicted plans; check silence, transitions, ramps, breakdowns, tempo changes, short songs,
and that repeated sections keep density and technique without copying lane sequences.

## 9. Evaluation and resource gates before any GPU run

Fixed recording/mapset splits, timing input, sections, difficulty conditions, seed list and
baseline version across arms. Failed outputs stay in completion counts; publish paired metrics
and metrics including failures; song-level uncertainty. Fixed-skeleton reports: completion,
exact timing and release preservation, legality, skill distance, repetition, cleanliness, star
error, 4K and 7K separately, 5K-10K with coverage and uncertainty, tradeoffs across density,
LN-heavy sections and skill types, end-to-end time including audio features and validation.
Full generation adds onset/release F1 at stated tolerances, density curves, section
consistency and timing-estimator error, against V32 with the same timing information. The
final split stays sealed until every model and threshold choice is fixed.

Target device: RTX 5060 Laptop, 8 GB VRAM, known to throttle under sustained load. A GPU pilot
needs separate authorization; it starts with PyTorch SDPA, BF16 where supported, a small
microbatch, measured checkpointing and accumulation, atomic resumable checkpoints (optimizer,
scheduler, RNG, data position, resolved config). FlashAttention and `torch.compile` are
optional and validated on the actual stack. "5x compression", "80% compute savings", "10x
throughput" and "48-72 h training" are hypotheses until measured end to end.

## 10. Preference alignment stays downstream

Only after a supervised model is legal, stable and wins the paired player test: preference
pairs from outputs that share song, skeleton and controls, scored by target difficulty error,
modcheck/cleanliness, repetition and human judgments. For a causal lane decoder, log
probabilities under the same conditions and legality masks; for masked refinement the compared
score must be defined explicitly (a denoising score is not a sequence log probability). Audit
gains against note density, hold coverage, difficult-section retention and diversity; a chart
that gets easier by losing notes is a regression in fixed-skeleton evaluation. No DPO/GRPO in
the first pilot budget.

## 11. Verified vs not verified

Verified in the cloud (CPU, synthetic fixtures only; see `README.md` for commands):

* Byte-identical exact layer and exact event round trip (interchange and dense + sidecar) at 24
  and 48 ticks on random 4K, 7K and 10K charts with tempo changes, fractional anchors,
  lead-in, SV lines, hitsounds, 1/1-1/32 subdivisions and authored off-grid notes.
* Each timing and hold edge case in sections 3 and 4 has a unit test.
* Legality counts equal V33 `replay` on random charts with injected conflicts; infeasible
  onsets equal an empty `ArrangementState` legal set.
* Window state carried across row ranges equals the whole-chart decode.
* The audit runs end to end on synthetic input, is deterministic apart from timings, refuses
  `final`, applies the held-out rule and key scope, and counts exclusions.
* Python 3.10 and 3.13.

Not verified (needs the owner's machine; no Ranked charts, audio or model weights in the cloud):

* Every real-data number: error rates, sidecar frequency, section sizes and timings on the
  Ranked dev / held-out split, and whether the prior 987-chart figures reproduce.
* Real V32 tokenizer lengths on the same sections (the audit's token count is a formula).
* Anything about model quality. No model was built or trained.
