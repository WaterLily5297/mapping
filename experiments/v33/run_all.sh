#!/usr/bin/env bash
# One command for the whole V33 comparison (RUNBOOK.md steps 0-7), resumable.
#
#   DATASET=~/v33/dataset bash experiments/v33/run_all.sh
#
# DATASET is a maniamap LoRA dataset (manifest.json + data/, charts WITH their audio),
# e.g. made with:  npx tsx src/cli.ts lora-dataset /path/to/maps -o ~/v33/dataset --keys 4,7
#
# Optional settings (defaults in brackets; every value used is printed and saved):
#   W [~/v33]  PY [maniamap's Mapperatorinator python]  STEPS [300]  MAX_MINUTES [120 per arm]
#   EVAL_EVERY [50]  REGRESSION_LIMIT [0.05, proposed; fix it before the run]  KEYS [4,7]
#   PER_KEYS [8 songs per key count]  SEEDS [1,2,3]  BATCH [4]  GRAD_ACC [8]  PRECISION [bf16]
#   FINAL [0; 1 also runs the held-out final comparison, only once every choice is fixed]
#   ARRANGER_STEPS [3000]  ARRANGER_ABLATION [1]  STAGE1 [1: train and compare the Stage 1 skeleton model]
#
# Each finished step leaves $W/.done/<step>; re-running skips it, and an interrupted
# training arm resumes from its last checkpoint (the runner refuses a changed setup).
# Nothing is installed, maniamap's default model and V32 weights are not touched, and
# every training arm has a step limit and a time limit.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
V33=$REPO/experiments/v33
W=${W:-$HOME/v33}
PY=${PY:-${MAPPERATORINATOR_PYTHON:-$HOME/.local/share/maniamap/Mapperatorinator/.venv/bin/python}}
MAI=${MAI:-$W/mai}
UPSTREAM_COMMIT=d31a634710945d74eb8efb72d54c0ea85a6d60c2
STEPS=${STEPS:-300}; MAX_MINUTES=${MAX_MINUTES:-120}; EVAL_EVERY=${EVAL_EVERY:-50}
REGRESSION_LIMIT=${REGRESSION_LIMIT:-0.05}; KEYS=${KEYS:-4,7}; PER_KEYS=${PER_KEYS:-8}; SEEDS=${SEEDS:-1,2,3}
BATCH=${BATCH:-4}; GRAD_ACC=${GRAD_ACC:-8}; PRECISION=${PRECISION:-bf16}; FINAL=${FINAL:-0}
TINY=${TINY:-0}  # software smoke test with a random 1-layer model; results mean nothing
: "${DATASET:?set DATASET to a maniamap LoRA dataset folder (charts with their audio)}"
DATASET=$(cd "$DATASET" && pwd)

mkdir -p "$W/.done" "$W/logs"
log() { printf '\n[v33 %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
done_() { [ -e "$W/.done/$1" ]; }
mark() { touch "$W/.done/$1"; }

T=$V33/run/train_v33.py
if [ "$TINY" = 1 ]; then
  BASE=tiny
  XT=(--tiny-random-model --device cpu --precision no)
  XTRAIN=(--rank 4 --batch 1 --grad-acc 2 --eval-batches 2 --workers 0)
  XHYDRA=(optim.name=adamw)
  STEPS=${STEPS_TINY:-4}; EVAL_EVERY=2
else
  BASE=$W/base
  XT=(--precision "$PRECISION")
  XTRAIN=(--batch "$BATCH" --grad-acc "$GRAD_ACC")
  XHYDRA=()
fi

python3 - "$W/settings.json" <<EOF
import json, sys
json.dump({"repo": "$REPO", "repo_commit": "$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)",
           "dataset": "$DATASET", "python": "$PY", "mai": "$MAI", "steps": $STEPS, "max_minutes": $MAX_MINUTES,
           "eval_every": $EVAL_EVERY, "regression_limit": $REGRESSION_LIMIT, "keys": "$KEYS", "per_keys": $PER_KEYS,
           "seeds": "$SEEDS", "batch": $BATCH, "grad_acc": $GRAD_ACC, "precision": "$PRECISION", "tiny": $TINY},
          open(sys.argv[1], "w"), indent=1)
EOF
log "settings: $(cat "$W/settings.json" | tr -d '\n ')"
log "REGRESSION_LIMIT=$REGRESSION_LIMIT is fixed for this run; do not change it after seeing dev results"

# 0. environment and pinned upstream checkout -------------------------------------------
if ! done_ env; then
  log "0/7 checks"
  [ -x "$PY" ] || { echo "python not found: $PY (set PY=...)"; exit 1; }
  if [ ! -d "$MAI/.git" ]; then git clone https://github.com/OliBomby/Mapperatorinator.git "$MAI"; fi
  git -C "$MAI" fetch -q origin "$UPSTREAM_COMMIT" 2>/dev/null || true
  git -C "$MAI" checkout -q "$UPSTREAM_COMMIT"
  command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv | tee "$W/logs/gpu.txt" || echo "no nvidia-smi"
  "$PY" -c "import torch, transformers, peft, hydra, slider, numpy, pandas, pyarrow, rosu_pp_py; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())" | tee "$W/logs/env.txt"
  if [ "$TINY" != 1 ]; then  # the GPU must run a kernel, not just be visible (RTX 50xx needs a CUDA 12.8+ PyTorch build)
    "$PY" - <<'PYEOF' 2>&1 | tee "$W/logs/gpu-check.txt"
import sys, torch
if not torch.cuda.is_available():
    sys.exit("no CUDA device visible to PyTorch " + torch.__version__)
cap = torch.cuda.get_device_capability(0)
arch = torch.cuda.get_arch_list()
print("device", torch.cuda.get_device_name(0), "capability", cap, "vram_gb", round(torch.cuda.get_device_properties(0).total_memory / 2**30, 1))
print("torch", torch.__version__, "cuda", torch.version.cuda, "arch", arch)
try:
    x = torch.ones(256, 256, device="cuda", dtype=torch.bfloat16)
    torch.cuda.synchronize(); print("kernel ok", float((x @ x)[0, 0]))
except Exception as e:
    hint = " RTX 50xx (capability 12.0) needs PyTorch built with CUDA 12.8 or newer, e.g. pip install torch --index-url https://download.pytorch.org/whl/cu128" if cap[0] >= 12 else ""
    sys.exit(f"CUDA kernel failed: {e}.{hint}")
PYEOF
    [ "${PIPESTATUS[0]}" = 0 ] || { echo "GPU check failed, see $W/logs/gpu-check.txt"; exit 1; }
  fi
  command -v ffmpeg >/dev/null || { echo "ffmpeg is needed by the audit"; exit 1; }
  (cd "$REPO" && python3 "$V33/template.py" validate >/dev/null && "$PY" -m unittest discover -s experiments/v33/tests >"$W/logs/tests.txt" 2>&1) \
    || { echo "software tests failed, see $W/logs/tests.txt"; exit 1; }
  mark env
fi

# 1. pinned V32 ----------------------------------------------------------------------
if [ "$TINY" != 1 ] && ! done_ base; then
  log "1/7 pinned V32 -> $W/base"
  "$PY" "$V33/lib/pinned_base.py" --out "$W/base" | tee "$W/logs/base.txt"
  mark base
fi

# 2. audit, split, metadata ----------------------------------------------------------
if ! done_ audit; then
  log "2/7 audit and split"
  "$PY" "$V33/data/audit.py" --dataset "$DATASET" --out "$W/audit" --seed 33 --dev 0.15 --final 0.15 --keys "$KEYS" \
    | tee "$W/logs/audit.txt"
  for s in train dev final; do "$PY" "$REPO/scripts/lora/build_metadata.py" "$W/audit/splits/$s" >>"$W/logs/audit.txt" 2>&1; done
  python3 - "$W/audit/audit.json" <<'EOF'
import json, sys
a = json.load(open(sys.argv[1]))
for k in ("charts_found", "admitted_first_scope", "components_admitted", "splits_admitted", "exclusion_reasons", "split_warnings"):
    print(f"  {k}: {a.get(k)}")
if a.get("split_warnings"):
    sys.exit("split warnings: add independent recordings before training (see audit.json)")
EOF
  mark audit
fi

E=(--mai-dir "$MAI" --base "$BASE" --dev "$W/audit/splits/dev" --seed 33 "${XT[@]}")
# 3. teacher-forcing diagnostics of untrained V32 -----------------------------------------
if ! done_ tf; then
  log "3/7 V32 diagnostics (audio controls, prefix, truncation)"
  mkdir -p "$W/tf"
  MB=(); [ "$TINY" = 1 ] && MB=(--max-batches 2)
  for v in correct shift:-250 shift:250 shift:1000 swap silence; do
    [ -e "$W/tf/audio-$v.json" ] || "$PY" "$T" eval "${E[@]}" "${MB[@]}" --audio-variant "$v" --out "$W/tf/audio-$v.json" >>"$W/logs/tf.txt" 2>&1 \
      || { log "eval $v failed (kept as a result; see logs/tf.txt)"; echo "{\"failed\": \"$v\"}" > "$W/tf/audio-$v.json"; }
  done
  [ -e "$W/tf/prefix-lookback.json" ] || "$PY" "$T" eval "${E[@]}" "${MB[@]}" --prefix lookback --out "$W/tf/prefix-lookback.json" >>"$W/logs/tf.txt" 2>&1
  [ -e "$W/tf/truncated-eos-ignore.json" ] || "$PY" "$T" eval "${E[@]}" "${MB[@]}" --truncated-eos ignore --out "$W/tf/truncated-eos-ignore.json" >>"$W/logs/tf.txt" 2>&1
  python3 - "$W/tf" <<'EOF'
import json, pathlib, sys
for p in sorted(pathlib.Path(sys.argv[1]).glob("*.json")):
    r = json.load(open(p)); ce = r.get("ce") or {}
    if r.get("failed") or not r.get("windows"):
        print(f"  {p.stem:24s} FAILED or empty"); continue
    print(f"  {p.stem:24s} ce_full={r['ce_full']:.4f} time={ce.get('time')} column={ce.get('column')} "
          f"truncated={r.get('truncated_windows')}/{r.get('windows')}")
EOF
  mark tf
fi

C=(--mai-dir "$MAI" --base "$BASE" --train "$W/audit/splits/train" --dev "$W/audit/splits/dev" --seed 1 "${XT[@]}" "${XTRAIN[@]}")
train_arm() {  # name, then runner options; resumes if a checkpoint exists
  local name=$1; shift
  done_ "arm-$name" && return 0
  local resume=(); [ -e "$W/runs/$name/run_manifest.json" ] && resume=(--resume)
  log "training arm $name (<= $STEPS steps, <= $MAX_MINUTES min)"
  "$PY" "$T" train "${C[@]}" --run "$W/runs/$name" --steps "$STEPS" --eval-every "$EVAL_EVERY" \
    --save-every "$EVAL_EVERY" --max-minutes "$MAX_MINUTES" "${resume[@]}" "$@" "${XHYDRA[@]}" 2>&1 | tee "$W/logs/train-$name.txt"
  [ -e "$W/runs/$name/selection.json" ] || { echo "arm $name did not finish; re-run this script to resume"; exit 1; }
  mark "arm-$name"
}

# 4. pilot ---------------------------------------------------------------------------
if [ "$TINY" != 1 ] && ! done_ pilot; then
  log "4/7 pilot (10 steps, 15 min) to check memory, saving and resume"
  P=(--run "$W/runs/pilot" --objective full --lora-scope decoder --steps 10 --eval-every 5 --save-every 5 --eval-batches 20 --max-minutes 15)
  "$PY" "$T" train "${C[@]}" "${P[@]}" 2>&1 | tee "$W/logs/pilot.txt"
  "$PY" "$T" train "${C[@]}" "${P[@]}" --resume 2>&1 | tee -a "$W/logs/pilot.txt"
  cat "$W/runs/pilot/resources.json" 2>/dev/null || true
  mark pilot
fi

# 5. training arms -------------------------------------------------------------------
log "5/7 training arms"
train_arm full-all --objective full --lora-scope all
train_arm full-dec --objective full --lora-scope decoder
train_arm arr-dec --objective arrangement --lora-scope decoder --regression-limit "$REGRESSION_LIMIT"

# 5b. the V33 arranger: a column model built from V32's own layers (see model/arranger.py)
ARRANGER_STEPS=${ARRANGER_STEPS:-3000}; ARRANGER_ABLATION=${ARRANGER_ABLATION:-1}
arranger_run() {  # name, then options
  local name=$1; shift
  done_ "arranger-$name" && return 0
  local resume=(); [ -e "$W/runs/$name/run_manifest.json" ] && resume=(--resume)
  log "training $name (<= $ARRANGER_STEPS steps, <= $MAX_MINUTES min)"
  local xa=(); [ "$TINY" = 1 ] && xa=(--tiny-random-model --device cpu --precision no --batch 2 --eval-every 2 --warmup 1)
  [ "$TINY" != 1 ] && xa=(--precision "$PRECISION")
  local steps=$ARRANGER_STEPS; [ "$TINY" = 1 ] && steps=4
  "$PY" "$V33/run/train_arranger.py" --mai-dir "$MAI" --base "$BASE" --train "$W/audit/splits/train" \
    --dev "$W/audit/splits/dev" --run "$W/runs/$name" --keys "$KEYS" --steps "$steps" --max-minutes "$MAX_MINUTES" \
    "${resume[@]}" "${xa[@]}" "$@" 2>&1 | tee "$W/logs/train-$name.txt"
  [ -e "$W/runs/$name/selection.json" ] || { echo "$name did not finish; re-run this script to resume"; exit 1; }
  mark "arranger-$name"
}
arranger_run arranger --init v32
[ "$ARRANGER_ABLATION" = 1 ] && arranger_run arranger-randinit --init random

# 5c. Stage 1: V32 learns rhythm and polyphony on voice-slot charts (lib/slots.py, DESIGN.md)
STAGE1=${STAGE1:-1}
if [ "$STAGE1" = 1 ]; then
  for s in train dev; do
    [ -e "$W/slot/$s/slot_report.json" ] || python3 "$V33/data/make_slot_split.py" "$W/audit/splits/$s" "$W/slot/$s" \
      | tee "$W/logs/slot-$s.txt"
  done
  # the same runner and settings as the other arms; the later --train/--dev override the real splits.
  # --no-flip: mirroring would turn slot 0 into the highest column
  train_arm stage1 --train "$W/slot/train" --dev "$W/slot/dev" --objective full --lora-scope all --no-flip
fi

# 6. generation comparison -----------------------------------------------------------
gen() {  # split
  local split=$1
  done_ "gen-$split" && return 0
  log "6/7 generation comparison on $split"
  local base_opt=(); [ "$TINY" != 1 ] && base_opt=(--base "$W/base")
  "$PY" "$V33/run/make_diag_config.py" --audit "$W/audit" --split "$split" --keys "$KEYS" --per-keys "$PER_KEYS" \
    --mai-dir "$MAI" "${base_opt[@]}" --seeds "$SEEDS" --out "$W/diag-$split.json" ${LAYOUTS:+--layouts "$LAYOUTS"}
  python3 - "$W/diag-$split.json" "$W/runs" <<'EOF'
import json, pathlib, sys
cfg_path, runs = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
cfg = json.loads(cfg_path.read_text())
cfg["adapters"] = {}
for run in ("full-all", "full-dec", "arr-dec"):
    sel = json.loads((runs / run / "selection.json").read_text())
    print(f"  {run}: selected step {sel['selected_step']} ({sel['rule']})")
    if sel["selected_adapter"]:
        cfg["adapters"][run] = sel["selected_adapter"]
cfg["arrangers"] = {}
for run in ("arranger", "arranger-randinit"):
    p = runs / run / "selection.json"
    if p.exists():
        sel = json.loads(p.read_text())
        print(f"  {run}: selected step {sel['selected_step']} ({sel['rule']})")
        cfg["arrangers"][run] = sel["selected_checkpoint"]
p = runs / "stage1" / "selection.json"
if p.exists():
    sel = json.loads(p.read_text())
    print(f"  stage1: selected step {sel['selected_step']} ({sel['rule']})")
    cfg["stage1"] = {"stage1": sel["selected_adapter"]}  # None: step 0, V32 under the slot policy
cfg_path.write_text(json.dumps(cfg, indent=1))
EOF
  [ "$TINY" = 1 ] && python3 -c "import json,sys; p=sys.argv[1]; c=json.load(open(p)); c['tiny_metadata_dir']=sys.argv[2]; json.dump(c, open(p,'w'), indent=1)" \
    "$W/diag-$split.json" "$W/audit/splits/dev"
  local only=(); [ "$TINY" = 1 ] && only=(--only skel-human,stage1,metrics --tiny-random-model)
  (cd "$REPO" && "$PY" "$V33/run/diagnostic_set.py" --config "$W/diag-$split.json" --out "$W/gen-$split" "${only[@]}") \
    2>&1 | tee "$W/logs/gen-$split.txt"
  python3 "$V33/eval/sections.py" --gen "$W/gen-$split" | tee -a "$W/logs/gen-$split.txt"
  mark "gen-$split"
}
gen dev
if [ "$FINAL" = 1 ]; then gen final; else log "final split not run (FINAL=1 runs it once every choice is fixed)"; fi

# 7. results archive (no audio, no charts) ---------------------------------------------
if [ "$TINY" != 1 ] && [ ! -d "$W/blind-dev" ]; then
  methods=v32_raw,v32_delivered,skel_raw_v32
  [ -d "$W/gen-dev/skel_raw_arranger" ] && methods="$methods,skel_raw_arranger"
  [ -d "$W/gen-dev/v33_stage1_arranger" ] && methods="$methods,v33_stage1_arranger"
  for run in full-dec arr-dec; do [ -d "$W/gen-dev/adapter-$run" ] && methods="$methods,adapter_$run"; done
  python3 "$V33/eval/blind_review.py" --gen "$W/gen-dev" --out "$W/blind-dev" --methods "$methods" --include-human --osz \
    || log "blind kit not built (see output above)"
fi
log "7/7 packing results"
(cd "$W" && tar czf v33-results.tgz --ignore-failed-read settings.json logs/gpu.txt logs/env.txt \
   $(ls base/base_manifest.json audit/audit.json audit/split.json 2>/dev/null) tf \
   $(ls runs/*/run_manifest.json runs/*/init_report.json runs/*/trainable_parameters.json runs/*/dev_history.jsonl runs/*/selection.json runs/*/resources.json 2>/dev/null) \
   $(ls slot/*/slot_report.json gen-*/metrics.json gen-*/runs.jsonl gen-*/sections.json gen-*/sections.md 2>/dev/null)) 2>/dev/null || true
log "done: $W/v33-results.tgz (send this back). Generated .osu files stay in $W/gen-*/."
log "blind review: give $W/blind-dev/ to players (it contains audio: keep it private); keep $W/blind-dev.key.json away from them"
