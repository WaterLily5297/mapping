#!/usr/bin/env python3
"""Fetch the pinned V32 revision into a separate folder and record what was loaded.

    python experiments/v33/lib/pinned_base.py --out ~/v33/base   # needs huggingface_hub and network

The default maniamap/Mapperatorinator path loads ``OliBomby/Mapperatorinator-v32``
at whatever revision the Hub serves. Experiments instead pass the folder printed
here, so every run loads the same files. The folder is a plain snapshot: nothing in
the normal V32 cache or install is changed, and the default model is untouched.
``base_manifest.json`` lists sha256 hashes of the gamemode=3 checkpoint and tokenizer.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

RECIPE = json.loads((Path(__file__).resolve().parents[1] / "recipe.json").read_text(encoding="utf-8"))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def describe(snapshot: Path, gamemode: int = 3) -> dict:
    sub = snapshot / f"gamemode={gamemode}"
    root = sub if sub.is_dir() else snapshot
    files = {str(p.relative_to(snapshot)): sha256_file(p) for p in sorted(root.rglob("*")) if p.is_file()}
    if not any(name.endswith(("tokenizer.json",)) for name in files):
        raise SystemExit(f"no tokenizer.json under {root}; is this a Mapperatorinator checkpoint?")
    return {"snapshot": str(snapshot.resolve()), "checkpoint_dir": str(root.resolve()),
            "uses_gamemode_subfolder": root == sub, "files": files}


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--out", required=True)
    p.add_argument("--repo", default=RECIPE["base_model"]["repository"])
    p.add_argument("--revision", default=RECIPE["base_model"]["revision"])
    p.add_argument("--gamemode", type=int, default=RECIPE["base_model"]["gamemode"])
    a = p.parse_args()
    from huggingface_hub import list_repo_files, snapshot_download
    out = Path(a.out).expanduser()
    files = list_repo_files(a.repo, revision=a.revision)
    sub = f"gamemode={a.gamemode}/"
    if any(f.startswith(sub) for f in files):
        patterns = [f"{sub}*"] + [f for f in files if "/" not in f and f.endswith((".json", ".md"))]
    else:  # single checkpoint at the root
        patterns = [f for f in files if "/" not in f]
    path = Path(snapshot_download(a.repo, revision=a.revision, local_dir=out, allow_patterns=patterns))
    info = {"repository": a.repo, "revision": a.revision, "gamemode": a.gamemode, **describe(path, a.gamemode)}
    (out / "base_manifest.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    print(path)


if __name__ == "__main__":
    main()
