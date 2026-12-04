# Experiment: V32 without its osu!standard, taiko and catch parts

**Status: code ready, nothing measured on the real model yet.** Nothing here changes
maniamap's default pipeline, its Mapperatorinator install or V32's weights.

Question: maniamap only makes mania charts, but V32 is a model for all four osu!
gamemodes. If we remove what only standard, taiko and catch need, does mania output
get better, faster or lighter on an 8 GB GPU?

This is done at inference time. Retraining a mania-only model is out of scope here.

## What "the other gamemodes" are in V32 today

Read from upstream Mapperatorinator at the pinned commit
`d31a634710945d74eb8efb72d54c0ea85a6d60c2`:

1. **Two checkpoints.** `OliBomby/Mapperatorinator-v32` has an all-gamemode checkpoint
   at the repository root and a `gamemode=3` (mania) checkpoint in a subfolder.
   `auto_select_gamemode_model` (default on) makes `gamemode=3` use the subfolder.
   Since upstream commit `737ce1d` ("use base model for timing generation"),
   `should_load_separate_timing_model` in `inference.py` also loads the **root
   all-gamemode checkpoint** and uses it for the timing pass whenever timing is
   generated (no `in_context=[TIMING]`). maniamap runs without a reference chart hit
   this path, so two V32-sized models are loaded and the all-gamemode one writes the
   BPM and offset.
2. **One shared vocabulary.** Both checkpoints use the same tokenizer. Of V32's 4,097
   output tokens, 1,232 can only describe standard, taiko or catch objects: `POS`
   (957), `POS_REFINE` (256), `NEW_COMBO`, spinner, slider head/anchors/end, slider
   and spinner sustains, drumroll and denden. Mania uses `MANIA_COLUMN`, `CIRCLE`,
   `HOLD_NOTE*`, hitsound, volume, timing and scroll speed tokens. Upstream never
   blocks the other tokens during mania decoding.

Removing the rows of those 1,232 tokens from the embedding and output layers is not
worth trying: at whisper-small width (768) that is about 1.9 M parameters, under 1%
of an 866 MB checkpoint, and the vocabulary layers are not where time or memory go.
The transformer layers are shared by all gamemodes and cannot be split without
retraining.

## The four arms

`run_compare.py` runs each arm in its own Python process, with the same audio, keys,
stars, seed and maniamap's V32 settings (`src/ai/mapperatorinator.ts`, `src/ai/decoding.ts`):

| Arm | Checkpoints loaded | Std/taiko/catch tokens |
| --- | --- | --- |
| `stock` | `gamemode=3` for notes + root all-gamemode for timing (what maniamap does now) | allowed |
| `vocab` | same as `stock` | never sampled (`mania_only_vocab=true`) |
| `weights` | `gamemode=3` only, also for timing (`model_path=<.../gamemode=3>`) | allowed |
| `both` | `gamemode=3` only | never sampled |

`mania_only_vocab` is added by `mania-only-vocab.patch`, an opt-in upstream flag
(default off, `gamemode=3` only). Its logits processor masks the 1,232 tokens in every
generate path and keeps on-device totals of the probability that fell on them and how
often one of them was the top choice. If those numbers are near zero, the mask
changes nothing in practice.

Per run the script records wall time (including model loading), peak CUDA memory
(`torch.cuda.max_memory_allocated` / `max_memory_reserved`), peak RAM, whether the
all-gamemode model was loaded, note/hold/non-mania object counts, the first BPM, the
mask statistics and a SHA-256 of the chart's timing points and hit objects (metadata
is excluded because it names the model path). `--repeat 2` checks that each arm is
reproducible.

## Run it (on your machine, GPU)

Uses a separate, pinned Mapperatorinator checkout, so maniamap's own install stays
as it is. The Python environment from `maniamap setup ai` is reused.

```bash
MAI_PY=~/.local/share/maniamap/Mapperatorinator/.venv/bin/python   # maniamap's AI environment
mkdir -p ~/mania-only && cd ~/mania-only
git clone https://github.com/OliBomby/Mapperatorinator.git
cd Mapperatorinator
git checkout d31a634710945d74eb8efb72d54c0ea85a6d60c2
git am /path/to/mapping/experiments/mania-only/mania-only-vocab.patch
"$MAI_PY" -m unittest tests/test_mania_only_vocab.py -v        # CPU, a few seconds
cd ~/mania-only

# one song, all four arms, twice each (reproducibility); about 8 V32 runs
"$MAI_PY" /path/to/mapping/experiments/mania-only/run_compare.py \
  --mai-dir ~/mania-only/Mapperatorinator \
  --audio /path/to/song.mp3 --keys 7 --stars 4 --seed 1 --repeat 2 \
  --out ~/mania-only/results/song1
```

- The `weights` arms find the `gamemode=3` folder in the Hugging Face cache that
  `maniamap setup ai` filled. Pass `--mania-weights /path/to/gamemode=3` to use another.
- The `stock` arms load the root checkpoint too. If it is not cached yet, upstream
  downloads it (about the same size as the mania one), as a normal maniamap run would.
- Extra upstream settings go at the end and apply to every arm, for example
  `device=cuda` or `precision=bf16`.
- If an arm runs out of memory on 8 GB, that is a result: it shows in `summary.md`
  as failed, with the log in `<arm>/log.txt`.

Repeat for a few songs with different keys and tempos (for example 4K, 7K and 10K;
one steady BPM, one with tempo changes). Then send back the `summary.md` and
`summary.json` of each song. The generated `.osu` files can be opened in maniamap to
compare by eye and by playing; do not commit them.

## How to read the results

- **Memory and speed:** `stock` vs `weights`. Dropping the all-gamemode checkpoint
  should lower peak VRAM and load time. `vocab` vs `stock` shows the cost of the mask
  (expected to be negligible).
- **Timing:** `weights` writes the BPM and offset with the mania checkpoint instead of
  the all-gamemode one. Upstream chose the all-gamemode model for timing on purpose,
  so this can get worse: check the first BPM against the song's real BPM, and listen.
- **Mask:** `masked top tokens / steps` and the mean masked probability. Near zero
  means V32 already stays in mania and the mask is only a safety net; a clear value
  means the mask changes which tokens are sampled, so compare the charts.
- **Determinism:** each arm should show the same chart hash across repeats.

## Not verified

- Nothing has run on the real V32 weights, real audio or a GPU (the cloud has none of
  them and cannot reach the Hugging Face Hub). Every claim about time, memory or chart
  quality is open until the runs above come back.
- `mania-only-vocab.patch` applies to the pinned commit on its own. It conflicts with
  `upstream-contrib/mania-hold-legality` (both extend the same functions); apply only
  one at a time.

## Verified in the cloud (CPU)

- The patch applies to the pinned commit with `git am`; `tests/test_mania_only_vocab.py`
  (6 tests) passes with the real V32 tokenizer layout: exactly the 1,232 token ids
  above are masked, mania/timing/scroll-speed/special tokens are not, statistics are
  right, the processor is only added when the flag is on.
- `tests/test_run_compare.py`: chart counting and arm overrides; and all four arms end
  to end through upstream's real inference loop with a random one-layer model
  (offline): the flag reaches decoding only in the `vocab` and `both` arms, no arm
  emits non-mania objects, and every arm gives the same chart twice. CI runs both
  (`.github/workflows/mania-only.yml`).

## Files

- `mania-only-vocab.patch`: one commit (`git format-patch`) against the pinned upstream.
- `run_compare.py`: the four-arm runner.
- `tests/test_run_compare.py`: tests for the runner.
