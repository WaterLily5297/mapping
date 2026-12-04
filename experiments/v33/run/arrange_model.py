#!/usr/bin/env python3
"""Arrange a skeleton with a trained V33 arranger (V32 encoder + arranger checkpoint).

    python experiments/v33/run/arrange_model.py --mai-dir MAI --base BASE --arranger RUN/ckpt/step_N.pt \
        --skeleton-osu SKELETON.osu --audio AUDIO --out OUT_DIR [--temperature 0] [--seed 1]

Keeps the skeleton's times, note types and LN ends exactly; the arranger chooses only
head columns, restricted to legal ones. Writes OUT_DIR/arranged.osu and report.json
(failures are recorded; nothing is repaired or dropped).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import resource
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "model"))
sys.path.insert(0, str(HERE.parent / "lib"))

import torch  # noqa: E402

from arranger import Arranger, ArrangerConfig  # noqa: E402
from arranger_run import arrange_chart, load_audio, load_v32  # noqa: E402
from skeleton import extract_skeleton, parse_osu, replay  # noqa: E402


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mai-dir", required=True)
    p.add_argument("--base", required=True)
    p.add_argument("--arranger", required=True)
    p.add_argument("--skeleton-osu", required=True)
    p.add_argument("--audio", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--temperature", type=float, default=0.0)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--device", choices=["gpu", "cpu"], default="gpu")
    p.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--tiny-metadata-dir", default=None, help=argparse.SUPPRESS)
    a = p.parse_args()
    device = "cuda" if a.device == "gpu" and torch.cuda.is_available() else "cpu"
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    v32, _ = load_v32(a.mai_dir, a.base, device=device, tiny=a.tiny_random_model, tiny_metadata_dir=a.tiny_metadata_dir)
    state = torch.load(a.arranger, map_location=device)
    arranger = Arranger(ArrangerConfig(**state["config"])).to(device)
    arranger.load_state_dict(state["arranger"])
    if "encoder" in state:  # the run fine-tuned V32's encoder: use that copy (V32's own files are untouched)
        v32.get_encoder().base.load_state_dict(state["encoder"])
    text = Path(a.skeleton_osu).read_text(encoding="utf-8-sig")
    samples = load_audio(a.audio)
    res = arrange_chart(arranger, v32, text, samples, a.temperature, a.seed, device)
    report = {"status": "complete" if res["complete"] else "failed", "failures": res["failures"],
              "notes": res["notes"], "placed": len(res["assignment"]), "arranger": str(Path(a.arranger).resolve()),
              "arranger_step": state.get("step"), "skeleton_source": str(Path(a.skeleton_osu).resolve()),
              "skeleton_source_sha256": hashlib.sha256(Path(a.skeleton_osu).read_bytes()).hexdigest(),
              "audio": str(Path(a.audio).resolve()), "temperature": a.temperature, "seed": a.seed,
              "seconds": round(time.perf_counter() - t0, 2),
              "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
              "peak_cuda_mb": round(torch.cuda.max_memory_allocated() / 2**20, 1) if device == "cuda" else None}
    if res["complete"]:
        (out / "arranged.osu").write_text(res["osu"], encoding="utf-8")
        sk_in, _ = extract_skeleton(parse_osu(text))
        sk_out, assignment = extract_skeleton(parse_osu(res["osu"]))
        report["skeleton_exact"] = sk_in.fingerprint() == sk_out.fingerprint()
        report["output_replay"] = replay(sk_out, assignment).to_json()
    (out / "report.json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    print(f"[arrange] {report['status']}: {report['placed']}/{report['notes']} notes -> {out}")
    sys.exit(0 if res["complete"] else 1)


if __name__ == "__main__":
    main()
