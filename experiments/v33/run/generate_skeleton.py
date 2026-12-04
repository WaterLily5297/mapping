#!/usr/bin/env python3
"""Stage 1: generate a rhythmic skeleton with V32 (+ a Stage 1 adapter) under the slot policy.

Run with Mapperatorinator's Python:

    python experiments/v33/run/generate_skeleton.py --mai-dir MAI --audio AUDIO --keys 7 --out OUT \
        --seed 1 [--base BASE] [--lora STAGE1_ADAPTER] [hydra overrides, e.g. difficulty=4.5 lookback=0.2]

Upstream's own inference loop generates the MAP context. ``SlotPolicy`` (lib/slots.py)
restricts it so that every head takes the lowest free voice slot and every sustain or
release names a held slot. The output is therefore a legal chart whose columns are
slots, not a layout: a Stage 1 adapter trained on data/make_slot_split.py data learns
rhythm and polyphony only. run/arrange_model.py then chooses the columns.

Outputs in OUT: stage1.osu (slot columns), skeleton.json, report.json (status, counts,
policy statistics, the replay check, timings). An empty or unparsable output is a
failure, not a skeleton with zero notes.

``--no-slot-policy`` is the ablation (plain upstream decoding, same seed).
``--tiny-random-model`` (tests only) uses a random 1-layer model, and adds a scripted
token driver so that the random model emits mania groups; it tests the wiring and
the policy, never quality.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import resource
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
if "--tiny-random-model" in sys.argv:
    os.environ["HF_HUB_OFFLINE"] = "1"
sys.path.insert(0, str(HERE.parent / "lib"))
sys.path.insert(0, str(HERE))

from pinned_base import checkpoint_dir  # noqa: E402
from skeleton import extract_skeleton, parse_osu, replay  # noqa: E402
from skeleton_arrange import base_fingerprint, install_tiny_random_model, sha256, timing_only_reference  # noqa: E402


def make_processors(state: dict):
    import torch
    from transformers import LogitsProcessor

    class SlotLogitsProcessor(LogitsProcessor):
        def __init__(self, policy):
            self.policy = policy

        def __call__(self, input_ids, scores):
            ids = input_ids[0].tolist()
            self.policy.feed(ids)
            banned = self.policy.banned(ids[-1] if ids else None)
            if banned:
                masked = scores[0].clone()
                for r in banned:
                    masked[r.start:r.stop] = -torch.inf
                if torch.isfinite(masked).any():
                    scores[0] = masked
                else:
                    state["fallbacks"] += 1  # recorded; the row keeps its scores
            return scores

    class TinyDriver(LogitsProcessor):
        """Tests only: replace a random model's scores with a mania grammar walk."""

        def __init__(self, t, keys, gen):
            self.t, self.keys, self.gen = t, keys, gen

        def __call__(self, input_ids, scores):
            t = self.t
            ids = input_ids[0].tolist()
            last = ids[-1] if ids else None
            times = [i for i in ids[max((k for k, v in enumerate(ids) if v in t.sos_ids), default=0):] if i in t.time]
            now = times[-1] if times else t.time.start
            out = torch.full_like(scores, -1e9)
            if last in t.time:
                if t.snapping is not None:
                    out[0, t.snapping.start] = 0.0  # one fixed snapping token, so upstream's resnap cannot reorder events
                out[0, t.column.start:t.column.start + self.keys] = -2.0
            elif t.snapping is not None and last in t.snapping:
                out[0, t.column.start:t.column.start + self.keys] = 0.0
            elif last in t.column:
                out[0, t.hitsound.start if t.hitsound is not None else t.circle] = 0.0
                out[0, t.hold_end] = 0.0
                if t.sustain is not None:
                    out[0, t.sustain] = -3.0
            elif t.hitsound is not None and last in t.hitsound:
                out[0, t.volume.start] = 0.0
            elif t.volume is not None and last in t.volume:
                out[0, t.circle] = 0.0
                out[0, t.hold] = -0.5
            else:  # after SOS or a type token: the next group's time, never earlier
                hi = min(now + 30, t.time.stop)
                out[0, now:hi] = 0.0
            return out

    return SlotLogitsProcessor, TinyDriver


def install_patches(state: dict) -> None:
    from osuT5.osuT5.event import EventType
    from osuT5.osuT5.inference import processor as processor_mod
    from osuT5.osuT5.inference import server as server_mod
    from slots import SlotPolicy, SlotTokens, held_before

    Processor = processor_mod.Processor
    original_sequential = Processor.generate_sequential
    original_prepare = Processor.prepare_context_sequences
    original_model_generate = Processor.model_generate
    original_build = server_mod.build_logits_processors
    SlotLP, TinyDriver = make_processors(state)

    def generate_sequential(self, *, sequences, **kw):
        state["tokens"] = SlotTokens.from_tokenizer(self.tokenizer, EventType)
        self.fast_decoder_loop = False  # the CUDA-graph loop does not run logits processors per step
        return original_sequential(self, sequences=sequences, **kw)

    def prepare_context_sequences(self, contexts, frame_time, out_context, req_special_tokens):
        if out_context:
            for c in contexts:
                if c["context_type"].value == "map":
                    state["held_at_start"] = held_before(c["events"], c["event_times"], frame_time, EventType)
        return original_prepare(self, contexts, frame_time, out_context, req_special_tokens)

    def model_generate(self, model_kwargs, **generate_kwargs):
        if generate_kwargs.get("context_type") != "map":
            return original_model_generate(self, model_kwargs, **generate_kwargs)
        held = state.pop("held_at_start", set())
        state["policy"] = SlotPolicy(state["tokens"], state["keys"], held) if state["use_policy"] else None
        state["windows"] += 1
        state["held_at_window_start"].append(sorted(held))
        try:
            return original_model_generate(self, model_kwargs, **generate_kwargs)
        finally:
            if state["policy"] is not None:
                for k, v in state["policy"].stats.items():
                    state["policy_stats"][k] = state["policy_stats"].get(k, 0) + v
            state["policy"] = None

    def build_logits_processors(*args, **kwargs):
        processors = original_build(*args, **kwargs)
        if state.get("tiny") and "tokens" in state:
            processors.append(TinyDriver(state["tokens"], state["keys"], None))
        if state.get("policy") is not None:
            processors.append(SlotLP(state["policy"]))  # last: HF applies top-p after the processors
        return processors

    Processor.generate_sequential = generate_sequential
    Processor.prepare_context_sequences = prepare_context_sequences
    Processor.model_generate = model_generate
    server_mod.build_logits_processors = build_logits_processors


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mai-dir", required=True)
    p.add_argument("--audio", required=True)
    p.add_argument("--keys", type=int, required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, required=True)
    p.add_argument("--base", default=None)
    p.add_argument("--lora", default=None, help="a Stage 1 adapter (train_v33.py on a slot split)")
    p.add_argument("--timing-reference", default=None,
                   help="a chart whose timing points (only) are given as in_context=[TIMING]; default: none, as maniamap")
    p.add_argument("--no-slot-policy", action="store_true", help="ablation: plain upstream decoding")
    p.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)
    a, hydra_overrides = p.parse_known_args()

    mai, out, audio = Path(a.mai_dir).resolve(), Path(a.out).resolve(), Path(a.audio).resolve()
    out.mkdir(parents=True, exist_ok=True)
    upstream_out = out / "upstream"
    upstream_out.mkdir(exist_ok=True)
    overrides = [
        f"audio_path={json.dumps(str(audio))}", f"output_path={json.dumps(str(upstream_out))}",
        "gamemode=3", f"keycount={a.keys}", f"seed={a.seed}", "export_osz=false", "hitsounded=false",
        "use_server=false", "fast_decoder_loop=false", "parallel=false",
        *([f"lora_path={json.dumps(str(Path(a.lora).resolve()))}"] if a.lora else []),
        *([f"model_path={json.dumps(checkpoint_dir(a.base))}"] if a.base else []),
    ]
    if a.timing_reference:
        ref = out / "timing_reference.osu"
        ref.write_text(timing_only_reference(Path(a.timing_reference).read_text(encoding="utf-8-sig")), encoding="utf-8")
        overrides += [f"beatmap_path={json.dumps(str(ref))}", "in_context=[TIMING]", "output_type=[MAP]"]
    overrides += hydra_overrides
    state = {"keys": a.keys, "use_policy": not a.no_slot_policy, "tiny": a.tiny_random_model, "windows": 0,
             "fallbacks": 0, "policy_stats": {}, "held_at_window_start": []}
    os.chdir(mai)
    sys.path.insert(0, str(mai))
    os.environ.setdefault("WANDB_MODE", "disabled")
    import inference as inference_mod
    install_patches(state)
    if a.tiny_random_model:
        install_tiny_random_model(a.seed)
    import torch
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    t0, error = time.perf_counter(), None
    try:
        from hydra import compose, initialize_config_dir
        with initialize_config_dir(config_dir=str(mai / "configs" / "inference"), version_base="1.1"):
            hydra_cfg = compose(config_name="v32", overrides=overrides)
        inference_mod.main.__wrapped__(hydra_cfg)
    except SystemExit as e:
        if e.code not in (0, None):
            error = f"upstream exited with {e.code}"
    except Exception as e:  # recorded, never hidden
        import traceback
        traceback.print_exc()
        error = f"{type(e).__name__}: {e}"

    report = {"audio": str(audio), "audio_sha256": sha256(audio), "keys": a.keys, "seed": a.seed, "lora": a.lora,
              "slot_policy": not a.no_slot_policy, "tiny_random_model": a.tiny_random_model,
              "hydra_overrides": overrides, "base": base_fingerprint(a.base, hydra_overrides),
              "windows": state["windows"], "policy_stats": state["policy_stats"], "fallbacks": state["fallbacks"],
              "held_at_window_start": state["held_at_window_start"], "seconds": round(time.perf_counter() - t0, 3),
              "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
              "peak_cuda_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1) if torch.cuda.is_available() else None,
              "python": platform.python_version(), "torch": torch.__version__, "error": error, "failures": []}
    raw = sorted(upstream_out.glob("*.osu"), key=lambda q: q.stat().st_mtime)
    if error:
        report["failures"].append({"kind": "upstream_error", "detail": error})
    elif not raw:
        report["failures"].append({"kind": "no_output"})
    else:
        text = raw[-1].read_text(encoding="utf-8-sig")
        (out / "stage1.osu").write_text(text, encoding="utf-8")
        try:
            chart = parse_osu(text, invalid="report")
            skeleton, slots = extract_skeleton(chart)
            report["invalid_objects"] = len(chart.metadata["invalid_objects"])
            check = replay(skeleton, slots)
            (out / "skeleton.json").write_text(json.dumps(skeleton.to_json()), encoding="utf-8")
            report |= {"notes": len(skeleton.notes), "holds": sum(n.end is not None for n in skeleton.notes),
                       "max_slot": max(slots.values(), default=-1), "replay": check.to_json(), "valid": check.ok}
            if not skeleton.notes:
                report["failures"].append({"kind": "empty_output"})
        except ValueError as e:
            report["failures"].append({"kind": "unparsable_output", "detail": str(e)})
    report["status"] = "failed" if report["failures"] else "complete"
    (out / "report.json").write_text(json.dumps(report, indent=2, default=str), encoding="utf-8")
    print(f"[stage1] {report['status']}: {report.get('notes', 0)} notes, {report.get('holds', 0)} holds, "
          f"valid={report.get('valid')} -> {out}")
    sys.exit(0 if report["status"] == "complete" else 1)


if __name__ == "__main__":
    main()
