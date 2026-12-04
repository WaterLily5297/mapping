# Draft PR for OliBomby/Mapperatorinator

**Title:** Add opt-in mania hold legality constraint during decoding

---

## What

This adds `mania_hold_legality` (default `false`). When it is on, decoding cannot place a
mania note or hold-note start in a column whose hold note is still held.

## Why

In the current postprocessor (`postprocessor.py`, the mania branch):

- A second `HOLD_NOTE` in a column with an open hold overwrites the first one. The first
  hold is dropped, and the only trace is an "Incomplete hold note" warning.
- A `CIRCLE` inside an open hold is written as is, so the note overlaps the hold.

Both situations come from sampling, and neither can be repaired well after generation.

## How

`ManiaHoldLegalityLogitsProcessor` (in `logit_processors.py`) works on `types_first=False`
streams, where a mania group is `TIME_SHIFT [SNAPPING] MANIA_COLUMN [HITSOUND VOLUME] TYPE`.

- It rebuilds the set of held columns from the tokens after the last SOS. A column becomes
  held on `HOLD_NOTE` or `HOLD_NOTE_SUSTAIN`, and is released on `HOLD_NOTE_END`.
- Right after a column token is sampled, if that column is held, it masks the head
  continuations: `HITSOUND`, `VOLUME`, `CIRCLE` and `HOLD_NOTE`. The group can then only
  be that hold's sustain or end.
- `HOLD_NOTE_END` is never masked, so an end for a hold started before the prompt is
  still possible.
- If masking would leave no finite logit, the row is left unchanged.
- It parses incrementally per row and resets on a new generate call.

The flag is threaded through `config.py`, `configs/inference/default.yaml`,
`processor.py`, `server.py` (`build_logits_processors`, `model_generate`),
`compiled_decode.py` and the tags in `inference.py`. With `types_first=True` it prints a
warning and does nothing.

A known limit: a hold that started before the lookback prompt and has no sustain inside
the prompt is not visible, so it is not constrained. With the V32 settings
(`sustain_interval: 8000`, inference `lookback: 0.5`, about 8.2 s), a hold that is still
active normally has a sustain or its head inside the prompt.

## Testing

- `tests/test_mania_hold_legality.py`: 8 unit tests on hand-written token streams with a
  fake tokenizer that has the same layout (masking, release, sustain, SOS reset,
  incremental parsing against a fresh parse, independent rows, fallback).
- Real inference loop (`inference.py`, CPU, `use_server=false`, a random 1-layer model
  with the real V32 tokenizer):
  - with the flag on, the processor ran on every decoding step (1171 calls)
  - with the flag off, it ran 0 times
- Simulated decoding with the real V32 tokenizer, using uniform logits over the mania
  grammar, 4000 groups, same random stream with and without the processor: heads inside
  held columns went from 1837 to 0.

Not tested:
- the trained V32 weights. I have not measured how often V32 produces these overlaps.
- the CUDA fast decoder loop
- the server path. Both use the same `build_logits_processors`.

Happy to make it default-on for mania, or to drop the config flag, if you prefer.
