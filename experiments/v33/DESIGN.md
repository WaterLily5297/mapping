# V33: changes to V32 itself (the arranger and Stage 1)

Status: the arranger and Stage 1 are implemented and tested with synthetic charts and a random 1-layer V32 only.
Nothing has been trained on real data. No claim of improvement is made here.

## Why change the model

V32 writes one left-to-right token stream per window: for every note it emits a time
shift, a snap, a column, a hitsound, a volume and a type. Three properties of that design
limit how it places consecutive notes:

1. **The column is decided before the model has seen the rest of the rhythm.** When V32
   picks the column of note *n*, notes *n+1…* do not exist yet. A human arranges a
   pattern (a jack, a trill, a stair) knowing the rhythm that follows.
2. **Rhythm and column share one softmax stream and one loss.** Column tokens are a small
   share of the stream, and errors in timing change what every later column token is
   conditioned on.
3. **Long notes are tracked only implicitly.** Nothing in the decoder state says which
   columns are held, so a head can land inside an active hold. maniamap repairs this
   after generation.

The wrapper approach on `v33-skeleton-arrangement` (a logits processor and LoRA) keeps
V32's decoder as it is. The arranger replaces V32's column decision with a model whose
structure addresses 1–3 directly, while reusing V32's audio encoder and decoder weights.

## Architecture

```
 raw audio (16 kHz, 16.376 s window)
        │
        ▼
 V32 audio encoder (mel → VarWhisper encoder)      frozen, or fine-tuned at a lower LR
        │ audio states (T × 768)
        ▼
 ┌──────────────── note encoder (bidirectional) ────────────────┐
 │ one position per note head: column-free features             │
 │ (beat/measure phase, deltas, LN length, chord size/index,    │
 │  active holds, density, BPM, keys, window position),         │
 │ snap, type, key count, role (prefix/predict/lookahead),      │
 │ fixed column for prefix notes                                │
 │ self-attention over all notes + cross-attention to audio     │
 └──────────────────────────────────────────────────────────────┘
        │ note states
        ▼
 ┌──────────────── column decoder (causal over notes) ──────────┐
 │ input = note state + embedding of the previous note's column │
 │ causal self-attention + cross-attention to audio             │
 └──────────────────────────────────────────────────────────────┘
        │ logits over columns
        ▼
 legality mask from the explicit LN/chord state machine (lib/skeleton.py)
        │
        ▼
 column of each head; times, types and LN ends are copied from the skeleton
```

- Every layer in both stacks has the exact parameter layout of a V32 decoder layer
  (`self_attn.Wqkv`, `self_attn.Wo`, `cross_attn.Wq/Wkv/Wo`, RMSNorms, `fc1`, `fc2`),
  with RoPE in self-attention as in V32. The note encoder simply drops the causal mask.
- `tests/test_arranger.py::V32LayerEquivalence` checks that an arranger layer computes
  the same function as upstream's `VarWhisperDecoderLayer` given copied weights.

How this addresses the three limits:

1. The note encoder sees the full rhythm of the window, including a 20% lookahead whose
   columns are not yet decided, before any column is chosen.
2. Rhythm is an input (the skeleton), not an output. The loss is only on columns, and
   only on notes with more than one legal column.
3. Held columns are an input feature and a hard mask. Illegal columns get −∞ logits,
   so an LN overlap cannot be produced and needs no repair.

## Windows

A window is 16 376 ms, the same span as V32's mel window. It has three parts:

| part      | share | columns                       | loss |
|-----------|-------|-------------------------------|------|
| prefix    | 20%   | fixed (from the previous window, or the human chart in training) | no |
| predict   | 60%   | predicted                     | yes  |
| lookahead | 20%   | hidden; rhythm visible        | no   |

Windows advance by the predict span, so every note is predicted exactly once
(`test_every_note_is_predicted_once_and_prefix_was_predicted_before`).

## Weight transfer from V32

`init_from_v32` copies V32 decoder layers by name and shape:
note encoder ← the first `--encoder-layers` decoder layers, column decoder ← the last
`--decoder-layers`. It raises on any missing weight or shape mismatch and writes
`init_report.json`. The new embeddings and the output head start random.

The ablation `--init random` trains the same architecture from random weights. If it
matches `--init v32` on dev, the transfer from V32 is not doing anything.

## Training

`run/train_arranger.py` trains on the audited train split (4K and 7K by default, 1K
refused). Targets are the human chart's columns only. No teacher outputs are used.

- AdamW with cosine decay and warmup; `--audio-encoder train` uses `--encoder-lr`.
- Dev NLL, accuracy and uniform-over-legal NLL per key count every `--eval-every` steps,
  on a fixed set of dev windows.
- `selection.json` picks the minimum dev NLL. Step 0 is a candidate.
- `--resume` refuses when the base, splits, init, layer counts, keys or seed changed.
- `--max-minutes` bounds every run.

## Inference

`run/arrange_model.py` arranges a given skeleton (from a human chart, or from V32's own
raw output). It keeps times, types and LN ends exactly, writes `arranged.osu` and a
report with `skeleton_exact`, a replay of the result and timing/memory. A head with no
legal column is recorded as a failure. Nothing is repaired or dropped.

## Comparisons (run_all.sh step 5b)

All on the same dev songs, through `run/diagnostic_set.py` and `eval/chart_metrics.py`:

| method                         | skeleton            | columns                     |
|--------------------------------|---------------------|-----------------------------|
| `skel_human_v32`               | human               | V32 under the legality mask |
| `skel_human_arranger`          | human               | arranger (V32 init)         |
| `skel_human_arranger-randinit` | human               | arranger (random init)      |
| `skel_raw_v32`                 | V32's raw output    | V32 under the legality mask |
| `skel_raw_arranger`            | V32's raw output    | arranger                    |

`skel_raw_arranger` is also included in the blind review kit. Column accuracy against
the human chart is reported but is not the decision metric, because many arrangements
are good. The decision uses the rules in REPORT.md §1 and the blind review.

## Stage 1: the skeleton model (run_all.sh step 5c)

The arranger fixes the column decision. Stage 1 changes what V32 itself is trained to
generate: rhythm and polyphony, without layout.

**Voice slots.** `lib/slots.py` rewrites every training chart so each head takes the
lowest slot that is legal at its time. A slot is legal when it is not held by an active
hold, not used by another head of the same chord, and not released at that instant.
Slots are written where columns go, so the following all stay as they are:

- V32's tokenizer, grammar and vocabulary
- the pairing of a hold's end with its head (same column token)
- the upstream training and inference code

But a slot carries no layout. A chart, its mirror and any column permutation give the
same slot chart (`tests/test_slots.py`). The column tokens become deterministic given
the rhythm, so the training signal V32 gets is about when notes happen, how many there
are at once, and how long they are held.

**Data.** `data/make_slot_split.py` copies an audited split. It rewrites the `.osu`
files, symlinks the audio, and keeps `metadata.parquet`, so star ratings stay those of
the real charts. It never drops a chart silently.

**Training.** This is the same supervised runner as the other arms (`train_v33.py
--objective full --lora-scope all`) on the slot splits, with `--no-flip`, because
mirroring would turn slot 0 into the highest column. Selection is by minimum dev CE on
the slot dev split, and step 0 can win. On an 8 GB GPU this is LoRA (rank 64), not a full
fine-tune. V32's own weights are never written.

**Decoding.** `run/generate_skeleton.py` runs upstream's own inference loop with
`SlotPolicy` as the last logits processor:

- at a column step, only the lowest free slot (for a head) or a held slot (for its
  sustain or release) is allowed
- after a held slot, only a sustain or release is allowed
- after a free slot, a sustain or release is not allowed
- a hold cannot be released at the time it starts

Holds that started before the prompt are recovered from upstream's decoded context.
The policy and the data rule agree token by token: the policy never bans a token of any
slot chart, which `tests/test_slots.py` checks. The output is a legal chart whose
columns are slots. Only its skeleton is used.

**The 2×2 comparison** on the same songs and seeds:

| skeleton \ columns | V32 | arranger |
|---|---|---|
| V32 | `v32_raw` | `skel_raw_arranger` |
| Stage 1 | `skel_stage1_v32` | `v33_stage1_arranger` (the full two-stage V33) |

Rhythm effects (onset F1, density, hold statistics) are read along the rows. Column
effects are read along the columns. `stage1_stage1/` holds the Stage 1 outputs
themselves, which are not candidates because their columns are slots.

Tested so far (CPU, random 1-layer V32, a scripted token walk for the random model):

- the policy kept free generation legal: 88 notes, 34 holds, 0 violations
- the same run without the policy had 7 violations
- slot charts replay cleanly and are layout-free
- `TINY=1 run_all.sh` passed with Stage 1 training and both two-stage methods

None of this says anything about quality.

## Not done yet

- A beat-relative time representation. Stage 1 keeps V32's 10 ms time tokens plus its
  SNAPPING tokens, so the vocabulary is unchanged.
- A full fine-tune option for Stage 1, for GPUs with more memory than 8 GB.
- Song-level memory: a summary of the whole song available to every window.
- Preference tuning from blind-review ratings.

## Commands

```bash
PY=python; V=experiments/v33
$PY $V/run/train_arranger.py --mai-dir $MAI --base $W/base \
   --train $W/audit/splits/train --dev $W/audit/splits/dev --run $W/runs/arranger \
   --init v32 --steps 3000 --max-minutes 120
$PY $V/run/arrange_model.py --mai-dir $MAI --base $W/base \
   --arranger $(jq -r .selected_checkpoint $W/runs/arranger/selection.json) \
   --skeleton-osu SONG.osu --audio SONG.mp3 --out out/song
```

`run_all.sh` runs both arranger arms (`ARRANGER_STEPS`, `ARRANGER_ABLATION=1`).
