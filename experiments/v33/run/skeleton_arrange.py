#!/usr/bin/env python3
"""Arrange columns for a fixed skeleton with the real Mapperatorinator V32 decoder.

Run with Mapperatorinator's Python, from anywhere:

    python experiments/v33/run/skeleton_arrange.py --mai-dir MAI --skeleton-osu CHART.osu \
        --audio AUDIO --out OUT_DIR --seed 1 [--lora PATH] [hydra overrides ...]

The skeleton (onsets, note kinds, hold ends) is read from ``--skeleton-osu``: a human
chart for the oracle-skeleton diagnosis, or a V32 raw output for the shared generated-
skeleton comparison. Its timing points are passed to V32 as a timing-only reference
(no hit objects, no beatmap/mapper ids, no metadata that could identify the chart).
V32 generates only the MAP context; ``SkeletonController`` forces every non-column
choice and restricts head columns to the legal set. The exported chart uses the
skeleton's exact times. Nothing in the V32 install, its weights or maniamap's
default generation path is modified; patches live only in this process.

Outputs in OUT_DIR:
  arranged.osu        skeleton + generated columns (exact times)
  upstream_raw.osu    the chart upstream wrote itself (10 ms tokens, upstream resnap)
  skeleton.json       the column-free skeleton that was supplied
  report.json         completion, failures, controller statistics, timings, versions

``--tiny-random-model`` replaces V32 with a randomly initialised miniature of the same
architecture. It exists only to test the decoder wiring offline; its columns mean nothing.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import resource
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
if "--tiny-random-model" in sys.argv:  # offline wiring test: never contact the Hub
    os.environ["HF_HUB_OFFLINE"] = "1"
sys.path.insert(0, str(HERE.parent / "lib"))

from pinned_base import checkpoint_dir  # noqa: E402
from skeleton import (  # noqa: E402
    StateConfig, extract_skeleton, parse_osu, reconstruct, replace_hitobjects, replay, snapping_of, uninherited_points,
)


def timing_only_reference(osu_text: str) -> str:
    """Keep [General]/[Difficulty]/[TimingPoints]; neutral metadata; no events or hit objects.

    The reference supplies timing only. Ids, creator, version and tags are replaced so
    V32 cannot look up the source chart's mapper or descriptors from its own tables.
    """
    sections: dict[str, list[str]] = {}
    order, section = [], None
    for line in osu_text.splitlines():
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            section = s[1:-1]
            order.append(section)
            sections[section] = []
        elif section is not None and s:
            sections[section].append(line)
    meta = {k.strip(): v.strip() for k, v in (l.split(":", 1) for l in sections.get("Metadata", []) if ":" in l)}
    metadata = [f"Title:{meta.get('Title', '')}", f"TitleUnicode:{meta.get('Title', '')}",
                f"Artist:{meta.get('Artist', '')}", f"ArtistUnicode:{meta.get('Artist', '')}",
                "Creator:", "Version:v33-timing-reference", "Source:", "Tags:", "BeatmapID:0", "BeatmapSetID:-1"]
    difficulty = sections.get("Difficulty", [])
    present = {l.split(":", 1)[0].strip() for l in difficulty if ":" in l}
    # neutral defaults only for fields the slider parser requires and the source omitted
    for key, value in (("HPDrainRate", "8"), ("OverallDifficulty", "8"), ("ApproachRate", "5"),
                       ("SliderMultiplier", "1.4"), ("SliderTickRate", "1")):
        if key not in present:
            difficulty.append(f"{key}:{value}")
    out = ["osu file format v14", ""]
    for name in ("General", "Metadata", "Difficulty", "TimingPoints"):
        out.append(f"[{name}]")
        out.extend(metadata if name == "Metadata" else difficulty if name == "Difficulty" else sections.get(name, []))
        out.append("")
    out += ["[HitObjects]", ""]
    return "\n".join(out)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def install_patches(state: dict) -> None:
    """Route MAP windows through the skeleton controller. Process-local monkeypatches only."""
    from osuT5.osuT5.event import EventType
    from osuT5.osuT5.inference import processor as processor_mod
    from osuT5.osuT5.inference import server as server_mod
    from skeleton_decoding import SkeletonController, TokenSpace, WindowGeometry

    Processor = processor_mod.Processor
    original_sequential = Processor.generate_sequential
    original_model_generate = Processor.model_generate
    original_build = server_mod.build_logits_processors

    def generate_sequential(self, *, sequences, **kw):
        out_types = [c["context_type"].value for c in kw["out_context"] if not c["finished"]]
        if "map" in out_types and state.get("controller") is None:
            data = self.args.train.data
            tokens = TokenSpace.from_tokenizer(self.tokenizer, EventType, data.add_snapping, data.add_hitsounds)
            geo = WindowGeometry(
                ms_per_sequence=self.miliseconds_per_sequence,
                lookback=self.args.lookback,
                lookahead=self.args.lookahead,
                max_time_value=self.tokenizer.event_range[EventType.TIME_SHIFT].max_value,
            )
            frame_times = [float(t) for t in sequences[1].tolist()]
            state["controller"] = SkeletonController(
                state["skeleton"], tokens, frame_times, geo, state["state_config"],
                sustain_interval=data.sustain_interval,
                snapping=state.get("snapping"),
            )
            state["geometry"] = geo.__dict__ | {"windows": len(frame_times)}
        self.fast_decoder_loop = False  # the CUDA-graph loop does not run logits processors per step
        return original_sequential(self, sequences=sequences, **kw)

    def model_generate(self, model_kwargs, **generate_kwargs):
        controller = state.get("controller")
        if controller is None or generate_kwargs.get("context_type") != "map":
            return original_model_generate(self, model_kwargs, **generate_kwargs)
        wp = controller.start_window(int(model_kwargs["decoder_input_ids"].shape[1]))
        state["window_processor"] = wp
        try:
            return original_model_generate(self, model_kwargs, **generate_kwargs)
        finally:
            state["window_processor"] = None
            controller.finish_window(wp)

    def build_logits_processors(*args, **kwargs):
        processors = original_build(*args, **kwargs)
        wp = state.get("window_processor")
        if wp is not None:
            processors.append(wp)  # last: restrict the final scores; HF applies top-p after it
        return processors

    Processor.generate_sequential = generate_sequential
    Processor.model_generate = model_generate
    server_mod.build_logits_processors = build_logits_processors


def install_tiny_random_model(seed: int) -> None:
    """Offline wiring test: a 1-layer random VarWhisper with the real tokenizer layout."""
    import torch
    import inference as inference_mod
    from osuT5.osuT5.model.custom_transformers import configuration_varwhisper as cv
    from osuT5.osuT5.tokenizer import Tokenizer
    from osuT5.osuT5.utils import model_utils

    def tiny_config(*_a, **_k):
        return cv.VarWhisperConfig(d_model=64, encoder_layers=1, decoder_layers=1, encoder_attention_heads=2,
                                   decoder_attention_heads=2, encoder_ffn_dim=128, decoder_ffn_dim=128,
                                   num_mel_bins=128, max_source_positions=1024, max_target_positions=4096)

    cv.VarWhisperConfig.from_pretrained = classmethod(lambda cls, *a, **k: tiny_config())
    from osuT5.osuT5.model import configuration_mapperatorinator as cm
    # MapperatorinatorConfig() with defaults (used by HF generate) would fetch openai/whisper-base
    cm.WhisperConfig.from_pretrained = classmethod(lambda cls, *a, **k: cls(d_model=64, encoder_layers=1, decoder_layers=1))

    def load(ckpt_path, t5_args, device, **kw):
        t5_args.data.add_mapper_token = False
        t5_args.data.add_descriptors = False
        t5_args.model.do_mapper_embed = False
        tokenizer = Tokenizer(t5_args)
        torch.manual_seed(seed)
        model = model_utils._get_model(t5_args, tokenizer, dtype=torch.float32, attn_implementation="sdpa").eval()
        return model, tokenizer

    inference_mod.load_model_with_server = load


def base_fingerprint(base: str | None, hydra_overrides: list[str]) -> dict:
    """What was loaded: the pinned manifest if --base was given, else the unpinned default."""
    if base:
        manifest = Path(base).expanduser() / "base_manifest.json"
        if manifest.is_file():
            m = json.loads(manifest.read_text(encoding="utf-8"))
            return {"pinned": True, "repository": m.get("repository"), "revision": m.get("revision"), "manifest": str(manifest)}
        return {"pinned": False, "path": str(base), "warning": "no base_manifest.json; revision unknown"}
    if any(o.startswith("model_path=") for o in hydra_overrides):
        return {"pinned": False, "warning": "model_path given as a hydra override; revision unknown"}
    return {"pinned": False, "warning": "upstream default model_path (Hub revision not pinned)"}


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mai-dir", required=True)
    p.add_argument("--skeleton-osu", required=True)
    p.add_argument("--audio", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, required=True)
    p.add_argument("--lora", default=None)
    p.add_argument("--base", default=None, help="pinned V32 folder from lib/pinned_base.py (default: upstream's model_path)")
    p.add_argument("--layout", default="unknown", help="explicit physical layout label; never inferred")
    p.add_argument("--release-gap-ms", type=int, default=0)
    p.add_argument("--snapping", choices=["timing", "model"], default="timing",
                   help="timing: force SNAPPING from the reference timing points (upstream parser rule); "
                        "model: let V32 sample it")
    p.add_argument("--ablate-hold-state", action="store_true",
                   help="ablation: do not block columns held by an active LN while decoding (output still checked)")
    p.add_argument("--no-canonical-chords", action="store_true",
                   help="ablation: allow any order of interchangeable chord heads")
    p.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)
    a, hydra_overrides = p.parse_known_args()

    mai = Path(a.mai_dir).resolve()
    out = Path(a.out).resolve()
    audio = Path(a.audio).resolve()
    out.mkdir(parents=True, exist_ok=True)
    source = Path(a.skeleton_osu).resolve()
    text = source.read_text(encoding="utf-8-sig")
    chart = parse_osu(text)
    skeleton, source_assignment = extract_skeleton(chart, a.layout)
    check_cfg = StateConfig(release_gap_ms=a.release_gap_ms)  # validity rules for every report
    cfg = StateConfig(release_gap_ms=a.release_gap_ms, canonical_chords=not a.no_canonical_chords,
                      track_holds=not a.ablate_hold_state)  # what the decoder enforces
    source_replay = replay(skeleton, source_assignment, check_cfg)
    (out / "skeleton.json").write_text(json.dumps(skeleton.to_json()), encoding="utf-8")
    reference = out / "timing_reference.osu"
    reference.write_text(timing_only_reference(text), encoding="utf-8")
    upstream_out = out / "upstream"
    upstream_out.mkdir(exist_ok=True)

    overrides = [
        "--config-name=v32",
        f"audio_path={json.dumps(str(audio))}",
        f"output_path={json.dumps(str(upstream_out))}",
        f"beatmap_path={json.dumps(str(reference))}",
        "in_context=[TIMING]", "output_type=[MAP]",
        "gamemode=3", f"keycount={chart.keys}", f"seed={a.seed}",
        "export_osz=false", "hitsounded=false", "use_server=false",
        "fast_decoder_loop=false", "parallel=false",
        *([f"lora_path={json.dumps(str(Path(a.lora).resolve()))}"] if a.lora else []),
        *([f"model_path={json.dumps(checkpoint_dir(a.base))}"] if a.base else []),
        *hydra_overrides,
    ]
    state = {"skeleton": skeleton, "state_config": cfg}
    if a.snapping == "timing":
        points = uninherited_points(text)
        state["snapping"] = lambda t: snapping_of(t, points)
    os.chdir(mai)
    sys.path.insert(0, str(mai))
    os.environ.setdefault("WANDB_MODE", "disabled")
    import inference as inference_mod  # registers configs, imports upstream modules
    install_patches(state)
    if a.tiny_random_model:
        os.environ["HF_HUB_OFFLINE"] = "1"
        install_tiny_random_model(a.seed)
    import torch
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    t0 = time.perf_counter()
    error = None
    try:
        from hydra import compose, initialize_config_dir
        with initialize_config_dir(config_dir=str(mai / "configs" / "inference"), version_base="1.1"):
            hydra_cfg = compose(config_name="v32", overrides=overrides[1:])
        inference_mod.main.__wrapped__(hydra_cfg)  # upstream main() without hydra's argv/cwd handling
    except SystemExit as e:
        if e.code not in (0, None):
            error = f"upstream exited with {e.code}"
    except Exception as e:  # recorded, never hidden
        import traceback
        traceback.print_exc()
        error = f"{type(e).__name__}: {e}"
    elapsed = time.perf_counter() - t0

    controller = state.get("controller")
    report = {
        "skeleton_source": str(source), "skeleton_source_sha256": sha256(source),
        "skeleton_fingerprint": skeleton.fingerprint(), "keys": chart.keys, "layout": a.layout,
        "notes": len(skeleton.notes), "holds": sum(n.end is not None for n in skeleton.notes),
        "source_replay": source_replay.to_json(), "audio": str(audio),
        "audio_sha256": sha256(audio), "seed": a.seed, "lora": a.lora,
        "tiny_random_model": a.tiny_random_model, "hydra_overrides": overrides,
        "base": base_fingerprint(a.base, hydra_overrides),
        "state_config": cfg.__dict__, "snapping": a.snapping, "seconds": round(elapsed, 3),
        "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
        "peak_cuda_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1) if torch.cuda.is_available() else None,
        "python": platform.python_version(), "torch": torch.__version__, "error": error,
    }
    if controller is None:
        report["status"] = "failed"
        report["failures"] = [{"kind": "controller_not_started", "detail": error}]
    else:
        assignment = controller.assignment
        placed = len(assignment)
        report |= {
            "geometry": state.get("geometry"),
            "placed": placed,
            "windows_completed": controller.windows_completed,
            "controller": controller.stats.__dict__,
            "failures": [f.__dict__ for f in controller.failures],
        }
        complete = placed == len(skeleton.notes) and not controller.failures and error is None
        report["status"] = "complete" if complete else "failed"
        if complete:
            objects = reconstruct(skeleton, assignment)
            check = replay(skeleton, assignment, check_cfg)
            report["output_replay"] = check.to_json()
            report["valid"] = check.ok  # False is possible only under an ablation
            raw = sorted(upstream_out.glob("*.osu"))
            base = raw[-1].read_text(encoding="utf-8-sig") if raw else text
            if raw:
                (out / "upstream_raw.osu").write_text(base, encoding="utf-8")
                # upstream's own decode (10 ms tokens, then resnap by the sampled SNAPPING token);
                # kept for comparison only, the arranged chart uses the skeleton's exact times
                body = base.split("[HitObjects]", 1)[-1].strip().splitlines()
                report["upstream_raw_objects"] = len(body)
                try:
                    up = parse_osu(base)
                    report["upstream_raw_max_time_shift_ms"] = max(
                        (abs(o.time - n.time) for o, n in zip(sorted(up.objects, key=lambda o: o.time), skeleton.notes)),
                        default=0)
                except ValueError as e:
                    report["upstream_raw_parse_error"] = str(e)
            (out / "arranged.osu").write_text(replace_hitobjects(base, objects, chart.keys), encoding="utf-8")
    (out / "report.json").write_text(json.dumps(report, indent=2, default=str), encoding="utf-8")
    print(f"[v33] {report['status']}: {report.get('placed', 0)}/{len(skeleton.notes)} notes, "
          f"{len(report.get('failures', []))} failures -> {out}")
    sys.exit(0 if report["status"] == "complete" else 1)


if __name__ == "__main__":
    main()
