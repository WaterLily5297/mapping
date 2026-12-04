#!/usr/bin/env python3
"""Supervised V32 LoRA runs and teacher-forcing diagnostics on recording-level splits.

Run with Mapperatorinator's Python. Training (human charts + their audio only; no
teacher outputs, probabilities or logits are used as targets):

    python experiments/v33/run/train_v33.py train --mai-dir MAI --base BASE_DIR \
        --train SPLITS/train --dev SPLITS/dev --run RUNS/full-r64 --objective full \
        --steps 300 --max-minutes 120 --eval-every 50 --seed 1 [--lora-scope decoder] [--resume]

Diagnostics (no training; V32 or V32+adapter; correct/shifted/swapped/silent audio):

    python experiments/v33/run/train_v33.py eval --mai-dir MAI --base BASE_DIR --dev SPLITS/dev \
        --out OUT.json [--adapter RUN/adapters/step_100] [--audio-variant shift:250]

Objectives: ``full`` is upstream's own loss (ordinary LoRA). ``arrangement`` and
``columns`` use ``lib/arrangement_objective.py`` (separately normalised column and
other-event CE). Every dev evaluation reports plain token-weighted CE per category
(time, snapping, column, type, hitsound/volume, EOS, other) so objectives can be
compared on the same numbers, plus how many windows upstream truncated.

What this adds on top of upstream ``osuT5/train.py`` (process-local patches only):
  * the objective, LoRA scope (``all`` = upstream short names, ``decoder`` = complete
    decoder attention module names) and a saved list of trainable parameters
  * a dev evaluation at step 0 (untrained V32) and every ``--eval-every`` steps,
    each with its adapter saved under run/adapters/, and run/selection.json that
    picks a step by a rule fixed before training (the untrained model can win)
  * a run manifest; ``--resume`` refuses a changed base, tokenizer, split, objective,
    LoRA targets or added inputs
  * truncation accounting: upstream ends an over-long window with an EOS label;
    ``--truncated-eos ignore`` drops that label (a preprocessing fix to test)
  * ``--max-minutes`` stops cleanly and still saves state
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import random
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIB = HERE.parent / "lib"
sys.path.insert(0, str(LIB))

RECIPE = json.loads((HERE.parent / "recipe.json").read_text(encoding="utf-8"))
CATEGORIES = ("time", "snapping", "column", "type", "hitsound", "volume", "eos", "other")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def q(v) -> str:
    return "'" + str(v).replace("\\", "\\\\").replace("'", "\\'") + "'"


# ----------------------------------------------------------------------------- categories


def category_ids(tokenizer, EventType):
    """Map every output token id to a category index (from the loaded tokenizer)."""
    import torch
    cat = torch.full((tokenizer.vocab_size_out,), CATEGORIES.index("other"), dtype=torch.long)

    def mark(event_type, name):
        if event_type in tokenizer.event_start:
            cat[tokenizer.event_start[event_type]:tokenizer.event_end[event_type]] = CATEGORIES.index(name)
    mark(EventType.TIME_SHIFT, "time")
    mark(EventType.SNAPPING, "snapping")
    mark(EventType.MANIA_COLUMN, "column")
    mark(EventType.HITSOUND, "hitsound")
    mark(EventType.VOLUME, "volume")
    for t in (EventType.CIRCLE, EventType.HOLD_NOTE, EventType.HOLD_NOTE_END, EventType.HOLD_NOTE_SUSTAIN):
        mark(t, "type")
    cat[tokenizer.eos_id] = CATEGORIES.index("eos")
    return cat


class DevAccumulator:
    """Token-weighted CE sums by category and by position in the window."""

    BUCKETS = (0, 128, 512, 1024, 10**9)

    def __init__(self, categories):
        self.cat = categories
        self.sums = {c: 0.0 for c in CATEGORIES}
        self.counts = {c: 0 for c in CATEGORIES}
        self.correct = {c: 0 for c in CATEGORIES}
        self.pos = {f"{a}-{b}": [0.0, 0] for a, b in zip(self.BUCKETS, self.BUCKETS[1:])}
        self.windows = 0
        self.truncated = 0

    def update(self, logits, labels, truncated=None):
        import torch
        import torch.nn.functional as F
        valid = labels.ne(-100)
        ce = F.cross_entropy(logits.float().transpose(1, 2), labels.clamp_min(0), reduction="none")
        pred = logits.argmax(-1)
        cats = self.cat.to(labels.device)[labels.clamp_min(0)]
        for i, name in enumerate(CATEGORIES):
            m = valid & cats.eq(i)
            self.sums[name] += float(ce[m].sum())
            self.counts[name] += int(m.sum())
            self.correct[name] += int((pred.eq(labels) & m).sum())
        # position of each label among the labelled tokens of its window
        order = valid.long().cumsum(1) - 1
        for (a, b), key in zip(zip(self.BUCKETS, self.BUCKETS[1:]), self.pos):
            m = valid & order.ge(a) & order.lt(b)
            self.pos[key][0] += float(ce[m].sum())
            self.pos[key][1] += int(m.sum())
        self.windows += labels.shape[0]
        if truncated is not None:
            self.truncated += int(truncated.sum())

    def result(self) -> dict:
        total_s = sum(self.sums.values())
        total_n = sum(self.counts.values())
        non_col_s = total_s - self.sums["column"]
        non_col_n = total_n - self.counts["column"]
        return {
            "ce": {c: (self.sums[c] / self.counts[c] if self.counts[c] else None) for c in CATEGORIES},
            "acc": {c: (self.correct[c] / self.counts[c] if self.counts[c] else None) for c in CATEGORIES},
            "count": dict(self.counts),
            "ce_full": total_s / total_n if total_n else None,
            "ce_non_column": non_col_s / non_col_n if non_col_n else None,
            "ce_by_label_position": {k: (s / n if n else None) for k, (s, n) in self.pos.items()},
            "windows": self.windows, "truncated_windows": self.truncated,
        }


# ----------------------------------------------------------------------------- patches


def upstream_truncates(sequence: dict, tgt_seq_len: int, max_pre_token_len: int, min_pre_token_len: int) -> bool:
    """True when upstream's ``_pad_and_split_token_sequence`` drops out-context event tokens.

    Mirrors the ``center_pad_decoder=False`` branch at the pinned commit: ``stl`` already
    counts the context SOS/EOS pair of every typed context, and the event budget ``n``
    only limits ``context["tokens"]``, so a window is cut exactly when the event count
    exceeds ``n``. A window whose event count equals the budget is complete.
    """
    stl = 1 + len(sequence["special_tokens"])
    for c in sequence["in_context"] + sequence["out_context"]:
        stl += (2 if c["add_type"] else 0) + len(c["special_tokens"])
    num_tokens = sum(len(c["tokens"]) for c in sequence["out_context"])
    num_pre = len(sequence["pre_tokens"]) if "pre_tokens" in sequence else 0
    if max_pre_token_len > 0:
        num_pre = min(num_pre, max_pre_token_len)
    return num_tokens > tgt_seq_len - stl - min(min_pre_token_len, num_pre)


def patch_dataset(truncated_eos: str, audio_variant: str | None, swap_pool: list[str], prefix: str = "upstream") -> None:
    """Truncation flag (+ optional EOS-label drop), audio variants and the prefix control, in the dataset itself.

    Upstream dev windows never carry a lookback prefix (data_utils._create_sequences sets
    it to 0 when test=True), while inference uses lookback=0.2. ``prefix="lookback"``
    gives every dev window the lookback prefix (no offset augmentation), so CE can be
    compared with and without previous-window events on the same dev split.
    """
    import numpy as np
    import torch
    from osuT5.dataset import data_utils, mmrs_dataset

    original = data_utils.SequenceDatasetMixin._pad_and_split_token_sequence

    def pad_and_split(self, sequence):
        if self.args.center_pad_decoder:
            raise RuntimeError("truncation accounting assumes center_pad_decoder=false (V32)")
        truncated = upstream_truncates(sequence, self.args.tgt_seq_len, self.args.max_pre_token_len,
                                       self.min_pre_token_len)
        out = original(self, sequence)
        if truncated and truncated_eos == "ignore":
            labels = out["labels"]
            idx = (labels == self.tokenizer.eos_id).nonzero().flatten()
            if len(idx):
                labels[idx[-1]] = -100
        out["v33_truncated"] = torch.tensor(bool(truncated))
        return out

    data_utils.SequenceDatasetMixin._pad_and_split_token_sequence = pad_and_split

    if audio_variant and audio_variant != "correct":
        load = mmrs_dataset.load_audio_file

        def load_variant(path, sample_rate, speed=1.0, normalize=True):
            if audio_variant.startswith("shift:"):
                ms = float(audio_variant.split(":", 1)[1])
                x = load(path, sample_rate, speed, normalize)
                k = int(round(ms / 1000 * sample_rate))
                return np.concatenate([np.zeros(k, x.dtype), x])[: len(x)] if k >= 0 else np.concatenate([x[-k:], np.zeros(-k, x.dtype)])
            if audio_variant == "silence":
                x = load(path, sample_rate, speed, normalize)
                return np.zeros_like(x)
            if audio_variant == "swap":
                others = [p for p in swap_pool if Path(p).resolve() != Path(path).resolve()]
                rng = random.Random(str(path))
                other = load(rng.choice(others), sample_rate, speed, normalize)
                x_len = len(load(path, sample_rate, speed, normalize))
                reps = int(math.ceil(x_len / max(1, len(other))))
                return np.tile(other, reps)[:x_len]
            raise ValueError(f"unknown audio variant {audio_variant}")

        mmrs_dataset.load_audio_file = load_variant

    if prefix == "lookback":
        create = data_utils.SequenceDatasetMixin._create_sequences

        def create_with_prefix(self, *args, **kwargs):
            if not self.test:
                return create(self, *args, **kwargs)
            # only the offset and lookback lines read self.test inside _create_sequences
            saved = (self.test, self.args.frame_offset_augment_prob, self.args.lookback_prob)
            self.test, self.args.frame_offset_augment_prob, self.args.lookback_prob = False, 0.0, 1.0
            try:
                return create(self, *args, **kwargs)
            finally:
                self.test, self.args.frame_offset_augment_prob, self.args.lookback_prob = saved

        data_utils.SequenceDatasetMixin._create_sequences = create_with_prefix
    elif prefix != "upstream":
        raise ValueError(f"unknown prefix control {prefix}")


def strip_extra(batch):
    truncated = batch.pop("v33_truncated", None)
    return batch, truncated


def dev_pass(model, dataloader, categories, seed: int, device, max_batches: int | None):
    import numpy as np
    import torch
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    acc = DevAccumulator(categories)
    model.eval()
    with torch.no_grad():
        for i, batch in enumerate(dataloader):
            if max_batches is not None and i >= max_batches:
                break
            batch = dict(batch)
            batch, truncated = strip_extra(batch)
            batch.pop("beatmap_idx", None)  # unknown ids for held-out charts, as upstream eval does
            labels = batch.pop("labels")
            batch.pop("sample_weights", None)
            batch = {k: (v.to(device) if hasattr(v, "to") else v) for k, v in batch.items()}
            out = model(**batch)
            acc.update(out.logits, labels.to(device), truncated)
    return acc.result()


# ----------------------------------------------------------------------------- manifest


def tokenizer_fingerprint(tokenizer) -> str:
    state = {"event_start": {str(k): v for k, v in tokenizer.event_start.items()},
             "event_end": {str(k): v for k, v in tokenizer.event_end.items()},
             "vocab_size_out": tokenizer.vocab_size_out, "vocab_size_in": tokenizer.vocab_size_in,
             "context_sos": {str(k): v for k, v in tokenizer.context_sos.items()}}
    return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()


def split_fingerprint(split_dir: Path) -> dict:
    meta = split_dir / "metadata.parquet"
    manifest = split_dir / "manifest.json"
    return {"path": str(split_dir.resolve()),
            "metadata_sha256": sha256_file(meta) if meta.exists() else None,
            "manifest_sha256": sha256_file(manifest) if manifest.exists() else None}


def base_fingerprint(base: Path) -> dict:
    files = {}
    for name in ("config.json", "tokenizer.json", "model.safetensors", "pytorch_model.bin", "generation_config.json"):
        p = base / name
        if p.exists():
            files[name] = sha256_file(p)
    return {"path": str(base.resolve()), "files": files}


RESUME_KEYS = ("base", "tokenizer", "train_split", "dev_split", "objective", "aux_weight", "label_smoothing",
               "lora_scope", "lora_targets", "rank", "added_inputs", "truncated_eos")


def check_resume(old: dict, new: dict) -> list[str]:
    return [k for k in RESUME_KEYS if old.get(k) != new.get(k)]


# ----------------------------------------------------------------------------- main


def compose_train_config(mai: Path, overrides: list[str]):
    from hydra import compose, initialize_config_dir
    with initialize_config_dir(config_dir=str(mai / "configs" / "train"), version_base="1.1"):
        return compose(config_name="lora_v32", overrides=overrides)


def common_overrides(a, base: str, train_dir: Path | None, dev_dir: Path) -> list[str]:
    import pandas as pd
    n_dev = int(pd.read_parquet(dev_dir / "metadata.parquet")["BeatmapSetId"].nunique())
    o = [
        f"pretrained_path={q(base)}", "pretrained_gamemode=3", f"device={a.device}", "compile=false",
        f"mixed_precision={a.precision}", f"attn_implementation={a.attn}", "data.dataset_type=mmrs",
        f"data.test_dataset_path={q(dev_dir.resolve())}", "data.test_dataset_start=0", f"data.test_dataset_end={n_dev}",
        "data.gamemodes=[3]", "logging.log_with=wandb", "logging.mode=disabled",
        "lora_metadata.ckpt_subfolders=['gamemode=3']", f"seed={a.seed}",
    ]
    if train_dir is not None:
        n_train = int(pd.read_parquet(train_dir / "metadata.parquet")["BeatmapSetId"].nunique())
        o += [f"data.train_dataset_path={q(train_dir.resolve())}", "data.train_dataset_start=0",
              f"data.train_dataset_end={n_train}"]
    else:
        o += [f"data.train_dataset_path={q(dev_dir.resolve())}", "data.train_dataset_start=0", "data.train_dataset_end=0"]
    if a.device == "cpu":
        o.append("dataloader.pin_memory=false")
    if a.no_flip:
        o.append("data.flip_horizontal_prob=0")
    return o + list(a.hydra)


def setup_upstream(mai: Path):
    os.environ.setdefault("WANDB_MODE", "disabled")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    # same import root as `python osuT5/train.py`: `osuT5` is the inner package
    sys.path.insert(0, str(mai))
    sys.path.insert(0, str(mai / "osuT5"))


def install_tiny_model() -> None:
    """Offline wiring test only: a random one-layer VarWhisper instead of V32 (see skeleton_arrange.py)."""
    import torch
    from osuT5.model.custom_transformers import configuration_varwhisper as cv
    from osuT5.model import configuration_mapperatorinator as cm
    from osuT5.utils import model_utils
    from osuT5.tokenizer import Tokenizer

    tiny = dict(d_model=64, encoder_layers=1, decoder_layers=1, encoder_attention_heads=2, decoder_attention_heads=2,
                encoder_ffn_dim=128, decoder_ffn_dim=128, num_mel_bins=128, max_source_positions=1024,
                max_target_positions=4096)
    cv.VarWhisperConfig.from_pretrained = classmethod(lambda cls, *x, **k: cls(**tiny))
    cm.WhisperConfig.from_pretrained = classmethod(lambda cls, *x, **k: cls(d_model=64, encoder_layers=1, decoder_layers=1))

    def load_model(ckpt_path, t5_args, device, **kw):
        t5_args.data.add_mapper_token = False
        t5_args.data.add_descriptors = False
        t5_args.model.do_mapper_embed = False
        tokenizer = Tokenizer(t5_args)
        torch.manual_seed(0)
        model = model_utils._get_model(t5_args, tokenizer, dtype=torch.float32, attn_implementation="sdpa")
        return model.to(device), tokenizer

    import osuT5.utils as utils_pkg
    model_utils.load_model = load_model
    utils_pkg.load_model = load_model


def run_eval(a) -> None:
    mai = Path(a.mai_dir).resolve()
    setup_upstream(mai)
    import pandas as pd
    import torch
    from omegaconf import OmegaConf
    dev = Path(a.dev)
    if a.tiny_random_model:
        install_tiny_model()
    from osuT5.event import EventType
    import osuT5.utils as U
    pool = [str(dev / "data" / r.BeatmapSetFolder / r.AudioFile) for r in pd.read_parquet(dev / "metadata.parquet").itertuples()]
    if a.audio_variant == "swap" and len({str(Path(x).resolve()) for x in pool}) < 2:
        sys.exit("--audio-variant swap needs at least two different dev recordings")
    patch_dataset(a.truncated_eos, a.audio_variant, sorted(set(pool)), a.prefix)
    cfg = compose_train_config(mai, common_overrides(a, a.base, None, dev) + ["dataloader.num_workers=0"])
    args = OmegaConf.to_object(cfg)
    shared = U.get_shared_training_state()
    device = torch.device("cuda" if a.device == "gpu" and torch.cuda.is_available() else "cpu")
    model, tokenizer = U.load_model(args.pretrained_path, args, device=device, precision=args.precision,
                                    attn_implementation=args.attn_implementation, eval_mode=True,
                                    gamemode=args.pretrained_gamemode)
    if a.adapter:
        from peft import PeftModel
        model = PeftModel.from_pretrained(model, a.adapter).to(device)
    _, dev_loader = U.get_dataloaders(tokenizer, args, shared)
    t0 = time.perf_counter()
    res = dev_pass(model, dev_loader, category_ids(tokenizer, EventType), a.seed, device, a.max_batches)
    res |= {"seconds": round(time.perf_counter() - t0, 2), "adapter": a.adapter, "audio_variant": a.audio_variant or "correct",
            "base": a.base, "tokenizer": tokenizer_fingerprint(tokenizer), "dev_split": split_fingerprint(dev),
            "seed": a.seed, "tiny_random_model": a.tiny_random_model, "extra_overrides": a.hydra, "prefix": a.prefix,
            "peak_cuda_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1) if torch.cuda.is_available() else None}
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(res, indent=2), encoding="utf-8")
    print(json.dumps({k: res[k] for k in ("ce", "ce_full", "truncated_windows", "windows")}, indent=1))
    if not res["windows"]:
        sys.exit("no dev windows were evaluated; the result above is empty")


def select_checkpoint(history: list[dict], objective: str, regression_limit: float | None) -> dict:
    """Pre-declared rule on dev: the untrained step 0 is a candidate like any other."""
    base = history[0]["dev"]
    if objective == "full":
        key = lambda h: h["dev"]["ce_full"]  # noqa: E731
        eligible = history
        rule = "min dev ce_full"
    else:
        limit = base["ce_non_column"] * (1 + regression_limit)
        eligible = [h for h in history if h["dev"]["ce_non_column"] <= limit]
        key = lambda h: h["dev"]["ce"]["column"]  # noqa: E731
        rule = f"min dev column CE subject to ce_non_column <= step0 * (1 + {regression_limit})"
    best = min(eligible, key=key)
    return {"rule": rule, "selected_step": best["step"], "selected_adapter": best.get("adapter"),
            "untrained_selected": best["step"] == 0, "candidates": [(h["step"], key(h)) for h in eligible]}


def run_train(a) -> None:
    mai = Path(a.mai_dir).resolve()
    run = Path(a.run).resolve()
    run.mkdir(parents=True, exist_ok=True)
    if a.objective != "full" and a.regression_limit is None:
        sys.exit("--regression-limit is required for arrangement/columns runs: fix it before seeing dev results")
    setup_upstream(mai)
    import pandas as pd
    import torch
    from omegaconf import OmegaConf
    if a.tiny_random_model:
        install_tiny_model()
    import train as upstream_train  # mai/osuT5/train.py
    import peft
    import osuT5.utils as U
    from osuT5.utils import train_utils
    from osuT5.event import EventType
    from arrangement_objective import decoder_target_modules, make_training_forward

    train_dir, dev_dir = Path(a.train), Path(a.dev)
    pool = [str(dev_dir / "data" / r.BeatmapSetFolder / r.AudioFile) for r in pd.read_parquet(dev_dir / "metadata.parquet").itertuples()]
    patch_dataset(a.truncated_eos, None, sorted(set(pool)))

    work = run / "upstream"
    work.mkdir(exist_ok=True)
    checkpoints = sorted((work / "checkpoints").glob("checkpoint_*"), key=lambda p: int(p.name.split("_")[1])) if (work / "checkpoints").exists() else []
    overrides = common_overrides(a, a.base, train_dir, dev_dir) + [
        f"optim.total_steps={a.steps}", f"optim.batch_size={a.batch * a.grad_acc}", f"optim.grad_acc={a.grad_acc}",
        f"optim.base_lr={a.lr}", f"lora.r={a.rank}", f"lora.lora_alpha={a.rank * 2}",
        f"checkpoint.every_steps={a.save_every}", "checkpoint.local_total_limit=2",
        f"eval.every_steps={a.eval_every}", f"eval.steps={a.eval_batches}",
        f"logging.every_steps={math.gcd(a.eval_every, 5)}",  # upstream requires eval % logging == 0
        f"dataloader.num_workers={a.workers}",
    ]
    if a.resume:
        if not checkpoints:
            sys.exit(f"--resume: no checkpoint in {work / 'checkpoints'}")
        overrides.append(f"checkpoint_path={q(checkpoints[-1])}")
    cfg = compose_train_config(mai, overrides)
    args = OmegaConf.to_object(cfg)
    label_smoothing = args.data.label_smoothing if a.label_smoothing is None else a.label_smoothing

    state = {"history": [], "t0": time.perf_counter(), "manifest": None}
    history_path = run / "dev_history.jsonl"
    if a.resume and history_path.exists():
        state["history"] = [json.loads(l) for l in history_path.read_text().splitlines() if l.strip()]

    # -- LoRA scope and trainable-parameter audit
    original_get_peft = peft.get_peft_model

    def get_peft_model(model, lora_config, *x, **k):
        if a.lora_scope == "decoder":
            lora_config.target_modules = decoder_target_modules(model)
        targets = sorted(lora_config.target_modules) if not isinstance(lora_config.target_modules, str) else [lora_config.target_modules]
        model = original_get_peft(model, lora_config, *x, **k)
        trainable = [(n, list(p.shape), p.numel()) for n, p in model.named_parameters() if p.requires_grad]
        encoder = [n for n, _, _ in trainable if ".encoder." in n]
        if a.lora_scope == "decoder" and encoder:
            raise RuntimeError(f"decoder scope but encoder parameters are trainable: {encoder[:3]}")
        (run / "trainable_parameters.json").write_text(json.dumps({
            "lora_scope": a.lora_scope, "target_modules": targets,
            "trainable_count": sum(c for _, _, c in trainable),
            "total_count": sum(p.numel() for p in model.parameters()),
            "encoder_trainable": len(encoder), "parameters": trainable}, indent=1), encoding="utf-8")
        state["targets"] = targets
        return model

    peft.get_peft_model = get_peft_model

    # -- objective
    tokenizer_holder = {}
    original_load = U.load_model

    def load_model(*x, **k):
        model, tokenizer = original_load(*x, **k)
        tokenizer_holder["tok"] = tokenizer
        return model, tokenizer

    upstream_train.load_model = load_model
    U.load_model = load_model

    upstream_forward = train_utils.forward
    objective_forward = {}

    def forward(model, batch):
        batch = dict(batch)
        batch, truncated = strip_extra(batch)
        if a.max_minutes and (time.perf_counter() - state["t0"]) / 60 > a.max_minutes and not state.get("stopping"):
            state["stopping"] = True
            print(f"[v33] --max-minutes {a.max_minutes} reached: finishing this step, then saving")
        if a.objective == "full":
            loss, stats = upstream_forward(model, batch)
        else:
            if "f" not in objective_forward:
                tok = tokenizer_holder["tok"]
                objective_forward["f"] = make_training_forward(
                    column_range=(tok.event_start[EventType.MANIA_COLUMN], tok.event_end[EventType.MANIA_COLUMN]),
                    objective=a.objective, auxiliary_weight=a.aux_weight, label_smoothing=label_smoothing)
            loss, stats = objective_forward["f"](model, batch)
            stats = {k: v for k, v in stats.items() if k in ("loss", "column_ce", "other_ce", "full_ce")}
        if truncated is not None:
            stats["truncated_share"] = truncated.float().mean()
        return loss, stats

    train_utils.forward = forward

    # -- dev evaluation, adapters, selection
    def evaluate(model, dataloader, tokenizer, step, accelerator=None):
        unwrapped = accelerator.unwrap_model(model) if accelerator is not None else model
        device = next(unwrapped.parameters()).device
        res = dev_pass(unwrapped, dataloader, category_ids(tokenizer, EventType), a.seed, device, a.eval_batches)
        adapter_dir = run / "adapters" / f"step_{step}"
        if step > 0:
            unwrapped.save_pretrained(adapter_dir)
            (adapter_dir / "maniamap-v33.json").write_text(json.dumps(
                {"step": step, "objective": a.objective, "base": a.base, "not_v32_default": True}, indent=1))
        entry = {"step": step, "dev": res, "adapter": str(adapter_dir) if step > 0 else None,
                 "minutes": round((time.perf_counter() - state["t0"]) / 60, 2)}
        state["history"].append(entry)
        with open(history_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")
        print(f"[v33] dev step {step}: column CE {res['ce']['column']}, non-column CE {res['ce_non_column']}, "
              f"truncated {res['truncated_windows']}/{res['windows']}")
        unwrapped.train()

    def eval_model(model, accelerator, dataloader, tokenizer, args_, shared):
        step = int(shared.current_train_step)
        if any(h["step"] == step for h in state["history"]):
            return
        if step > args_.optim.total_steps and state["history"] and state["history"][-1]["step"] == step - 1:
            return  # upstream's extra final eval after the loop: same weights as the last step
        evaluate(model, dataloader, tokenizer, step, accelerator)
        if state.get("stopping"):
            shared.current_train_step = args_.optim.total_steps + 1

    train_utils.eval_model = eval_model

    original_loop = train_utils.train

    def train_loop(model, train_loader, test_loader, accelerator, scheduler, optimizer, tokenizer, args_, shared, *x, **k):
        tok = tokenizer
        manifest = {
            "experiment": RECIPE["experiment"], "kind": "supervised_lora", "targets_from": "human charts + their audio",
            "teacher_outputs_used": False,
            "base": a.base, "base_files": base_fingerprint(Path(a.base)) if Path(a.base).exists() else None,
            "base_revision": a.base_revision, "upstream_commit": RECIPE["base_model"]["upstream_commit"],
            "tokenizer": tokenizer_fingerprint(tok),
            "train_split": split_fingerprint(train_dir), "dev_split": split_fingerprint(dev_dir),
            "objective": a.objective, "aux_weight": a.aux_weight if a.objective != "full" else None,
            "label_smoothing": label_smoothing, "lora_scope": a.lora_scope, "lora_targets": state.get("targets"),
            "rank": a.rank, "added_inputs": [], "truncated_eos": a.truncated_eos,
            "steps": a.steps, "batch": a.batch, "grad_acc": a.grad_acc, "lr": a.lr, "seed": a.seed,
            "regression_limit": a.regression_limit, "max_minutes": a.max_minutes,
            "flip_horizontal": not a.no_flip, "python": platform.python_version(), "torch": torch.__version__,
            "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
            "code_commit": subprocess.run(["git", "-C", str(HERE), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip(),
            "tiny_random_model": a.tiny_random_model,
        }
        mpath = run / "run_manifest.json"
        if a.resume:
            old = json.loads(mpath.read_text())
            diff = check_resume(old, manifest)
            if diff:
                raise SystemExit(f"--resume refused: changed {diff}. Start a new run directory instead.")
        mpath.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        if not state["history"]:
            evaluate(model, test_loader, tokenizer, 0, accelerator)  # untrained V32 baseline
        result = original_loop(model, train_loader, test_loader, accelerator, scheduler, optimizer, tokenizer, args_, shared, *x, **k)
        sel = select_checkpoint(state["history"], a.objective, a.regression_limit)
        sel["train_steps_completed"] = int(shared.current_train_step) - 1
        (run / "selection.json").write_text(json.dumps(sel, indent=2), encoding="utf-8")
        print(f"[v33] selection: step {sel['selected_step']} ({sel['rule']})")
        if torch.cuda.is_available():
            (run / "resources.json").write_text(json.dumps({"peak_cuda_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1),
                                                             "minutes": round((time.perf_counter() - state["t0"]) / 60, 2)}))
        return result

    train_utils.train = train_loop
    upstream_train.train = train_loop

    os.chdir(work)
    upstream_train.main.__wrapped__(cfg)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("train", "eval"):
        s = sub.add_parser(name)
        s.add_argument("--mai-dir", required=True)
        s.add_argument("--base", required=True, help="pinned local V32 snapshot (see lib/pinned_base.py) or a repo id")
        s.add_argument("--base-revision", default=RECIPE["base_model"]["revision"])
        s.add_argument("--dev", required=True)
        s.add_argument("--device", choices=["gpu", "cpu"], default="gpu")
        s.add_argument("--precision", choices=["bf16", "fp16", "no"], default="bf16")
        s.add_argument("--attn", default="sdpa")
        s.add_argument("--seed", type=int, default=33)
        s.add_argument("--truncated-eos", choices=["upstream", "ignore"], default="upstream")
        s.add_argument("--no-flip", action="store_true", help="disable upstream's horizontal (column mirror) augmentation")
        s.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)
        s.add_argument("hydra", nargs="*", help="extra Hydra overrides")
    t = sub.choices["train"]
    t.add_argument("--train", required=True)
    t.add_argument("--run", required=True)
    t.add_argument("--objective", choices=["full", "arrangement", "columns"], required=True)
    t.add_argument("--aux-weight", type=float, default=RECIPE["objective"]["auxiliary_weight"])
    t.add_argument("--label-smoothing", type=float, default=RECIPE["objective"]["label_smoothing"],
                   help="default: recipe.json (same for every arm; upstream's v32 train config uses 0.2)")
    t.add_argument("--regression-limit", type=float, default=None,
                   help="allowed relative rise of dev non-column CE for selection (arrangement/columns)")
    t.add_argument("--lora-scope", choices=["all", "decoder"], default="all")
    t.add_argument("--rank", type=int, default=64)
    t.add_argument("--steps", type=int, default=300)
    t.add_argument("--batch", type=int, default=4)
    t.add_argument("--grad-acc", type=int, default=8)
    t.add_argument("--lr", type=float, default=4e-4)
    t.add_argument("--eval-every", type=int, default=50)
    t.add_argument("--eval-batches", type=int, default=200)
    t.add_argument("--save-every", type=int, default=50)
    t.add_argument("--max-minutes", type=float, default=None)
    t.add_argument("--workers", type=int, default=2)
    t.add_argument("--resume", action="store_true")
    e = sub.choices["eval"]
    e.add_argument("--out", required=True)
    e.add_argument("--adapter", default=None)
    e.add_argument("--audio-variant", default=None, help="correct | shift:MS | swap | silence")
    e.add_argument("--max-batches", type=int, default=None)
    e.add_argument("--prefix", choices=["upstream", "lookback"], default="upstream",
                   help="upstream: dev windows without a previous-window prefix; lookback: every window with it")
    a = p.parse_args()
    if a.cmd == "train":
        run_train(a)
    else:
        run_eval(a)


if __name__ == "__main__":
    main()
