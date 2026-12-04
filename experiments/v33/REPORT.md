# V33 report: status, findings and open questions

**Date:** 2026-12-03. **State:** the implementation and software checks are done. No
real-data run has been done yet: no audit of the real corpus, no V32 diagnostics, no
trained adapter, no generation comparison, and no human evaluation. Every number
quoted below comes from synthetic data or a random 1-layer model. None of it measures
V32 quality.

The cloud environment that built this had no GPU and could not reach the Hugging Face
Hub. It had no paired audio either. The real runs therefore happen on the owner's
machine with [RUNBOOK.md](RUNBOOK.md).

## 1. Observed problems and the choice of main hypothesis

No V32 output was generated in this environment, so no failure was *observed* in
generated charts. The points below come from reading the pinned upstream code
(`d31a634`) and maniamap's pipeline, and from checking them with the tiny model where
possible. Each one is a lead for the diagnostics, not a measured cause.

| # | Finding | Where | Effect, if it matters on real data | What was built |
| --- | --- | --- | --- | --- |
| F1 | Over-long training windows are truncated and still end with an EOS label | `data_utils.SequenceDatasetMixin._pad_and_split_token_sequence` | Dense windows teach the model to stop early. This could explain dropped notes in dense sections | Truncation count in every dev pass; `--truncated-eos ignore` |
| F2 | Decoded times are resnapped with the *sampled* SNAPPING token | upstream postprocessing | A badly sampled snap moves notes off the timing grid and can produce zero-length holds (seen with the tiny model) | Snapping derived from timing points in skeleton mode |
| F3 | With a reference chart, `compile_args_from_beatmap` copies mapper, descriptors and other metadata | `inference.py` | Metadata leaks into "timing only" runs | Timing-only neutral reference |
| F4 | Upstream dev windows never have a lookback prefix, while inference uses `lookback=0.2` | `data_utils._create_sequences` (`test=True`) | Dev CE does not measure the inference condition | `eval --prefix lookback` |
| F5 | maniamap's `train_lora.py` has no dev split (`test_dataset_end=0`) | `scripts/lora/train_lora.py` | No checkpoint selection; the last step is used by default | Dev split, step-0 baseline and a selection rule fixed before the run |
| F6 | `flip_horizontal_prob: 0.5` mirrors mania columns in training | `configs/train/v32.yaml` | Mirror invariance is learned. Hand-asymmetric layouts and left/right habits are averaged out | `--no-flip` (left unset by default, so the arms match upstream) |
| F7 | MMRS loads one audio file per beatmapset folder | `mmrs_dataset.py` | Sets with several songs pair charts with the wrong audio | The audit excludes those charts |
| F8 | Chord members are tokenised in `.osu` file order | upstream parser (stable time sort) | Identical chords become different targets, which adds noise to column CE | The audit measures `chord_file_order_ascending`; skeleton mode uses ascending order |
| F9 | `mania_column_temperature` has no effect with `types_first=False` | upstream logit warper | The column-specific temperature knob does nothing in V32 | None (maniamap already notes this) |
| F10 | maniamap's postprocessing moves jacks and unifies or varies repeated motifs | `src/ai/postprocess.ts` | The delivered chart differs from what V32 generated; delivered quality cannot be credited to V32 | `eval/deliver.ts` and raw-vs-delivered comparison |

**Provisional main hypothesis: B.** B fixes the rhythmic skeleton (onsets, counts, types
and LN durations), and the model chooses only the columns, under an explicit
active-hold state. The auxiliary mechanism is that LN/active-hold state. B was chosen
for three reasons.

- maniamap already rewrites V32's *columns* after generation (F10). That is where
  users intervene today.
- A fixed skeleton separates the two questions: whether the timing is right, and
  whether the placement is right. Comparisons across methods then do not mix them.
- It can be implemented without retraining V32 or changing its weights, and every
  arm gets the same skeleton.

**How B can be falsified (to be applied on dev before `final` is opened).** Hypothesis A
(audio/event alignment) or a preprocessing fix should replace B as the main hypothesis
if either of the following holds:

- With the shared V32 skeleton, constrained V32 columns and adapter columns show no
  better legality, LN connection or technique preservation than raw V32 and
  delivered.
- The step-3 controls show that time/type CE barely depends on audio, or that
  truncation (F1) affects a large share of windows.

Hypothesis C (cross-section context) was not implemented. The prefix control (F4) is
its cheapest first test.

## 2. Upstream compared with this experiment

| | Inherited from upstream V32, unchanged | Added or changed here (process-local; upstream files untouched) |
| --- | --- | --- |
| Model and weights | V32 mania checkpoint, tokenizer, audio encoder | Optional LoRA adapters, saved separately |
| Inference | Windows, sampling, upstream postprocessing | A logits processor in MAP windows forces skeleton tokens and allows only legal head columns. Release and sustain columns are forced. Snapping comes from timing points. The reference is neutral. An empty legal set is recorded as a failure and generation stops; nothing is removed |
| Training | `osuT5/train.py`, data pipeline, `lora_v32` settings, optimizer | Dev split, per-category CE, step-0 baseline, selection rule, resume checks, decoder-only scope, the column + other-event objective, the truncated-EOS option, audio and prefix controls |
| maniamap | Default model V32, AI pipeline, postprocessing | Nothing changed. `eval/deliver.ts` only calls `postprocessAiMap` |

Supervision is the human charts with their own audio, plus states and labels
derived deterministically from those charts. No teacher outputs, probabilities or
logits are used as targets. Reusing V32's weights, LoRA and teacher forcing with
ground-truth prefixes is not distillation. Nothing here is a claim about how V32
itself was trained.

## 3. Data, splits and manifests

`data/audit.py` groups charts into components by six relations:

- the same audio bytes
- the same mapset id
- the same normalised artist and title
- an identical skeleton
- near-identical onsets
- the same audio content, found by offset-tolerant envelope correlation, which catches re-encodes and recuts

Components are split before any windowing. A component never crosses train, dev and
final. Native 4K/7K charts are admitted first. The audit excludes:

- derived copies
- SpecialStyle charts
- invalid objects
- state violations
- missing or mismatched audio

Layouts are recorded only when supplied. On the synthetic test set, a 2-second recut
re-encode with another title was joined with its original. **Not yet run on the real
corpus.**

## 4. Reproduction

Every step, with exact commands, is in [RUNBOOK.md](RUNBOOK.md). Each run records:

- `run_manifest.json`: base revision, tokenizer and split fingerprints, objective, LoRA targets and options
- `trainable_parameters.json`: full module names
- `dev_history.jsonl`
- `selection.json`
- per-generation `report.json`: seed, overrides, timing, memory

## 5. Comparison table

| Arm | Trained steps | Dev column CE | Dev non-column CE | Completion | Legality violations | Onset F1 | Skeleton exact | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| V32 raw | 0 | not run | not run | not run | not run | not run | — | |
| V32 delivered | 0 | — | — | not run | not run | not run | — | |
| full-event LoRA (all) | not run | | | | | | | |
| full-event LoRA (decoder) | not run | | | | | | | |
| column + other objective (decoder) | not run | | | | | | | |
| shared V32 skeleton + V32 columns (new method) | 0 | — | — | not run | not run | = skeleton | not run | |
| same, without active-hold state (ablation) | 0 | — | — | not run | not run | = skeleton | not run | |
| shared V32 skeleton + adapter columns | — | — | — | not run | | | | |
| human skeleton + V32 columns (oracle timing, diagnosis only) | 0 | — | — | not run | | | | |
| V33 arranger, V32 init: shared V32 skeleton (DESIGN.md) | not run | not run | — | not run | | = skeleton | not run | |
| V33 arranger, V32 init: human skeleton (diagnosis only) | not run | — | — | not run | | = skeleton | not run | |
| V33 arranger, random init (ablation) | not run | not run | — | not run | | = skeleton | not run | |
| Stage 1 skeleton + V32 columns | not run | not run | — | not run | | = skeleton | not run | |
| Stage 1 skeleton + arranger columns (full two-stage V33) | not run | not run | — | not run | | = skeleton | not run | |

Per-song results with seed averages and bootstrap intervals over songs will come
from `diagnostic_set.py` → `metrics.json`.

## 6. Generated charts

None yet. `diagnostic_set.py` writes raw, delivered, adapter, and skeleton-arranged
`.osu` files per song and seed under the work folder, outside Git.

`eval/sections.py` lists the time ranges to compare per song (`sections.md`), and
`eval/blind_review.py` builds the anonymous kit for players and scores their ratings.

## 7. Checkpoints and adapters

None exist. Adapters will be saved under `$W/runs/<arm>/adapters/step_N/` on the
owner's machine. They are not committed.

## 8. Software checks that were run (cloud, CPU)

- **Stdlib tests:**
  - skeleton round trip
  - leakage (mirroring, file order, x jitter, random column permutations, no column field in the skeleton JSON)
  - replay of hard 4K/7K/10K patterns without false rejections
  - LN state and release rules
  - empty-legal-set reporting
  - template contract
- **PyTorch tests:**
  - the decoding controller over three window geometries, with random completion
  - the exact upstream grammar stream
  - failure recording
  - the objective's gradients
- **Upstream wiring test** (random 1-layer model, real upstream inference code):
  - 458 of 458 notes placed
  - the arranged chart equals the skeleton exactly
  - no state violations, for two window settings
  - the active-hold ablation produced 121 to 131 overlaps on the same chart, which the validity check reported
- **Training runner** (tiny model, synthetic data):
  - step-0 baseline
  - decoder-only LoRA with 0 trainable encoder parameters
  - selection
  - resume refused after a changed objective
  - with `--truncated-eos ignore`, EOS labels in truncated windows went from 4 to 0
  - audio variants changed CE, so audio is recomputed per variant
  - `--prefix lookback` changed the dev windows

- **V33 arranger** (`tests/test_arranger.py`, random weights, CPU):
  - every note is predicted in exactly one window, and prefix notes were predicted earlier
  - model inputs are identical for a chart and its mirror (no column leakage)
  - a note's legal set never depends on its own target
  - the loss ignores prefix, lookahead, padding and forced notes, and falls by more than half in 60 steps on a fixed batch
  - changing later columns does not change earlier logits (causality)
  - a whole 7K chart is arranged completely, legally and with the skeleton unchanged
  - an arranger layer computes the same function as upstream's `VarWhisperDecoderLayer` with copied weights (atol 1e-4)
  - with a random 1-layer V32: training, selection, resume refused after a changed init, and 458 of 458 notes arranged with 0 violations
  - `run_all.sh TINY=1` passed end to end with both arranger arms
- **Stage 1** (`tests/test_slots.py`, stdlib; wiring test with upstream):
  - slot charts keep the skeleton, replay cleanly, and are identical for a chart, its mirror and a column permutation
  - every head takes the lowest legal column
  - the decoding policy never bans a token of a slot chart (the data rule and the decoding rule agree), and bans heads in held slots, releases of free slots, zero-length holds and layout choices
  - free generation through upstream's loop (random 1-layer model with a scripted token walk): 88 notes, 34 holds, 0 violations with the policy; 7 violations without it
  - `run_all.sh TINY=1` passed with Stage 1 training (`--no-flip`, slot splits) and the two-stage methods

## 9. Limits and open risks

- **Chord order.** The skeleton decoder makes interchangeable chord heads take
  ascending columns. V32 learned chords in file order (F8). If real charts are rarely
  in ascending file order, the forced order is off-distribution for V32. The audit's
  `chord_file_order_ascending` answers this. If needed, `--no-canonical-chords` turns
  the rule off.
- **No new training for B.** The skeleton task has no training of its own here. The
  adapters are trained with teacher forcing on full charts (full or
  column + other-event loss). Training with skeleton tokens as input would be a
  separate step, worth doing only if the inference-time version shows a benefit.
- **Speed.** Skeleton decoding disables upstream's fast CUDA-graph loop and runs a
  Python logits processor at every step. Its cost on a GPU is unmeasured, and
  `report.json` records the time.
- **Oracle timing.** The human-skeleton condition has oracle timing. Its results must
  not be reported as better music analysis.
- **Strict release rule.** `release_gap_ms=0` rejects a head exactly at a release in
  the same column. Human replay on real charts will show whether this rejects
  legitimate charts.
- **Pretraining overlap.** The audit can show that a song is held out from *this*
  adapter's data. It cannot show that the song was absent from V32's pretraining.

## 10. Keeping V32

maniamap is unchanged and keeps using V32 by default. Nothing in this branch is
loaded by the app. To use only V32, ignore `experiments/v33/`.

## 11. Answers to the final questions (current state)

- **What was the cause, and which generation decision changed?** The cause is not yet
  measured. The change made is in column choice: given a fixed skeleton, the decoder
  may only choose legal head columns, under explicit LN state.
- **What was trained? Model name and trained steps?** Nothing has been trained on
  real data. There is no V33 model. The base is Mapperatorinator V32 at
  `74f22583`, trained steps 0.
- **Did it beat ordinary additional training?** Unknown. The comparison has not
  been run.
- **Did music alignment or placement improve, and which is unsolved?** Unknown for
  both.
- **Which key counts, layouts and techniques were checked?** Only software checks on
  synthetic 4K, 7K and 10K patterns. There is no quality evidence for any of them.
- **Is the extra compute worth it?** Unknown. Skeleton decoding is slower per token,
  and the GPU cost is unmeasured.
- **Was human evaluation done?** No, it is **pending**.
- **Keep the candidate, revise the design, or keep V32?** The evidence so far
  supports **keeping V32**. The candidate stays an experiment until the RUNBOOK
  comparisons are done.
