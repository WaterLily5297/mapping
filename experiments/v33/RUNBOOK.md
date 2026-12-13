# V33 runbook: exact local commands

Everything below runs on your own machine, in order. Nothing here changes maniamap's
default model, its Mapperatorinator install, its virtual environment, or the GPU
driver. Each step writes to `$W`; nothing is written into the repository. Copyrighted
audio, `.osz` and Ranked `.osu` files stay outside Git.

Every run has a step limit and a time limit. Stop after any step whose output looks
wrong and keep the files: a failed run is a result too.

## One command

`DATASET=/path/to/maniamap-lora-dataset bash experiments/v33/run_all.sh` runs steps 0 to 7 below
in order, can be resumed, and prints every setting it uses. The steps below are the same commands
run by hand.

## 0. Variables and checks

```bash
export REPO=~/mapping                    # this repository, branch v33-skeleton-arrangement
export W=~/v33                           # work folder (outside the repo)
export PY=${MAPPERATORINATOR_PYTHON:-$HOME/.local/share/maniamap/Mapperatorinator/.venv/bin/python}
export MAI=$W/mai                        # a separate upstream checkout, pinned below
mkdir -p $W

git clone https://github.com/OliBomby/Mapperatorinator.git $MAI
git -C $MAI checkout d31a634710945d74eb8efb72d54c0ea85a6d60c2

nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv
$PY -c "import torch, transformers, peft, hydra, slider, numpy; print(torch.__version__, torch.cuda.is_available(), transformers.__version__, peft.__version__)"
$PY -c "import torchaudio, pandas, pyarrow, rosu_pp_py; print('ok')"
ffmpeg -version | head -1; df -h $W
```

`$PY` is only used to *run* code; nothing is installed into it. If an import fails,
make a separate environment rather than changing maniamap's:

```bash
python3 -m venv $W/venv
grep -v -E '^(pywebview|pyqtwebengine)' $MAI/requirements.txt > $W/req.txt
$W/venv/bin/pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128  # RTX 50xx needs CUDA 12.8+
$W/venv/bin/pip install -r $W/req.txt
export PY=$W/venv/bin/python
```

The software checks (no model, no GPU):

```bash
cd $REPO
python3 experiments/v33/template.py validate
$PY -m unittest discover -s experiments/v33/tests -v
MAPPERATORINATOR_DIR=$MAI $PY -m unittest discover -s experiments/v33/tests -p 'test_upstream_wiring.py' -v
```

### 8 GB GPUs (for example RTX 5060 8 GB)

These are estimates from the model sizes. Nothing has been measured on such a card yet.
Check `peak_cuda_mb` after the pilot (`runs/pilot/resources.json`) and in each run's
`selection.json`.

| Job | What it holds in memory | Suggested setting |
| --- | --- | --- |
| LoRA arms (steps 4–5) | V32 (~200M parameters) in bf16, small adapters, activations of up to 2560 tokens | `BATCH=2 GRAD_ACC=16` (same effective batch of 32 as the default 4 × 8) |
| Arranger, frozen audio encoder (step 5b) | 8 trainable V32-sized layers (~75M) with AdamW ≈ 1.2 GB, plus the frozen encoder | default `--batch 8` |
| Arranger, `--audio-encoder train` | + the 12-layer encoder (~85M) and its activations | `--batch 4` |
| Stage 1 full fine-tune (not built yet) | ~200M parameters with fp32 AdamW ≈ 3.2 GB, plus activations | batch 1–2 with gradient checkpointing and accumulation |

- Close maniamap and other GPU programs during runs. The desktop also uses part of the 8 GB.
- `run_all.sh` step 0 now runs one bf16 kernel on the GPU. An RTX 50xx card with a PyTorch
  build older than CUDA 12.8 fails there with an install hint, not hours later.
- These settings are suggestions. Whatever you set is used as given. If a run runs out of
  memory, it stops with the CUDA error. Then delete that run's folder and the `.done`
  marker for it, and use the smaller setting for every arm, so all arms stay comparable.

## 1. Pin V32

```bash
$PY $REPO/experiments/v33/lib/pinned_base.py --out $W/base
cat $W/base/base_manifest.json | head -20
```

This downloads `OliBomby/Mapperatorinator-v32` at revision
`74f22583400d259bf424819e11027c17933efe54` (the mania checkpoint) into `$W/base` and records
SHA-256 hashes. maniamap's own cache and default model are not touched. Pass `$W/base`
(the snapshot root) as `--base` everywhere: training, eval and every generation runner
load its `gamemode=3` folder and check it against `base_manifest.json` (a changed file
stops the run).

## 2. Audit and split the data

Use the paired data you already have (charts **with their audio**). If it is not yet a
maniamap LoRA dataset:

```bash
cd $REPO && npx tsx src/cli.ts lora-dataset /path/to/maps-or-folders -o $W/dataset --keys 4,7
```

Then audit, split by recording/chart family, and build the metadata for each split:

```bash
$PY $REPO/experiments/v33/data/audit.py --dataset $W/dataset --out $W/audit --seed 33 --dev 0.15 --final 0.15 --keys 4,7
for s in train dev final; do $PY $REPO/scripts/lora/build_metadata.py $W/audit/splits/$s; done
python3 -c "import json; a=json.load(open('$W/audit/audit.json')); [print(k, a[k]) for k in ('charts_found','admitted_first_scope','components_admitted','splits_admitted','exclusion_reasons','problems','split_warnings','multi_audio_sets')]"
```

Read `audit.json` before training. Check that `split_warnings` is empty, that
`exclusion_reasons` look right, and how many charts have
`charts_with_window_over_2048_map_tokens` (truncated windows). The `final` split is
not used until step 6.

## 3. V32 diagnostics without training (teacher forcing)

```bash
T=$REPO/experiments/v33/run/train_v33.py
E="--mai-dir $MAI --base $W/base --dev $W/audit/splits/dev --seed 33"
mkdir -p $W/tf
for v in correct shift:-250 shift:250 shift:1000 swap silence; do
  $PY $T eval $E --audio-variant $v --out $W/tf/audio-$v.json
done
$PY $T eval $E --prefix lookback --out $W/tf/prefix-lookback.json
$PY $T eval $E --truncated-eos ignore --out $W/tf/truncated-eos-ignore.json
```

Each JSON has token-weighted CE and accuracy per category (time, snapping, column,
type, hitsound/volume, EOS), CE by label position, and truncation counts. What they
test:

- **Audio controls.** If CE for time/type barely rises under `shift`, `swap` or
  `silence`, V32 is not using the audio much at those positions (hypothesis A).
- **Prefix control.** Upstream dev windows have no previous-window prefix, but
  inference uses one (`lookback=0.2`). `prefix-lookback` measures that condition.
- **Truncation.** `truncated_windows` shows how often upstream cut a window and
  still placed an end-of-sequence label.

## 4. Pilot run (bounded)

First a short pilot, to measure speed and memory and to check that saving and
resuming work:

```bash
C="--mai-dir $MAI --base $W/base --train $W/audit/splits/train --dev $W/audit/splits/dev --seed 1"
$PY $T train $C --run $W/runs/pilot --objective full --lora-scope decoder \
  --steps 10 --eval-every 5 --save-every 5 --eval-batches 20 --max-minutes 15
cat $W/runs/pilot/resources.json
$PY $T train $C --run $W/runs/pilot --objective full --lora-scope decoder \
  --steps 10 --eval-every 5 --save-every 5 --eval-batches 20 --max-minutes 15 --resume
```

If it runs out of memory, lower `--batch` and raise `--grad-acc` by the same factor.
Use `--precision fp16` on GPUs without bf16. Record any such change; it applies to
every arm.

## 5. The training arms (same data, steps, seed, limits)

```bash
C="--mai-dir $MAI --base $W/base --train $W/audit/splits/train --dev $W/audit/splits/dev --seed 1 \
   --steps 300 --eval-every 50 --save-every 50 --max-minutes 120"
$PY $T train $C --run $W/runs/full-all --objective full --lora-scope all
$PY $T train $C --run $W/runs/full-dec --objective full --lora-scope decoder
$PY $T train $C --run $W/runs/arr-dec  --objective arrangement --lora-scope decoder --regression-limit 0.05
```

- `full-all`: ordinary LoRA with upstream's `lora_v32` targets (encoder and decoder).
- `full-dec`: the same loss, decoder only (parameter-matched to `arr-dec`).
- `arr-dec`: the existing column + other-event objective.
- `--regression-limit 0.05` is a **proposed** value: dev non-column CE may rise at most
  5% over untrained V32 for a checkpoint to be selectable. Change it before the run if
  you want another value. It must not be changed after seeing dev results.

Each run writes `run_manifest.json`, `trainable_parameters.json`, `dev_history.jsonl`,
`adapters/step_N/` and `selection.json`. `selection.json` can select step 0 (no
adapter); that is a valid result.

Optional, only if step 3 showed many truncated windows:

```bash
$PY $T train $C --run $W/runs/full-dec-trunc --objective full --lora-scope decoder --truncated-eos ignore
```

### 5b. The V33 arranger (a change to V32 itself, see DESIGN.md)

```bash
A="--mai-dir $MAI --base $W/base --train $W/audit/splits/train --dev $W/audit/splits/dev --max-minutes 120"
$PY $REPO/experiments/v33/run/train_arranger.py $A --run $W/runs/arranger --init v32 --steps 3000
$PY $REPO/experiments/v33/run/train_arranger.py $A --run $W/runs/arranger-randinit --init random --steps 3000
```

`arranger-randinit` is the ablation of the V32 weight transfer. Each run writes
`run_manifest.json`, `init_report.json`, `dev_history.jsonl`, `ckpt/step_N.pt` and
`selection.json` (minimum dev NLL; step 0 can win). Add the selected checkpoints to the
diagnostic config under `"arrangers"` (run_all.sh does this) to get the
`skel_human_arranger*` and `skel_raw_arranger*` methods in step 6.

### 5c. Stage 1: rhythm and polyphony without layout (see DESIGN.md)

```bash
python3 $REPO/experiments/v33/data/make_slot_split.py $W/audit/splits/train $W/slot/train
python3 $REPO/experiments/v33/data/make_slot_split.py $W/audit/splits/dev   $W/slot/dev
$PY $T train $C --run $W/runs/stage1 --train $W/slot/train --dev $W/slot/dev \
   --objective full --lora-scope all --no-flip
```

(`--train`/`--dev` after `$C` replace the real splits.) In step 6 add
`"stage1": {"stage1": "<selected_adapter from runs/stage1/selection.json, or null>"}` to
the diagnostic config (run_all.sh does this). That adds `stage1_stage1/` (the Stage 1
outputs) and the methods `skel_stage1_v32` and `v33_stage1_<arranger>`, which complete the
2×2 comparison with `v32_raw` and `skel_raw_<arranger>`. `STAGE1=0` skips this step.

## 6. Generation comparison (raw, delivered, skeleton, adapters)

```bash
D=$REPO/experiments/v33/run
$PY $D/make_diag_config.py --audit $W/audit --split dev --keys 4,7 --per-keys 8 \
  --mai-dir $MAI --base $W/base --seeds 1,2,3 --out $W/diag-dev.json
# add the selected adapters (skipped when a run selected step 0)
python3 - <<EOF
import json
cfg = json.load(open("$W/diag-dev.json"))
cfg["adapters"] = {}
for run in ("full-all", "full-dec", "arr-dec"):
    sel = json.load(open(f"$W/runs/{run}/selection.json"))
    if sel["selected_adapter"]:
        cfg["adapters"][run] = sel["selected_adapter"]
json.dump(cfg, open("$W/diag-dev.json", "w"), indent=1)
print(cfg["adapters"])
EOF
cd $REPO && $PY $D/diagnostic_set.py --config $W/diag-dev.json --out $W/gen-dev
```

To record physical layouts, write `{"<chart_id>": "LLLxRRR"}` for the charts you know,
and pass it with `--layouts`. Unknown layouts stay unknown.

This writes, for every song and seed: V32 raw, delivered (maniamap's
`postprocessAiMap`), each adapter raw, the human skeleton with V32 columns (oracle
timing; diagnosis only), the shared V32 skeleton with V32 columns, the same skeleton
without active-hold state (ablation), and the same skeleton with each adapter's
columns. Then `cases/*.json` and `metrics.json` (per-song values, seeds averaged per
song, bootstrap intervals over songs). Every planned run stays in the counts as `ok`,
`failed` or `not_run` (a prerequisite was missing). `onset_f1` scores a missing chart
as 0; `onset_f1_ok_only` and `vs_v32_raw` (songs where both methods have a chart) show
quality apart from failures. Re-running the same command resumes: finished runs and
runs that already failed are not started again (delete a run's folder to retry it),
and a method whose input is missing (no V32 raw chart, no complete Stage 1 skeleton)
is listed as `not_run`.

Do the last comparison on `final` only after fixing every choice on dev:

```bash
$PY $D/make_diag_config.py --audit $W/audit --split final --keys 4,7 --per-keys 8 \
  --mai-dir $MAI --base $W/base --seeds 1,2,3 --out $W/diag-final.json
# same adapters block as above, then:
cd $REPO && $PY $D/diagnostic_set.py --config $W/diag-final.json --out $W/gen-final
```

### Sections and blind review

```bash
python3 $REPO/experiments/v33/eval/sections.py --gen $W/gen-dev        # -> gen-dev/sections.md
python3 $REPO/experiments/v33/eval/blind_review.py --gen $W/gen-dev --out $W/blind-dev \
  --methods v32_raw,v32_delivered,skel_raw_v32,adapter_arr-dec --include-human --osz
# after players return their ratings.csv files:
python3 $REPO/experiments/v33/eval/blind_review.py --score r1.csv,r2.csv --key $W/blind-dev.key.json
```

`sections.md` lists, per song and seed, the time ranges where methods differ most or
break rules, so reviewers know where to look. The blind kit renames charts to
"Chart A/B/..." and neutralises the metadata. Its key is written next to the kit,
not inside it. The kit contains audio, so keep it private.

## 7. What to send back

Please send back these small files. They contain no audio and no chart files:

```bash
cd $W && tar czf v33-results.tgz base/base_manifest.json audit/audit.json audit/split.json tf/ \
  runs/*/run_manifest.json runs/*/trainable_parameters.json runs/*/dev_history.jsonl runs/*/selection.json \
  runs/*/resources.json gen-dev/metrics.json gen-dev/runs.jsonl gen-final/metrics.json gen-final/runs.jsonl
```

Keep the generated `.osu` files locally for a blind listening/play review. Human
evaluation is **pending** until that review is done.

## 8. Reading the results

1. Audit (`audit/audit.json`): admitted counts per key count, exclusion reasons, the share of
   truncated windows and `chord_file_order_ascending`. If chords are rarely in ascending file
   order, compare again with `--no-canonical-chords`.
2. Teacher forcing (`tf/*.json`): time, type and column CE with the correct audio against the
   shift, swap and silence controls. Small differences mean V32 uses the audio little
   (hypothesis A in REPORT.md). Also compare `prefix-lookback` and the truncation counts.
3. Training arms (`runs/*/dev_history.jsonl`, `selection.json`): `full-all`, `full-dec` and
   `arr-dec` on the same per-category CE; step 0 (untrained V32) may win. For `arranger` and
   `arranger-randinit`, compare dev column NLL with `uniform_nll`; if `--init v32` does not beat
   `--init random`, the V32 transfer adds nothing.
4. Generation (`gen-dev/metrics.json`): completion and the `failed` / `not_run` counts,
   violations, onset F1 (failures scored as 0) and `onset_f1_ok_only`, `vs_v32_raw`, skeleton
   exactness and technique statistics, per song and with the bootstrap intervals.
5. Blind review: score the returned ratings with `eval/blind_review.py --score`.
6. Decide with the falsification rules in REPORT.md §1. Make every choice on dev, then run
   `FINAL=1` once.

## Fixed rules of the experiment

- Training targets are human charts with their own audio and labels derived deterministically
  from them, never another model's outputs or logits.
- The `final` split is not used for any choice. `REGRESSION_LIMIT` is not changed after dev
  results exist (the Train tab warns about it, `src/train/plan.ts`).
- Physical layouts are not guessed, and 1K charts are not evidence for column choice.
- Failed generations stay in the counts. Human evaluation is "pending" until a blind review is
  done.
- Nothing here changes maniamap's default model or overwrites V32 weights.
