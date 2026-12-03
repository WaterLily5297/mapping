# V33 arranger: a change to V32 itself

Status: implemented and tested with synthetic charts and a random 1-layer V32 only.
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

## Not done yet

- Stage 1: fine-tuning V32 to emit only the rhythmic skeleton (time, type, LN length)
  with a beat-relative representation, so that timing is learned without column tokens.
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
