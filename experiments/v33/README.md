# maniamap V33 experiment

**Status: experimental code, no trained candidate. V32 remains the working model.**
This is a maniamap research experiment based on Mapperatorinator V32, not an
upstream Mapperatorinator release. Nothing here changes maniamap's default model,
its AI pipeline or V32's weights. No adapter has been trained and no improvement
has been measured yet.

Main hypothesis (provisional, see [REPORT.md](REPORT.md)): separate the rhythmic
skeleton (onsets, note types, LN durations) from column assignment, and give the
decoder an explicit active-hold (LN) state. This is implemented as constrained
decoding inside upstream's real inference loop. The training runner, data audit and
generation comparison needed to test it are implemented as well. Real runs need a
GPU, the V32 weights and paired audio, so they run on the owner's machine with the
commands in [RUNBOOK.md](RUNBOOK.md).

## What is available

| Component | State |
| --- | --- |
| Pinned base and upstream | `lib/pinned_base.py` downloads V32 at the recipe revision and records hashes (not run in the cloud: Hub blocked) |
| Skeleton, LN/chord state machine, human replay | `lib/skeleton.py`, tested on hand-written 4K/7K/10K patterns |
| Skeleton-constrained decoding in upstream inference | `lib/skeleton_decoding.py`, `run/skeleton_arrange.py`; end-to-end with a random tiny model only |
| Corpus audit, recording/family grouping, split before windowing | `data/audit.py`, tested on synthetic audio and charts |
| Training runner (dev split, per-category CE, selection, resume checks) | `run/train_v33.py`, tested with a random tiny model on synthetic data |
| Column and column-plus-other-event loss | `lib/arrangement_objective.py`, wired into the runner |
| Teacher-forcing diagnostics (audio shift/swap/silence, prefix, truncation) | `run/train_v33.py eval` |
| Raw vs delivered vs skeleton vs adapter generation set | `run/make_diag_config.py`, `run/diagnostic_set.py`, `eval/deliver.ts`, `eval/chart_metrics.py` |
| Real-data audit, V32 diagnostics, trained adapters, comparisons | **Not run** (see RUNBOOK.md) |
| Blind review kit and scoring | `eval/blind_review.py`, `eval/sections.py`; tested on synthetic charts |
| Human (blind) evaluation | **Pending** |
| App integration and model selection | Not planned before results; V32 stays selected |

`python experiments/v33/template.py status` reports this state without importing
PyTorch or loading weights. `validate` checks the recipe contract only; it rejects
claims of trained weights, verified quality or a changed default model.

## Layout

- `recipe.json`: identity, pinned base, scope, split and selection policy, entry points.
- `lib/skeleton.py`: column-free skeleton extraction, canonical chord ids, the
  arrangement state machine (legality only, never preference) and replay.
- `lib/skeleton_decoding.py`: window planning that mirrors upstream EOS/trim rules,
  and the logits processor that forces the skeleton and restricts columns to legal ones.
- `lib/arrangement_objective.py`: separately normalised column and other-event CE.
- `lib/pinned_base.py`: fetch the pinned V32 snapshot.
- `data/audit.py`: corpus audit and component-level split; writes per-split manifests.
- `run/train_v33.py`: supervised LoRA runs and teacher-forcing diagnostics.
- `run/skeleton_arrange.py`: arrange columns for a fixed skeleton with V32 (+ adapter).
- `run/make_diag_config.py`, `run/diagnostic_set.py`: the fixed generation comparison.
- `eval/deliver.ts`: maniamap's `postprocessAiMap` on raw output (the delivered path).
- `eval/sections.py`: per-song time ranges where methods differ or break rules.
- `eval/blind_review.py`: anonymous review kit, rating sheet, separate key and scoring.
- `eval/chart_metrics.py`: completion, legality, onset/release alignment, skeleton
  preservation, technique statistics, bootstrap over songs.
- `model/arranger.py`, `model/arranger_data.py`, `model/arranger_run.py`: the V33 arranger,
  a column model built from V32's encoder and decoder layers (see `DESIGN.md`).
- `run/train_arranger.py`, `run/arrange_model.py`: train the arranger; arrange a skeleton with it.
- `lib/slots.py`, `data/make_slot_split.py`, `run/generate_skeleton.py`: Stage 1, V32 trained on
  layout-free voice-slot charts and decoded under the slot policy (see `DESIGN.md`).
- `tests/`: stdlib, PyTorch and optional upstream wiring tests.
- `CONTRIBUTION_PLAN.md`: the original plan; `REPORT.md`: findings and status;
  `RUNBOOK.md`: exact local commands; `run_all.sh`: all of them in one resumable command;
  `HANDOFF.md`: how another assistant or person continues the work;
  `DESIGN.md`: the arranger's design, training and comparisons.
- `proposals/multiaudio-dataset.patch`: an unapplied proposal for the dataset builder.

## Proposed model-level experiment

Start with the existing V32 mania checkpoint. Train LoRA parameters in decoder
attention layers; preserve the audio encoder and the original base parameters.
The proposed adapter target discovery uses complete decoder module names so
that identical short projection names in the encoder are not selected.

For already aligned decoder logits and labels, the prototype supports:

```text
columns:     mean(full-vocabulary CE at MANIA_COLUMN target positions)
arrangement: column_CE + auxiliary_weight * other_event_CE
```

The two means have separate denominators. `arrangement` is the proposed first
recipe, with an explicit auxiliary objective for timing, event types and other
tokens. `columns` is an ablation, not the default. A batch with no column targets
is rejected in columns-only mode rather than being counted as a zero-loss
optimizer step. The combined objective can use a non-column-only window.

Important implementation contracts:

1. Read `MANIA_COLUMN` bounds from the loaded tokenizer; the end is exclusive.
2. The pinned upstream dataset has already shifted input and label sequences.
   Do not shift them again or edit decoder context to implement a loss mask.
3. Keep complete inputs and labels. Select loss positions, not the softmax
   vocabulary. A column position predicting a time event should still be wrong.
4. LN heads, tails and sustain events can each have a column target. Column
   targets are not a count of notes; report sums and target counts explicitly.
5. Aggregate development CE from token sums and counts, not unweighted batch
   means. Report key counts and layouts separately.
6. Audit the actual trainable parameters after PEFT injection. Discovery alone
   does not demonstrate that the encoder is frozen.
7. Masking a loss does **not** lock timing, density or LN duration during free
   generation. Shared decoder parameters can change all of those predictions.

`run/train_v33.py` installs this objective into the function the upstream training
loop actually calls (`train_utils.forward`), and reports plain per-category CE for
every objective so they can be compared on the same numbers.

## Corpus contract

Initial scope is native 4K and 7K, with the data format retaining keys 1–18 and
explicit layouts for future expansion. 1K has no column-selection task and
must not inflate claims about arrangement learning. A key-count token alone
does not distinguish full 8K from 7K+1, or DP from EZ2AC and other wide layouts.

Each future training chart needs the matching audio recording/cut, original
`.osu` bytes, hashes, source identity, original key count, layout, mapper and
available tournament appearances. Preserve exact slot strings and separate
organizer labels, reviewed labels and classifier suggestions. Do not silently
invent unsupported model descriptors from tournament names.

`source.kind` is an evidence-backed declaration, not an automatic authorship
detector. `original_keys` means the source file's key count; it does not prove
the file is a native human chart. Keep unknown values unknown until reviewed.
The first recipe excludes AI teachers and automatic key/LN conversion targets.

An `audio_sha256` identifies bytes, not a recording across transcodes or edited
versions. Record verified recording/song relationships separately. Merge
duplicate audio, chart-family and recording relationships before splitting;
then keep each component wholly in train, dev or final. Windowing and any
allowed augmentation happen after this assignment.

**A mapset is not necessarily a song.** Tournament collections can contain
several audio files under one original set ID. The pinned MMRS loader reads
one audio file per training set; a future builder must create one correctly
paired audio group per training set and retain the original ID as provenance.
The proposed patch addresses this prerequisite but is not applied here;
`data/audit.py` instead excludes charts whose audio differs from their set's.
It retains some legacy metadata behavior, including a fallback for unknown
ranked status. It is not a complete V33 importer; adoption must also preserve
unknown values and implement the provenance contract above.

The prior tournament catalogue is research input, not a completed training
corpus. Bare `.osu` files do not supply the audio needed for this model's LoRA.
No missing audio is substituted with silence or another song.

## Implementation stages

Stages 1 to 3 (data audit and split, training connection, dev-only checkpoint
selection) and the generation-evaluation tooling for stage 4 are implemented and
tested on synthetic data. Running them on real data is the next step; see
RUNBOOK.md. Stage 5 (an explicit experimental choice in the app) waits for
results, and a V33 name never enables default replacement, merging, release
publication or overwriting V32 weights.

## Local checks

Template and configuration checks use only the Python standard library:

```bash
python experiments/v33/template.py validate
python -m unittest discover -s experiments/v33/tests -p test_template.py -v
```

The PyTorch tests (objective, decoding controller, runner pieces) need PyTorch.
Use a separate environment; these commands do not require a GPU, change drivers,
or download pretrained weights:

```bash
python -m venv /tmp/maniamap-v33-tests
/tmp/maniamap-v33-tests/bin/python -m pip install torch==2.10.0+cpu --index-url https://download.pytorch.org/whl/cpu
/tmp/maniamap-v33-tests/bin/python -m unittest discover -s experiments/v33/tests -v
```

Without PyTorch, those tests report skips; skips are not successful validation.
The upstream wiring test runs only with `MAPPERATORINATOR_DIR` set to an upstream
checkout at the pinned commit; it drives the real inference code with a random
1-layer model:

```bash
MAPPERATORINATOR_DIR=/path/to/Mapperatorinator python -m unittest discover -s experiments/v33/tests -p 'test_upstream_wiring.py' -v
```

CI runs all of these. Passing CI is software verification only; it says nothing
about musical quality.

## Upstream reference

- [V32 LoRA training configuration](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/configs/train/lora_v32.yaml)
- [Model loss and decoder inputs](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/model/modeling_mapperatorinator.py)
- [Training and evaluation loop](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/utils/train_utils.py)
- [MMRS audio grouping](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/dataset/mmrs_dataset.py)

These references identify the inspected interfaces. They are not a claim that a
real V32 training or inference run has been completed here.
