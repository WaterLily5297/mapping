# Handoff: continuing the V33 experiment

This file lets another assistant (or person) continue the work without the original
conversation. Read REPORT.md, RUNBOOK.md and CONTRIBUTION_PLAN.md in this folder first.

## Goal

Improve how Mapperatorinator V32 (as used by maniamap, osu!mania 4K/7K) follows the
music and places consecutive notes. Measure every improvement against V32 under the
same conditions. Do not claim any improvement before it has been measured.

## Where things are

- Repository: https://github.com/WaterLily5297/mapping
- PR #44: branch `v33-skeleton-arrangement`, stacked on PR #43 (`v33-experiment-template`). Both are unmerged.
- Upstream is pinned to OliBomby/Mapperatorinator `d31a634710945d74eb8efb72d54c0ea85a6d60c2`.
- The base model is `OliBomby/Mapperatorinator-v32` at revision `74f22583400d259bf424819e11027c17933efe54`, gamemode 3.
- All the code is in `experiments/v33/`. The README has the file map.

## State (2026-12-03)

Implemented and tested with synthetic data and a random 1-layer model only:

- **Skeleton-constrained decoding:** the timing, types and LN durations are fixed, and V32 chooses only legal columns under an explicit LN/active-hold state. It works inside upstream's real inference loop.
- **Ablation:** `--ablate-hold-state` removes the LN state.
- **Corpus audit and split:** charts are grouped by recording and chart family, and the split happens before windowing.
- **LoRA runner:** dev split, per-category CE, a step-0 baseline, a selection rule fixed before training, resume checks, decoder-only scope, the column + other-event objective, and `--truncated-eos ignore`.
- **Teacher-forcing controls:** audio shift, swap and silence, and the lookback prefix.
- **Generation comparison:** raw, delivered (maniamap `postprocessAiMap`), adapters, human skeleton, shared V32 skeleton and the ablation, with metrics and a bootstrap over songs.

Not done:

- any real-data run
- any trained adapter
- human evaluation (pending)

The current conclusion is to keep V32.

## Next step

Run on a machine with an NVIDIA GPU, the V32 weights (from the Hugging Face Hub) and
paired chart+audio data:

```bash
git clone -b v33-skeleton-arrangement https://github.com/WaterLily5297/mapping.git && cd mapping && npm ci
DATASET=/path/to/maniamap-lora-dataset bash experiments/v33/run_all.sh
```

`run_all.sh` runs RUNBOOK steps 0–7 and can be resumed. Settings are environment
variables listed at the top of the script. It ends with `~/v33/v33-results.tgz`, which
contains no audio and no charts.

Then analyse the results and update REPORT.md (sections 5, 8 and 11):

1. **Audit** (`audit/audit.json`): check the admitted counts per key count, the exclusion reasons, the share of truncated windows, and `chord_file_order_ascending`. If chords are rarely in ascending file order, compare again with `--no-canonical-chords`.
2. **Teacher forcing** (`tf/*.json`): compare time/type/column CE between correct audio and the shift, swap and silence controls; small differences mean V32 uses the audio little (that points to hypothesis A). Also compare `prefix-lookback` with correct audio, and look at the truncation counts.
3. **Training arms** (`runs/*/dev_history.jsonl`, `selection.json`): compare `full-all`, `full-dec` and `arr-dec` on the same per-category CE. Step 0 (untrained V32) may win.
4. **Generation** (`gen-dev/metrics.json`): per method, look at completion and failures, violations, onset F1, skeleton exactness, and the technique statistics. Read the per-song values and the bootstrap intervals over songs.
5. **Human review:** give `~/v33/blind-dev/` to players and keep `blind-dev.key.json` away from them. Score their ratings with `eval/blind_review.py --score`. Use `gen-dev/sections.md` to see which sections to compare.
6. **Decide B against A or C** using the falsification rules in REPORT.md §1. Fix every choice on dev. Only then run `FINAL=1` once.

## Rules that must hold

- Never merge PRs, publish releases, switch maniamap's default model, or overwrite V32 weights.
- Never commit copyrighted audio, `.osz` files or Ranked `.osu` files.
- Training targets are human charts with their own audio, plus labels derived deterministically from them. Never use teacher outputs, probabilities or logits as targets.
- Do not use the `final` split for any choice. Do not change `REGRESSION_LIMIT` after seeing dev results.
- Do not guess physical layouts. Do not use 1K charts as evidence for column choice.
- Keep failed generations in the counts. Mark human evaluation "pending" until players have done a blind review.
- Parameters the owner sets must be followed exactly. Warn when one looks wrong, but never override it.
- Do not install or change GPU drivers. Run no paid GPU and no unbounded jobs without the owner's approval.
- Code, comments, docs and PR text are in English. The owner reads progress reports in Chinese.
