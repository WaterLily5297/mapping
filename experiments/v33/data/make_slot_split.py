#!/usr/bin/env python3
"""Make a slot copy of an audited split for Stage 1 (rhythm and polyphony without layout).

    python experiments/v33/data/make_slot_split.py SPLIT_DIR OUT_DIR

SPLIT_DIR is a split from data/audit.py (manifest.json, metadata.parquet, data/<set>/...).
OUT_DIR gets the same manifest and metadata.parquet (star ratings stay those of the real
charts, so difficulty conditioning keeps its meaning), and data/<set>/ folders whose
.osu files are rewritten with lib/slots.py. Audio and other files are symlinked, not copied.
A chart that cannot be rewritten stops the run (it is listed in slot_report.json),
because silently dropping it would change the split.

Train on it with ``--no-flip``: mirroring would turn slot 0 into the highest column.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))

from slots import slot_chart  # noqa: E402


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("split")
    p.add_argument("out")
    a = p.parse_args()
    src, out = Path(a.split).resolve(), Path(a.out).resolve()
    manifest = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
    if not (src / "metadata.parquet").exists():
        sys.exit(f"{src / 'metadata.parquet'} missing: build it for the real split first (scripts/lora/build_metadata.py)")
    out.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src / "manifest.json", out / "manifest.json")
    shutil.copyfile(src / "metadata.parquet", out / "metadata.parquet")
    charts = {(m["BeatmapSetFolder"], m["BeatmapFile"]) for m in manifest["beatmaps"]}
    report = {"source": str(src), "charts": [], "failures": []}
    for folder in sorted({f for f, _ in charts}):
        sd, od = (src / "data" / folder).resolve(), out / "data" / folder
        od.mkdir(parents=True, exist_ok=True)
        for f in sorted(sd.iterdir()):
            target = od / f.name
            if target.exists() or target.is_symlink():
                target.unlink()
            if (folder, f.name) in charts:
                try:
                    text, stats = slot_chart(f.read_text(encoding="utf-8-sig"))
                except Exception as e:  # recorded, then the run fails below
                    report["failures"].append({"chart": f"{folder}/{f.name}", "error": f"{type(e).__name__}: {e}"})
                    continue
                target.write_text(text, encoding="utf-8")
                report["charts"].append({"chart": f"{folder}/{f.name}", **stats})
            else:
                target.symlink_to(f)
    n = len(report["charts"])
    report["summary"] = {"charts": n, "failures": len(report["failures"]),
                         "notes": sum(c["notes"] for c in report["charts"]),
                         "changed_columns": sum(c["changed_columns"] for c in report["charts"])}
    (out / "slot_report.json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    print(json.dumps(report["summary"]))
    if report["failures"]:
        sys.exit(f"{len(report['failures'])} charts could not be rewritten; see {out / 'slot_report.json'}")


if __name__ == "__main__":
    main()
