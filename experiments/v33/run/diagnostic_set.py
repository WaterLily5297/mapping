#!/usr/bin/env python3
"""Generate and compare a fixed diagnostic set: V32 raw, delivered, adapters, fixed-skeleton arrangements.

Run with Mapperatorinator's Python from the maniamap checkout (``npx`` must work there):

    python experiments/v33/run/diagnostic_set.py --config DIAG.json --out OUT_DIR [--only raw,delivered]

DIAG.json (paths may be relative to the file)::

    {
      "mai_dir": "~/Mapperatorinator", "base": "~/v33/base",
      "seeds": [1, 2, 3],
      "decoding": {"temperature": 0.78, "top_p": 0.85, "lookback": 0.2, "lookahead": 0.7},
      "adapters": {"lora-full": "runs/full/adapters/step_150"},
      "songs": [
        {"id": "rec-001", "audio": "audio/rec-001.ogg", "keys": 7, "stars": 4.5, "hold_ratio": 0.1,
         "human": "charts/rec-001-7k.osu", "hands": "LLLxRRR", "tags": ["style/chordjack"]}
      ]
    }

For every song and seed (all methods get the same audio, conditions, seeds and one
candidate per seed):

  raw/<song>/s<seed>/raw.osu                          V32, maniamap's exact arguments (buildArgs)
  delivered/<song>/s<seed>.osu                        raw + maniamap postprocessAiMap (eval/deliver.ts)
  adapter-<name>/<song>/s<seed>/raw.osu               V32 + adapter, same arguments
  skel_human_v32/<song>/s<seed>/arranged.osu          human skeleton, V32 columns (oracle timing; diagnosis only)
  skel_raw_v32/<song>/s<seed>/arranged.osu            the V32 raw skeleton of the same seed, V32 columns
  skel_raw_v32_noholdstate/<song>/s<seed>/...         ablation: same skeleton, no active-hold state in decoding
  skel_raw_<adapter>/<song>/s<seed>/...               the same shared V32 skeleton, adapter columns
  skel_human_<arranger>/, skel_raw_<arranger>/        the same skeletons, columns from a V33 arranger checkpoint
                                                      ("arrangers": {"arranger": "RUN/ckpt/step_N.pt"} in DIAG.json)

Then ``cases/<song>.json`` and ``metrics.json`` from eval/chart_metrics.py. Failed
generations stay in the table. Nothing here changes maniamap's default model.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]


def build_args(song: dict, dec: dict, seed: int, out_dir: Path, base: str | None, lora: str | None, timing_ref: Path | None) -> list[str]:
    """The same overrides src/ai/mapperatorinator.ts buildArgs() passes (no descriptors unless given)."""
    a = ["inference.py", f"audio_path={json.dumps(str(song['audio']))}", f"output_path={json.dumps(str(out_dir))}",
         "gamemode=3", f"keycount={song['keys']}", f"difficulty={song.get('stars', 3.5)}",
         f"hold_note_ratio={song.get('hold_ratio', 0.1)}", f"scroll_speed_ratio={song.get('scroll_speed_ratio', 0)}",
         f"year={song.get('year', 2023)}", f"cfg_scale={song.get('cfg_scale', 1)}", "device=auto", "export_osz=false",
         "hitsounded=false", f"lookback={dec['lookback']}", f"lookahead={dec['lookahead']}",
         f"temperature={dec['temperature']}", f"top_p={dec['top_p']}", f"seed={seed}"]
    if song.get("tags"):
        a.append("descriptors=[" + ",".join(json.dumps(t) for t in song["tags"]) + "]")
    if base:
        a.append(f"model_path={json.dumps(str(base))}")
    if lora:
        a.append(f"lora_path={json.dumps(str(lora))}")
    if timing_ref:
        a += [f"beatmap_path={json.dumps(str(timing_ref))}", "in_context=[TIMING]", "output_type=[MAP]"]
    return a


def run(cmd: list[str], cwd: Path, log: Path) -> tuple[int, float]:
    t0 = time.perf_counter()
    with open(log, "w", encoding="utf-8") as f:
        r = subprocess.run(cmd, cwd=cwd, stdout=f, stderr=subprocess.STDOUT,
                           env={**os.environ, "WANDB_MODE": "disabled", "PYTHONUNBUFFERED": "1"})
    return r.returncode, round(time.perf_counter() - t0, 2)


def newest_osu(d: Path) -> Path | None:
    files = sorted(d.glob("*.osu"), key=lambda p: p.stat().st_mtime)
    return files[-1] if files else None


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--config", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--only", default="raw,delivered,adapters,skel-human,skel-raw,metrics")
    p.add_argument("--tiny-random-model", action="store_true", help=argparse.SUPPRESS)  # wiring smoke test only
    a = p.parse_args()
    cfg_path = Path(a.config).resolve()
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    rel = lambda v: str((cfg_path.parent / Path(v).expanduser()).resolve()) if v else v  # noqa: E731
    mai = Path(rel(cfg["mai_dir"]))
    base = rel(cfg.get("base"))
    dec = {"temperature": 0.78, "top_p": 0.85, "lookback": 0.2, "lookahead": 0.7, **cfg.get("decoding", {})}
    adapters = {k: rel(v) for k, v in cfg.get("adapters", {}).items()}
    arrangers = {k: rel(v) for k, v in cfg.get("arrangers", {}).items()}  # name -> arranger checkpoint
    only = set(a.only.split(","))
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    py = sys.executable
    runs = []

    for song in cfg["songs"]:
        song = {**song, "audio": rel(song["audio"]), "human": rel(song.get("human"))}
        sid = song["id"]
        case = {"song": sid, "keys": song["keys"], "hands": song.get("hands"), "reference": song.get("human"),
                "audio": song["audio"],
                "candidates": {}}
        for seed in cfg["seeds"]:
            tag = f"s{seed}"
            raw_dir = out / "raw" / sid / tag
            raw_dir.mkdir(parents=True, exist_ok=True)
            raw = raw_dir / "raw.osu"
            if "raw" in only and not raw.exists():
                code, sec = run([py, *build_args(song, dec, seed, raw_dir, base, None, None)], mai, raw_dir / "log.txt")
                got = newest_osu(raw_dir)
                if got and got != raw:
                    got.rename(raw)
                runs.append({"song": sid, "seed": seed, "method": "v32_raw", "exit": code, "seconds": sec})
            if "raw" in only or raw.exists():
                case["candidates"][f"v32_raw/{tag}"] = str(raw)
            if "delivered" in only and raw.exists():
                dl = out / "delivered" / sid / f"{tag}.osu"
                dl.parent.mkdir(parents=True, exist_ok=True)
                cmd = ["npx", "tsx", str(REPO / "experiments/v33/eval/deliver.ts"), str(raw), str(dl), "--keys", str(song["keys"]),
                       "--stars", str(song.get("stars", 3.5)), "--seed", str(seed)]
                if song.get("tags"):
                    cmd += ["--tags", ",".join(song["tags"])]
                code, sec = run(cmd, REPO, dl.with_suffix(".log"))
                runs.append({"song": sid, "seed": seed, "method": "v32_delivered", "exit": code, "seconds": sec})
                case["candidates"][f"v32_delivered/{tag}"] = str(dl)
            if "adapters" in only:
                for name, path in adapters.items():
                    d = out / f"adapter-{name}" / sid / tag
                    d.mkdir(parents=True, exist_ok=True)
                    f = d / "raw.osu"
                    if not f.exists():
                        code, sec = run([py, *build_args(song, dec, seed, d, base, path, None)], mai, d / "log.txt")
                        got = newest_osu(d)
                        if got and got != f:
                            got.rename(f)
                        runs.append({"song": sid, "seed": seed, "method": f"adapter_{name}", "exit": code, "seconds": sec})
                    case["candidates"][f"adapter_{name}/{tag}"] = str(f)
            skel_jobs = []
            if "skel-human" in only and song.get("human"):
                skel_jobs.append(("skel_human_v32", song["human"], None, []))
            if "skel-raw" in only and raw.exists():
                skel_jobs.append(("skel_raw_v32", str(raw), None, []))
                # ablation of the auxiliary mechanism: same skeleton, no active-hold state while decoding
                skel_jobs.append(("skel_raw_v32_noholdstate", str(raw), None, ["--ablate-hold-state"]))
                for name, path in adapters.items():
                    skel_jobs.append((f"skel_raw_{name}", str(raw), path, []))
            for method, source, lora, extra in skel_jobs:
                d = out / method / sid / tag
                if not (d / "report.json").exists():
                    cmd = [py, str(HERE / "skeleton_arrange.py"), "--mai-dir", str(mai), "--skeleton-osu", source,
                           "--audio", song["audio"], "--out", str(d), "--seed", str(seed),
                           f"lookback={dec['lookback']}", f"lookahead={dec['lookahead']}",
                           f"temperature={dec['temperature']}", f"top_p={dec['top_p']}",
                           f"difficulty={song.get('stars', 3.5)}", f"hold_note_ratio={song.get('hold_ratio', 0.1)}",
                           f"year={song.get('year', 2023)}"]
                    if base:
                        cmd += ["--base", base]
                    if lora:
                        cmd += ["--lora", lora]
                    if song.get("hands"):
                        cmd += ["--layout", song["hands"]]
                    if a.tiny_random_model:
                        cmd.append("--tiny-random-model")
                    cmd += extra
                    d.mkdir(parents=True, exist_ok=True)
                    code, sec = run(cmd, REPO, d / "log.txt")
                    runs.append({"song": sid, "seed": seed, "method": method, "exit": code, "seconds": sec})
                case["candidates"][f"{method}/{tag}"] = str(d / "arranged.osu")
                case.setdefault("skeleton_by_candidate", {})[f"{method}/{tag}"] = source
            # the V33 arranger model (V32 encoder + column model built from V32 layers), same skeletons
            arr_jobs = []
            for name, ckpt in arrangers.items():
                if "skel-human" in only and song.get("human"):
                    arr_jobs.append((f"skel_human_{name}", song["human"], ckpt))
                if "skel-raw" in only and raw.exists():
                    arr_jobs.append((f"skel_raw_{name}", str(raw), ckpt))
            for method, source, ckpt in arr_jobs:
                d = out / method / sid / tag
                if not (d / "report.json").exists():
                    cmd = [py, str(HERE / "arrange_model.py"), "--mai-dir", str(mai), "--base", base or "",
                           "--arranger", ckpt, "--skeleton-osu", source, "--audio", song["audio"], "--out", str(d),
                           "--seed", str(seed), "--temperature", str(cfg.get("arranger_temperature", 0.0))]
                    if a.tiny_random_model:
                        cmd += ["--tiny-random-model", "--device", "cpu"]
                        if cfg.get("tiny_metadata_dir"):
                            cmd += ["--tiny-metadata-dir", rel(cfg["tiny_metadata_dir"])]
                    d.mkdir(parents=True, exist_ok=True)
                    code, sec = run(cmd, REPO, d / "log.txt")
                    runs.append({"song": sid, "seed": seed, "method": method, "exit": code, "seconds": sec})
                case["candidates"][f"{method}/{tag}"] = str(d / "arranged.osu")
                case.setdefault("skeleton_by_candidate", {})[f"{method}/{tag}"] = source
        (out / "cases").mkdir(exist_ok=True)
        (out / "cases" / f"{sid}.json").write_text(json.dumps(case, indent=1), encoding="utf-8")
    with open(out / "runs.jsonl", "a", encoding="utf-8") as f:
        for r in runs:
            f.write(json.dumps(r) + "\n")
    if "metrics" in only:
        cases = [str(c) for c in sorted((out / "cases").glob("*.json"))]
        subprocess.run([py, str(HERE.parent / "eval" / "chart_metrics.py"), *sum((["--case", c] for c in cases), []),
                        "--out", str(out / "metrics.json")], check=False)


if __name__ == "__main__":
    main()
