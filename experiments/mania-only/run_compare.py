#!/usr/bin/env python3
"""Compare V32 with and without its osu!standard / taiko / catch parts on one song.

    python experiments/mania-only/run_compare.py --mai-dir ~/mania-only/Mapperatorinator \\
        --audio song.mp3 --keys 7 --stars 4 --seed 1 --out ~/mania-only/results/song1

Four arms, each in its own Python process (so peak memory is per arm), same seed:

    stock    what maniamap does today: the gamemode=3 (mania) checkpoint writes the notes,
             and upstream also loads the root all-gamemode V32 checkpoint for the timing pass
    vocab    stock + mania_only_vocab=true: std/taiko/catch-only tokens can never be sampled
    weights  model_path = the local gamemode=3 folder: only the mania checkpoint is loaded and
             it writes timing too (the all-gamemode checkpoint is never loaded)
    both     weights + vocab

``--mai-dir`` must be a Mapperatorinator checkout with mania-only-vocab.patch applied (the
flag is off by default, so the stock arm runs unchanged upstream code). Writes
``<out>/<arm>[-<repeat>]/report.json`` and the generated ``.osu`` per run, then
``<out>/summary.json`` and ``<out>/summary.md``.

``--tiny-random-model`` (tests only) swaps V32 for a random one-layer model offline; it
checks the wiring, never quality.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import resource
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ARMS = {
    "stock": {"weights": False, "vocab": False},
    "vocab": {"weights": False, "vocab": True},
    "weights": {"weights": True, "vocab": False},
    "both": {"weights": True, "vocab": True},
}
V32_REPO = "OliBomby/Mapperatorinator-v32"
# maniamap's V32 defaults (src/ai/mapperatorinator.ts buildArgs and src/ai/decoding.ts)
MANIAMAP_DEFAULTS = ["hold_note_ratio=0.1", "scroll_speed_ratio=0", "year=2023", "cfg_scale=1",
                     "lookback=0.2", "lookahead=0.7", "temperature=0.78", "top_p=0.85",
                     "export_osz=false", "hitsounded=false", "use_server=false"]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def chart_stats(osu_text: str) -> dict:
    """Counts from a generated .osu: mania objects, anything a mania chart cannot hold, timing."""
    section, objects, timing = None, [], []
    h = hashlib.sha256()
    for raw in osu_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
        elif section == "HitObjects":
            objects.append(line.split(","))
        elif section == "TimingPoints":
            timing.append(line.split(","))
        else:
            continue
        h.update(f"{section}:{line}\n".encode())
    holds = sum(1 for o in objects if len(o) > 3 and int(o[3]) & 128)
    circles = sum(1 for o in objects if len(o) > 3 and int(o[3]) & 1)
    other = len(objects) - holds - circles  # sliders (2) or spinners (8): not mania objects
    red = [t for t in timing if len(t) > 6 and t[6].strip() == "1"]
    return {"objects": len(objects), "notes": circles, "holds": holds, "non_mania_objects": other,
            "timing_points": len(timing), "uninherited_points": len(red),
            "first_bpm": round(60000 / float(red[0][1]), 3) if red and float(red[0][1]) > 0 else None,
            # timing + hit objects only: the metadata names the model path, which differs per arm
            "chart_sha256": h.hexdigest()}


def mania_checkpoint_dir(explicit: str | None) -> Path:
    """The gamemode=3 folder of V32: given, or the one maniamap's setup put in the Hub cache."""
    if explicit:
        path = Path(explicit).expanduser().resolve()
    else:
        from huggingface_hub import snapshot_download
        path = Path(snapshot_download(V32_REPO, allow_patterns=["gamemode=3/*", "*.json"])) / "gamemode=3"
    if not (path / "tokenizer.json").is_file():
        raise SystemExit(f"no tokenizer.json in {path}: pass the V32 gamemode=3 folder with --mania-weights")
    return path


def overrides_for(arm: str, a: argparse.Namespace, out: Path, mania_dir: Path | None) -> list[str]:
    spec = ARMS[arm]
    o = [f"audio_path={json.dumps(str(Path(a.audio).resolve()))}", f"output_path={json.dumps(str(out))}",
         "gamemode=3", f"keycount={a.keys}", f"difficulty={a.stars}", f"seed={a.seed}", *MANIAMAP_DEFAULTS]
    if spec["weights"]:
        if mania_dir is None:
            raise ValueError(f"arm {arm} needs the gamemode=3 folder")
        o.append(f"model_path={json.dumps(str(mania_dir))}")
    if spec["vocab"]:
        o.append("mania_only_vocab=true")
    return o + list(a.hydra)


def run_child(a: argparse.Namespace) -> None:
    """One arm in this process: run upstream inference and write report.json."""
    out = Path(a.child_out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    overrides = json.loads(Path(a.child_overrides).read_text(encoding="utf-8"))
    mai = Path(a.mai_dir).resolve()
    if a.tiny_random_model:
        os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ.setdefault("WANDB_MODE", "disabled")
    os.chdir(mai)
    sys.path.insert(0, str(mai))
    import inference as inference_mod
    from omegaconf import OmegaConf
    from osuT5.osuT5.inference import logit_processors
    if not hasattr(logit_processors, "mania_only_vocab_stats"):
        raise SystemExit(f"{mai} does not have mania-only-vocab.patch applied (see experiments/mania-only/README.md)")
    if a.tiny_random_model:
        sys.path.insert(0, str(HERE.parent / "v33" / "run"))
        from skeleton_arrange import install_tiny_random_model
        install_tiny_random_model(a.seed)
    import torch
    from hydra import compose, initialize_config_dir
    with initialize_config_dir(config_dir=str(mai / "configs" / "inference"), version_base="1.1"):
        cfg = compose(config_name="v32", overrides=overrides)
    probe = OmegaConf.to_object(cfg)
    inference_mod.compile_args(probe, verbose=False)
    separate_timing_model = bool(inference_mod.should_load_separate_timing_model(probe))
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    t0 = time.perf_counter()
    inference_mod.main.__wrapped__(cfg)  # errors propagate: the parent records a failed arm
    seconds = time.perf_counter() - t0
    outputs = sorted(out.glob("*.osu"), key=lambda q: q.stat().st_mtime)
    if not outputs:
        raise SystemExit(f"upstream wrote no .osu into {out}")
    chart = outputs[-1]
    report = {
        "overrides": overrides, "seconds": round(seconds, 3),
        "separate_all_gamemode_timing_model": separate_timing_model,
        "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
        "peak_cuda_allocated_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1) if torch.cuda.is_available() else None,
        "peak_cuda_reserved_mb": round(torch.cuda.max_memory_reserved() / 2**20, 1) if torch.cuda.is_available() else None,
        "mask": logit_processors.mania_only_vocab_stats.summary(),
        "osu": chart.name, "osu_sha256": sha256(chart),
        "chart": chart_stats(chart.read_text(encoding="utf-8-sig")),
        "python": platform.python_version(), "torch": torch.__version__,
        "cuda_device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
    }
    (out / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")


def summarize(runs: dict[str, list[dict]]) -> tuple[dict, str]:
    rows, summary = [], {}
    for arm, reports in runs.items():
        ok = [r for r in reports if "error" not in r]
        hashes = {r["chart"]["chart_sha256"] for r in ok}
        summary[arm] = {"runs": reports, "identical_across_repeats": len(hashes) == 1 and len(ok) == len(reports)}
        if not ok:
            rows.append(f"| {arm} | failed: {reports[0]['error']} |" + " |" * 9)
            continue
        r = ok[0]
        c, m = r["chart"], r["mask"]
        vram = r["peak_cuda_allocated_mb"]
        rows.append(
            f"| {arm} | {r['seconds']:.1f} | {vram if vram is not None else '-'} | {r['peak_rss_mb']:.0f} | "
            f"{'yes' if r['separate_all_gamemode_timing_model'] else 'no'} | {c['notes']} | {c['holds']} | "
            f"{c['non_mania_objects']} | {c['first_bpm']} | "
            f"{m['masked_argmax_rows']}/{m['decode_rows']} ({m['mean_masked_probability']:.2e}) | "
            f"{c['chart_sha256'][:12]}{'' if summary[arm]['identical_across_repeats'] else ' (differs across repeats)'} |")
    head = ("| arm | seconds | peak VRAM MB | peak RAM MB | all-gamemode model loaded | notes | holds | "
            "non-mania objects | first BPM | masked top tokens / steps (mean masked prob) | chart sha256 |\n"
            "|---|---|---|---|---|---|---|---|---|---|---|")
    return summary, head + "\n" + "\n".join(rows) + "\n"


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mai-dir", required=True, help="Mapperatorinator checkout with mania-only-vocab.patch applied")
    p.add_argument("--audio", required=True)
    p.add_argument("--keys", type=int, required=True)
    p.add_argument("--stars", type=float, default=3.5)
    p.add_argument("--seed", type=int, required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--arms", default="stock,vocab,weights,both")
    p.add_argument("--repeat", type=int, default=1, help="runs per arm, to check byte-identical output")
    p.add_argument("--mania-weights", default=None, help="V32 gamemode=3 folder (default: from the Hub cache)")
    p.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--child-out", help=argparse.SUPPRESS)
    p.add_argument("--child-overrides", help=argparse.SUPPRESS)
    p.add_argument("hydra", nargs="*", help="extra upstream overrides for every arm, e.g. device=cuda")
    a = p.parse_args()
    if a.child_out:
        run_child(a)
        return

    if not 1 <= a.keys <= 18:
        raise SystemExit("--keys must be 1..18")
    if not 1 <= a.repeat <= 10:
        raise SystemExit("--repeat must be 1..10")
    if not Path(a.audio).is_file():
        raise SystemExit(f"audio not found: {a.audio}")
    if not Path(a.mai_dir, "inference.py").is_file():
        raise SystemExit(f"no inference.py in {a.mai_dir}")
    arms = [s.strip() for s in a.arms.split(",") if s.strip()]
    unknown = [s for s in arms if s not in ARMS]
    if unknown or not arms:
        raise SystemExit(f"unknown arms {unknown}; choose from {', '.join(ARMS)}")
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    needs_weights = any(ARMS[s]["weights"] for s in arms)
    mania_dir = None
    if needs_weights and a.tiny_random_model:
        mania_dir = out / "tiny-gamemode=3"  # never read: the tiny model replaces loading
        mania_dir.mkdir(exist_ok=True)
    elif needs_weights:
        mania_dir = mania_checkpoint_dir(a.mania_weights)

    runs: dict[str, list[dict]] = {}
    for arm in arms:
        runs[arm] = []
        for i in range(a.repeat):
            run_dir = out / (arm if a.repeat == 1 else f"{arm}-{i + 1}")
            run_dir.mkdir(parents=True, exist_ok=True)
            for old in run_dir.glob("*.osu"):
                old.unlink()
            overrides_file = run_dir / "overrides.json"
            overrides_file.write_text(json.dumps(overrides_for(arm, a, run_dir, mania_dir)), encoding="utf-8")
            cmd = [sys.executable, str(Path(__file__).resolve()), "--mai-dir", str(Path(a.mai_dir).resolve()),
                   "--audio", a.audio, "--keys", str(a.keys), "--seed", str(a.seed), "--out", str(out),
                   "--child-out", str(run_dir), "--child-overrides", str(overrides_file),
                   *(["--tiny-random-model"] if a.tiny_random_model else [])]
            print(f"[mania-only] {arm} run {i + 1}/{a.repeat}", flush=True)
            r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            (run_dir / "log.txt").write_text(r.stdout, encoding="utf-8")
            report_file = run_dir / "report.json"
            if r.returncode != 0 or not report_file.is_file():
                runs[arm].append({"error": f"exit code {r.returncode}; see {run_dir / 'log.txt'}"})
                print(r.stdout[-3000:], file=sys.stderr)
            else:
                runs[arm].append(json.loads(report_file.read_text(encoding="utf-8")))
    summary, table = summarize(runs)
    meta = {"audio": str(Path(a.audio).resolve()), "audio_sha256": sha256(Path(a.audio)), "keys": a.keys,
            "stars": a.stars, "seed": a.seed, "mania_weights": str(mania_dir) if mania_dir else None,
            "tiny_random_model": a.tiny_random_model}
    (out / "summary.json").write_text(json.dumps({"meta": meta, "arms": summary}, indent=2), encoding="utf-8")
    (out / "summary.md").write_text(table, encoding="utf-8")
    print(table)
    failed = [arm for arm, s in summary.items() if any("error" in r for r in s["runs"])]
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
