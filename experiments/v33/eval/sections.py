#!/usr/bin/env python3
"""List the time sections where methods differ or break rules, for listening and play review.

    python experiments/v33/eval/sections.py --gen GEN_DIR [--window-ms 4000] [--top 6]

Reads ``GEN_DIR/cases/*.json`` (written by run/diagnostic_set.py) and writes
``GEN_DIR/sections.json`` and ``GEN_DIR/sections.md``. For each song and seed, the
chart is cut into fixed windows and each window is scored by what changed:

  * ``violations``: state-machine violations (held column, chord duplicate, range)
    and unrepresentable objects, per candidate
  * ``onset_misses``: reference chord times with no candidate chord within 30 ms
    (the human chart of the same audio is a reference, not musical truth)
  * ``delivered_edits``: notes whose column or time differ between raw and delivered
  * ``column_changes``: notes of one shared skeleton placed in another column by
    another method (e.g. raw V32 against skeleton-arranged V32 or an adapter)

The score only ranks where to look; it is not a quality judgement. Sections with
intentional jacks or repetition can be the requested skill.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import Chart, extract_skeleton, parse_osu, replay  # noqa: E402

COMPARE = [  # (label, method a, method b) on the same seed; "*" matches any adapter suffix
    ("delivered_edits", "v32_raw", "v32_delivered"),
    ("column_changes", "v32_raw", "skel_raw_v32"),
    ("column_changes", "skel_raw_v32", "skel_raw_v32_noholdstate"),
    ("column_changes", "skel_raw_v32", "skel_raw_*"),
]


def load(path: str) -> Chart | None:
    try:
        return parse_osu(Path(path).read_text(encoding="utf-8-sig"), invalid="report")
    except (OSError, ValueError):
        return None


def mmss(ms: int) -> str:
    return f"{ms // 60000}:{ms // 1000 % 60:02d}.{ms % 1000 // 100}"


def violation_times(chart: Chart) -> list[int]:
    sk, a = extract_skeleton(chart)
    times = [v["time"] for v in replay(sk, a).violations]
    times += [b.get("time", 0) for b in chart.metadata.get("invalid_objects", [])]
    return times


def onset_miss_times(ref: Chart, cand: Chart, tol: int = 30) -> list[int]:
    ct = sorted({o.time for o in cand.objects})
    out, j = [], 0
    for t in sorted({o.time for o in ref.objects}):
        while j < len(ct) and ct[j] < t - tol:
            j += 1
        if not (j < len(ct) and abs(ct[j] - t) <= tol):
            out.append(t)
    return out


def changed_times(a: Chart, b: Chart) -> list[int]:
    """Times of notes that differ: by column on a shared skeleton, else by (time, column)."""
    sa, aa = extract_skeleton(a)
    sb, ab = extract_skeleton(b)
    if sa.fingerprint() == sb.fingerprint():
        return [n.time for n in sa.notes if aa[n.id] != ab[n.id]]
    ka = {(o.time, o.column) for o in a.objects}
    kb = {(o.time, o.column) for o in b.objects}
    return sorted(t for t, _ in ka ^ kb)


def song_sections(case: dict, window: int, top: int) -> list[dict]:
    cands = case["candidates"]
    ref = load(case["reference"]) if case.get("reference") else None
    seeds = sorted({name.split("/", 1)[1] for name in cands if "/" in name})
    out = []
    for seed in seeds:
        here = {name.split("/", 1)[0]: load(path) for name, path in cands.items() if name.endswith("/" + seed)}
        events: dict[int, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
        failed = [m for m, c in here.items() if c is None]
        for m, chart in here.items():
            if chart is None:
                continue
            for t in violation_times(chart):
                events[t // window][f"violations:{m}"].append(mmss(t))
            if ref is not None:
                for t in onset_miss_times(ref, chart):
                    events[t // window][f"onset_misses:{m}"].append(mmss(t))
        for label, ma, mb in COMPARE:
            pairs = [(ma, m) for m in here if m != ma and (m == mb or (mb.endswith("*") and m.startswith(mb[:-1])
                                                                  and m != "skel_raw_v32_noholdstate"))]
            for a_name, b_name in pairs:
                a, b = here.get(a_name), here.get(b_name)
                if a is None or b is None:
                    continue
                for t in changed_times(a, b):
                    events[t // window][f"{label}:{a_name}->{b_name}"].append(mmss(t))
        ranked = sorted(events.items(), key=lambda kv: (-sum(len(v) for v in kv[1].values()), kv[0]))
        out.append({"seed": seed, "failed_candidates": failed, "window_ms": window,
                    "sections": [{"start": mmss(w * window), "end": mmss((w + 1) * window),
                                  "score": sum(len(v) for v in d.values()),
                                  "counts": {k: len(v) for k, v in sorted(d.items())}}
                                 for w, d in ranked[:top]]})
    return out


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--gen", required=True)
    p.add_argument("--window-ms", type=int, default=4000)
    p.add_argument("--top", type=int, default=6)
    a = p.parse_args()
    gen = Path(a.gen)
    result = {}
    for case_path in sorted((gen / "cases").glob("*.json")):
        case = json.loads(case_path.read_text(encoding="utf-8"))
        result[case["song"]] = song_sections(case, a.window_ms, a.top)
    (gen / "sections.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
    lines = ["# Sections to review", "",
             "Ranked by how much changed or broke; this is where to look, not a quality score.", ""]
    for song, seeds in result.items():
        for s in seeds:
            lines.append(f"## {song} ({s['seed']})" + (f" - failed: {', '.join(s['failed_candidates'])}"
                                                       if s["failed_candidates"] else ""))
            if not s["sections"]:
                lines += ["", "No differences or violations.", ""]
                continue
            lines += ["", "| Section | Score | What |", "| --- | --- | --- |"]
            for sec in s["sections"]:
                what = "; ".join(f"{k} {v}" for k, v in sec["counts"].items())
                lines.append(f"| {sec['start']}-{sec['end']} | {sec['score']} | {what} |")
            lines.append("")
    (gen / "sections.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"[sections] {len(result)} songs -> {gen / 'sections.md'}")


if __name__ == "__main__":
    main()
