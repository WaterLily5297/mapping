#!/usr/bin/env python3
"""Pick a fixed diagnostic song set from an audit split and write DIAG.json for diagnostic_set.py.

    python experiments/v33/run/make_diag_config.py --audit AUDIT_DIR --split dev --keys 4,7 \
        --per-keys 8 --mai-dir MAI --base BASE --seeds 1,2,3 --out DIAG.json [--layouts LAYOUTS.json]

One admitted chart per recording/chart-family component, chosen with a fixed seed,
so two songs in the set never share a recording. ``stars`` comes from the split's
metadata.parquet (build_metadata.py) when pandas can read it; ``hold_ratio`` from the
chart itself. Physical layouts are never guessed: ``hands`` is set only for charts
listed in LAYOUTS.json (``{"<chart_id>": "LLLxRRR"}``). Descriptors are left out
(OmdbTags are not V32 descriptor names); add them by hand if a comparison needs them.
Use ``--split final`` only for the last, pre-registered comparison.
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--audit", required=True)
    p.add_argument("--split", default="dev", choices=["dev", "final", "train"])
    p.add_argument("--keys", default="4,7")
    p.add_argument("--per-keys", type=int, default=8)
    p.add_argument("--seed", type=int, default=33)
    p.add_argument("--seeds", default="1,2,3", help="generation seeds written into DIAG.json")
    p.add_argument("--mai-dir", required=True)
    p.add_argument("--base", default=None)
    p.add_argument("--layouts", default=None)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    audit = Path(a.audit).resolve()
    rows = [json.loads(line) for line in (audit / "charts.jsonl").read_text(encoding="utf-8").splitlines() if line]
    layouts = json.loads(Path(a.layouts).read_text(encoding="utf-8")) if a.layouts else {}
    stars = {}
    try:
        import pandas as pd
        meta = pd.read_parquet(audit / "splits" / a.split / "metadata.parquet")
        stars = {(str(r.BeatmapSetFolder), str(r.BeatmapFile)): float(r.DifficultyRating) for r in meta.itertuples()}
    except Exception as e:  # stars then fall back to diagnostic_set's default, and we say so
        print(f"[diag] no star ratings ({type(e).__name__}: {e}); run build_metadata.py on the split first")
    rng = random.Random(a.seed)
    songs = []
    for k in (int(x) for x in a.keys.split(",")):
        pool = [r for r in rows if r.get("split") == a.split and not r["exclude"] and r.get("keys") == k]
        by_comp: dict[str, list[dict]] = {}
        for r in sorted(pool, key=lambda r: r["chart_id"]):
            by_comp.setdefault(r["component"], []).append(r)
        comps = sorted(by_comp)
        rng.shuffle(comps)
        for comp in comps[: a.per_keys]:
            r = rng.choice(by_comp[comp])
            osu = Path(r["osu"])
            song = {"id": f"{r['chart_id']}-{k}k", "audio": r["audio"], "keys": k,
                    "human": str(osu if osu.is_absolute() else (Path.cwd() / osu).resolve()),
                    "hold_ratio": round(r["stats"].get("ln_ratio") or 0.0, 3), "component": comp,
                    "title": r.get("title"), "version": r.get("version")}
            star = stars.get((osu.parent.name, osu.name))
            if star is not None:
                song["stars"] = round(star, 2)
            if r["chart_id"] in layouts:
                song["hands"] = layouts[r["chart_id"]]
            songs.append(song)
        if len(comps) < a.per_keys:
            print(f"[diag] {k}K: only {len(comps)} independent components in {a.split} (asked {a.per_keys})")
    cfg = {"mai_dir": str(Path(a.mai_dir).expanduser().resolve()), "seeds": [int(s) for s in a.seeds.split(",")],
           "selection": {"audit": str(audit), "split": a.split, "seed": a.seed, "per_keys": a.per_keys},
           "songs": songs}
    if a.base:
        cfg["base"] = str(Path(a.base).expanduser().resolve())
    Path(a.out).write_text(json.dumps(cfg, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"[diag] {len(songs)} songs -> {a.out}")


if __name__ == "__main__":
    main()
