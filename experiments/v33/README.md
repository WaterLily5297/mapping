# maniamap V33 experiment template

**Status: template. V32 remains the working model.** This is a maniamap research
template based on Mapperatorinator V32, not an upstream Mapperatorinator release.
It contains no trained adapter or checkpoint, does not start training, and is not
connected to the app, CLI AI generator, existing LoRA trainer, or postprocessor.

The first proposed experiment asks whether additional supervision of column
events can improve consecutive mania arrangements while retaining the other
event predictions. Its success has not been measured on generated beatmaps.

The intended next contribution is a change to V32-based generation logic:
separate a supplied rhythmic skeleton from column assignment, with explicit
layout and long-note state. The existing loss prototype is an experimental
baseline for that work, not an implementation of the new task. See the
[logic improvement and contribution plan](CONTRIBUTION_PLAN.md) for the
hypotheses, comparisons, attribution and distinction from distillation.

## What is available

| Component | State |
| --- | --- |
| Pinned base-model and upstream references | Recorded in `recipe.json`; not downloaded by the template |
| Corpus, chart-provenance and evaluation formats | Templates; no verified training pairs included |
| Column and column-plus-other-event loss | Isolated PyTorch prototype with offline tests |
| Decoder attention target discovery | Isolated prototype; no PEFT injection performed |
| Data collection and audio pairing | Planned |
| Recording-level train/dev/final split | Planned |
| Upstream trainer connection and resume checks | Planned |
| Baseline, checkpoint selection and adapter export | Planned |
| Free-generation comparison and blind review | Planned |
| App integration and model selection | Planned; V32 stays selected |

`python experiments/v33/template.py status` reports this state without importing
PyTorch, loading model weights, or changing any V32 setting. `validate` checks
the configuration contract only. Neither command certifies a dataset or model.
There is deliberately no `train` or `infer` command in this template.

## Layout

- `recipe.json`: experiment identity, pinned base references, initial scope and
  proposed evaluation policies. Numerical settings are trial values, not tuned
  defaults. An unset regression threshold must be decided before training.
- `data/corpus.template.json`: an empty corpus and unassigned splits.
- `data/chart.example.json`: one explicitly unverified example of chart metadata.
  It is not included in the corpus and does not refer to real training files.
- `evaluation/result.template.json`: unfilled evaluation results. Unknown
  results are `null`, not zero or a fabricated success.
- `lib/arrangement_objective.py`: the isolated training-loss prototype.
- `CONTRIBUTION_PLAN.md`: proposed V32 logic improvements and the evidence needed
  to describe their contribution; none of its new generation mechanisms is wired in.
- `template.py`: read-only status and template-contract validation.
- `tests/`: configuration, mathematical loss, gradient and small adapter tests.
- `proposals/multiaudio-dataset.patch`: an unapplied prerequisite proposal for
  the existing dataset builder. It is retained for later review and is not
  installed or applied by any command in this directory.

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

The prototype exposes a forward-function factory, but nothing installs it into
the current trainer. A future integration must patch the function actually
used by the upstream training loop and keep evaluation semantics explicit.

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
The proposed patch addresses this prerequisite but is not applied here.
It retains some legacy metadata behavior, including a fallback for unknown
ranked status. It is not a complete V33 importer; adoption must also preserve
unknown values and implement the provenance contract above.

The prior tournament catalogue is research input, not a completed training
corpus. Bare `.osu` files do not supply the audio needed for this model's LoRA.
No missing audio is substituted with silence or another song.

## Implementation stages

### 1. Data preparation

Implement actual file/provenance validation and audio pairing. Build stable
recording/family groups and train/dev/final manifests, recording admitted and
rejected counts. The current contract checker does not implement these steps.

### 2. Training connection

Connect the decoder LoRA targets and the selected objective to a pinned upstream
installation. Verify tokenizer identity and parameter scope. Reject resuming
when the base, objective, split, tokenizer or target modules change. Keep
checkpoints and an untrained baseline; decide periodic evaluation frequency and
the tolerated non-column regression before the first run.

### 3. Model selection

Use dev only. Prefer better column CE subject to the declared non-column
retention gate, retain the untrained baseline if it wins, and store the selected
adapter separately from rotating resume checkpoints. No selector is implemented
by this template. A training loss curve is not a generation-quality result.

### 4. Generation evaluation

Fix audio, requested keys/layout/style/difficulty, seeds and candidate budget.
Compare `v32_raw`, `candidate_raw`, `v32_delivered`, and `candidate_delivered`.
Evaluate music correspondence, consecutive arrangements, LN connections and
skill preservation, with blind review by players familiar with the relevant
layout. Intentional jacks, repetition and hand bias are not automatically errors.
Report postprocessing edits separately. Final data must not choose checkpoints.

Also distinguish songs held out from this adapter run from songs known to be
absent from the base model's pretraining. Do not claim the latter without evidence.

### 5. Optional integration

Only after those gates pass, add an explicit experimental candidate choice and
an independently tested return to V32. A V33 name does not enable default model
replacement, merging, release publication or overwriting V32 weights.

## Local checks

Template and configuration checks use only the Python standard library:

```bash
python experiments/v33/template.py validate
python -m unittest discover -s experiments/v33/tests -p test_template.py -v
```

The isolated objective tests require PyTorch. Use a separate environment; these
commands do not require a GPU, change drivers, or download pretrained weights:

```bash
python -m venv /tmp/maniamap-v33-tests
/tmp/maniamap-v33-tests/bin/python -m pip install torch==2.10.0+cpu --index-url https://download.pytorch.org/whl/cpu
/tmp/maniamap-v33-tests/bin/python -m unittest discover -s experiments/v33/tests -v
```

Without PyTorch, objective tests explicitly report skips. Those skips are not
successful gradient validation. CI requires a working CPU PyTorch installation.
The tiny low-rank test verifies gradient flow, frozen base parameters and
serialization on synthetic tensors. It neither trains V32 nor creates V33 weights.

## Upstream reference

- [V32 LoRA training configuration](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/configs/train/lora_v32.yaml)
- [Model loss and decoder inputs](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/model/modeling_mapperatorinator.py)
- [Training and evaluation loop](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/utils/train_utils.py)
- [MMRS audio grouping](https://github.com/OliBomby/Mapperatorinator/blob/d31a634710945d74eb8efb72d54c0ea85a6d60c2/osuT5/osuT5/dataset/mmrs_dataset.py)

These references identify the inspected interfaces. They are not a claim that
this template has completed a real upstream training or inference run.
