#!/usr/bin/env python3
"""CPU representation audit for the beat-grid codec (no model, no GPU, no audio decoding).

    # charts from the V33 data audit (reuses its split and recording components)
    python3 experiments/beatgrid/audit.py --charts-jsonl W/audit/charts.jsonl --split dev --out OUT
    # Ranked song folders with the research held-out rule (beatmap set id % 3 == 0)
    python3 experiments/beatgrid/audit.py --data-dir RANKED_DIR [RANKED_DIR ...] --heldout --out OUT
    # explicit files
    python3 experiments/beatgrid/audit.py --osu a.osu b.osu --out OUT
    # synthetic fixtures only (exercises the pipeline; says nothing about real charts)
    python3 experiments/beatgrid/audit.py --synthetic 12 --out OUT

Configurations compared on identical charts and identical sections:
  24/zero   24 ticks per beat, residuals dropped on decode
  24/exact  24 ticks per beat, residuals kept (hard gate: exact event multiset)
  48/zero   48 ticks per beat, residuals dropped on decode
The 48/exact round trip is checked too and reported under the gate.

Outputs in OUT: audit.json (machine-readable counts, distributions, exclusions, gate),
charts.jsonl (one row per input chart), sections.jsonl (section boundaries in ms for an
external V32 tokenizer count), divergences.jsonl (first divergence per chart and config)
and REPORT.md (tables generated from audit.json). Exit status 1 when the exact gate fails.

Standard library only (Python 3.10+). Charts are read, never written or copied.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import random
import sys
import time
from collections import Counter, defaultdict
from fractions import Fraction
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "lib"))

import gridcodec as G  # noqa: E402
import holds as H  # noqa: E402
from beatclock import TimingError  # noqa: E402
from synth import random_chart  # noqa: E402


def _load_v33_audit():
    spec = importlib.util.spec_from_file_location("v33_data_audit", HERE.parent / "v33" / "data" / "audit.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


V33_AUDIT = _load_v33_audit()
V32_TOKENS = dict(V33_AUDIT.TOKENS)  # per head / release / sustain event, from experiments/v33/data/audit.py
V32_SUSTAIN_MS = 8000  # token_windows() default sustain interval in that file
CONFIGS = (("24/zero", 24, False), ("24/exact", 24, True), ("48/zero", 48, False))
THRESHOLDS = (2, 5, 10)


# --------------------------------------------------------------------------- inputs


def inputs_from_args(a) -> list[dict]:
    rows = []
    if a.charts_jsonl:
        for line in Path(a.charts_jsonl).read_text(encoding="utf-8").splitlines():
            c = json.loads(line)
            if a.split and c.get("split") != a.split:
                continue
            rows.append({"osu": c["osu"], "group": c.get("audio_sha256") or c.get("component") or c["osu"],
                         "component": c.get("component"), "split": c.get("split"),
                         "v33_exclude": c.get("exclude", [])})
    elif a.data_dir:
        for d in a.data_dir:
            for folder in sorted(p for p in Path(d).iterdir() if p.is_dir()):
                head = folder.name.split(" ")[0]
                set_id = int(head) if head.isdigit() else None
                if a.heldout and (set_id is None or set_id % 3 != 0):
                    continue
                for osu in sorted(folder.glob("*.osu")):
                    rows.append({"osu": str(osu), "group": None, "set_id": set_id, "folder": str(folder)})
    elif a.osu:
        rows = [{"osu": p, "group": None} for p in a.osu]
    else:
        for keys in (4, 7, 10):
            for seed in range(a.synthetic):
                rows.append({"osu": f"synthetic:{keys}k:{seed}", "group": f"synthetic:{keys}k:{seed}",
                             "text": random_chart(keys, seed)})
    if a.max_charts:
        rows = rows[: a.max_charts]
    return rows


def recording_group(row: dict, text: str) -> str:
    """Audio bytes when available, else beatmap folder + AudioFilename (conservative join)."""
    if row.get("group"):
        return row["group"]
    audio = G.general_value(text, "General", "AudioFilename") or ""
    path = Path(row["osu"]).parent / audio
    if audio and path.is_file():
        return "sha256:" + V33_AUDIT.sha256_file(path)
    return f"folder:{Path(row['osu']).parent.name}/{audio}"


# --------------------------------------------------------------------------- statistics


def hist_stats(h: Counter) -> dict:
    """Signed and absolute distribution of an integer histogram {value: count}."""
    n = sum(h.values())
    if not n:
        return {"n": 0}
    absh = Counter()
    for v, c in h.items():
        absh[abs(v)] += c

    def pct(hist, q):
        target, acc = q * (n - 1), 0
        for v in sorted(hist):
            acc += hist[v]
            if acc - 1 >= target:
                return v
        return max(hist)

    out = {"n": n, "nonzero": n - h.get(0, 0),
           "signed": {"min": min(h), "p1": pct(h, 0.01), "p50": pct(h, 0.5), "p99": pct(h, 0.99), "max": max(h),
                      "mean": round(sum(v * c for v, c in h.items()) / n, 4)},
           "abs": {"p50": pct(absh, 0.5), "p95": pct(absh, 0.95), "p99": pct(absh, 0.99), "max": max(absh)}}
    for t in THRESHOLDS:
        k = sum(c for v, c in absh.items() if v > t)
        out[f"over_{t}ms"] = k
        out[f"over_{t}ms_pct"] = round(100 * k / n, 4)
    return out


def dist(values: list[float]) -> dict:
    if not values:
        return {"n": 0}
    s = sorted(values)
    return {"n": len(s), "median": s[len(s) // 2], "p95": s[int(0.95 * (len(s) - 1))], "max": s[-1],
            "mean": round(sum(s) / len(s), 3)}


def bootstrap_mean(values: list[float], seed: int = 0, rounds: int = 1000) -> list[float] | None:
    """95% percentile bootstrap interval of a mean over songs (seeded, deterministic)."""
    if len(values) < 2:
        return None
    rng = random.Random(seed)
    means = sorted(sum(rng.choice(values) for _ in values) / len(values) for _ in range(rounds))
    return [round(means[int(0.025 * rounds)], 4), round(means[int(0.975 * rounds) - 1], 4)]


# --------------------------------------------------------------------------- per chart


def v32_estimate(events, lo: Fraction, hi: Fraction | None) -> int:
    """Formula estimate of V32 map tokens for heads in [lo, hi): NOT the real tokenizer."""
    n = 0
    for e in events:
        if e.time < lo or (hi is not None and e.time >= hi):
            continue
        n += V32_TOKENS["head"]
        if e.release is not None:
            n += V32_TOKENS["release"]
            t = e.time + V32_SUSTAIN_MS
            while t < e.release - 10:
                n += V32_TOKENS["sustain"]
                t += V32_SUSTAIN_MS
    return n


def section_bounds(grid24: G.GridChart, window_beats: int) -> list[tuple[Fraction, Fraction | None, int, int]]:
    """Sections as ms intervals from the 24-tick row clock: [lo, hi), plus 24-row range."""
    step = window_beats * 24
    out = []
    for r0 in range(0, grid24.rows.total, step):
        r1 = min(grid24.rows.total, r0 + step)
        lo = grid24.rows.row_time(r0)
        hi = grid24.rows.row_time(r1) if r1 < grid24.rows.total else None
        out.append((lo, hi, r0, r1))
    return out


def section_stats(grid: G.GridChart, dense: G.DenseChart, lo: Fraction, hi: Fraction | None,
                  window_beats: int, exact: bool) -> dict:
    r0 = grid.rows.first_row_at_or_after(lo)
    r1 = grid.rows.total if hi is None else grid.rows.first_row_at_or_after(hi)
    R = r1 - r0
    cap = window_beats * grid.tpb
    R_pad = max(R, cap)
    K = dense.keys
    nonempty = active = 0
    for r in range(r0, r1):
        row_any = False
        for lane in range(K):
            i = r * K + lane
            if dense.attack[i] or dense.release[i]:
                row_any = True
            if dense.attack[i] or dense.release[i] or dense.sustain[i]:
                active += 1
        nonempty += row_any
    # model tensor at fixed lane width K_MAX: attack, release, sustain, known, target (u8)
    # + row_valid (u8) + lane_valid (u8) [+ two int16 residual channels in exact mode]
    per_cell = 5 + (4 if exact else 0)
    dense_bytes = R_pad * G.K_MAX * per_cell + R_pad + G.K_MAX
    # sparse packing: nonempty rows only, each with an int32 row index (the explicit time gap)
    sparse_bytes = nonempty * (G.K_MAX * per_cell + 4) + G.K_MAX
    return {"rows": R, "rows_padded": R_pad, "padding": R_pad - R, "nonempty_rows": nonempty,
            "active_cells": active, "dense_bytes": dense_bytes, "sparse_bytes": sparse_bytes}


def audit_chart(row: dict, windows: list[int]) -> dict:
    # V33 exclusion reasons are kept for reference only: this audit measures every chart in scope
    out: dict = {"osu": row["osu"], "split": row.get("split"), "v33_exclude": row.get("v33_exclude")}
    try:
        raw = row["text"].encode("utf-8") if "text" in row else Path(row["osu"]).read_bytes()
    except OSError as exc:
        return out | {"excluded": "unreadable", "detail": str(exc)}
    out["osu_sha256"] = hashlib.sha256(raw).hexdigest()
    try:
        text = row["text"] if "text" in row else raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        return out | {"excluded": "not_utf8", "detail": str(exc)}
    try:
        chart = G.parse_exact(text)
    except G.ChartError as exc:
        return out | {"excluded": exc.reason, "detail": exc.detail}
    out["keys"] = chart.keys
    out["group"] = recording_group(row, text)
    out["exact_layer_bytes_equal"] = G.write_osu(chart, chart.events) == (text[1:] if text.startswith("﻿") else text)
    if chart.problems:
        return out | {"excluded": "nonpositive_ln", "detail": chart.problems[:5], "problems": len(chart.problems)}
    if chart.segments is None:
        return out | {"excluded": "unsupported_timing:" + chart.timing_error["reason"], "detail": chart.timing_error}
    if not chart.events:
        return out | {"excluded": "no_objects"}
    out["timing_notes"] = chart.timing_notes
    out["red_lines"] = len(chart.segments)
    ev = chart.events
    onsets = Counter(e.time for e in ev)
    out["counts"] = {"heads": len(ev), "lns": sum(e.release is not None for e in ev),
                     "onsets": len(onsets), "chords": sum(1 for c in onsets.values() if c > 1)}
    base_viol = Counter(v.reason for v in H.validate(chart.keys, ev))
    out["source_violations"] = dict(base_viol)
    src_set = G.multiset(ev)
    grids, denses, cfg_out = {}, {}, {}
    for tpb in (24, 48):
        t0 = time.perf_counter()
        try:
            g = G.encode(chart, tpb)
            d = G.build_dense(g)
        except TimingError as exc:
            return out | {"excluded": "unsupported_timing:" + exc.reason, "detail": exc.detail}
        t1 = time.perf_counter()
        exact_events = G.decode(g, True)
        dense_events = G.roundtrip_dense(chart, g, d)
        t2 = time.perf_counter()
        grids[tpb], denses[tpb] = g, d
        out.setdefault("gate", {})[f"{tpb}/exact"] = {
            "interchange_equal": G.multiset(exact_events) == src_set,
            "dense_plus_sidecar_equal": G.multiset(dense_events) == src_set,
            "first_divergence": G.first_divergence(G.multiset(dense_events), src_set),
        }
        out.setdefault("resources", {})[str(tpb)] = {
            "encode_s": round(t1 - t0, 6), "decode_s": round(t2 - t1, 6),
            "interchange_bytes": len(G.dumps(g).encode()), "rows": g.rows.total,
            "dense_chart_bytes": g.rows.total * chart.keys * 3 + g.rows.total * chart.keys * 4,
        }
    for name, tpb, exact in CONFIGS:
        g, d = grids[tpb], denses[tpb]
        by_id = {e.id: e for e in ev}
        time_of = {ge.id: g.clock.time_of(ge.head) for ge in g.events}
        head_rows: dict[int, set] = defaultdict(set)
        onset_rows: dict[int, set] = defaultdict(set)
        for ge in g.events:
            head_rows[g.head_row[ge.id]].add(time_of[ge.id])
            onset_rows[time_of[ge.id]].add(g.head_row[ge.id])
        dec = G.decode(g, exact)
        dec_set = G.multiset(dec)
        head_err, rel_err = Counter(), Counter()
        for de in dec:
            se = by_id[de.id]
            head_err[de.time - se.time] += 1
            if se.release is not None:
                rel_err[de.release - se.release] += 1
        zero_viol = Counter(v.reason for v in H.validate(chart.keys, dec))
        new_viol = {k: zero_viol[k] - base_viol.get(k, 0) for k in zero_viol if zero_viol[k] > base_viol.get(k, 0)}
        div = G.first_divergence(dec_set, src_set)
        div_info = None
        if div is not None:
            key = div[1] or div[0]
            match = next((ge for ge in g.events if by_id[ge.id].key() == key), None) if key else None
            div_info = {"decoded": div[0], "source": div[1],
                        "segment": None if match is None else match.head.seg,
                        "segment_line": None if match is None else g.clock.segments[match.head.seg].line}
        cfg_out[name] = {
            "multiset_equal": div is None, "first_divergence": div_info,
            "head_err": dict(head_err), "release_err": dict(rel_err),
            "sidecar": dict(Counter(g.sidecar.values())),
            "chord_merges": sum(1 for s in head_rows.values() if len(s) > 1),
            "chord_splits": sum(1 for s in onset_rows.values() if len(s) > 1),
            "short_ln_collapses": sum(1 for ge in g.events if ge.release is not None and g.release_row[ge.id] == g.head_row[ge.id]),
            "constrained_ticks": sum(ge.head.constrained for ge in g.events)
            + sum(ge.release.constrained for ge in g.events if ge.release is not None),
            "new_violations": new_viol,
        }
    out["configs"] = cfg_out
    sections = []
    for w in windows:
        for i, (lo, hi, r0, r1) in enumerate(section_bounds(grids[24], w)):
            s = {"window_beats": w, "index": i, "start_ms": str(lo), "end_ms": None if hi is None else str(hi),
                 "heads": sum(1 for e in ev if e.time >= lo and (hi is None or e.time < hi)),
                 "v32_tokens_estimate": v32_estimate(ev, lo, hi)}
            for name, tpb, exact in CONFIGS:
                s[name] = section_stats(grids[tpb], denses[tpb], lo, hi, w, exact)
            sections.append(s)
    out["sections"] = sections
    return out


# --------------------------------------------------------------------------- aggregation


def aggregate(charts: list[dict], windows: list[int]) -> dict:
    ok = [c for c in charts if "configs" in c]
    excl = Counter(c["excluded"].split(":")[0] if c.get("excluded") else "?" for c in charts if c.get("excluded"))
    excl_detail = Counter(c["excluded"] for c in charts if c.get("excluded"))
    per_keys: dict = {}
    for keys in sorted({c["keys"] for c in ok}):
        cs = [c for c in ok if c["keys"] == keys]
        k = {"charts": len(cs), "recordings": len({c["group"] for c in cs}),
             "heads": sum(c["counts"]["heads"] for c in cs), "lns": sum(c["counts"]["lns"] for c in cs),
             "onsets": sum(c["counts"]["onsets"] for c in cs), "chords": sum(c["counts"]["chords"] for c in cs),
             "charts_with_source_violations": sum(1 for c in cs if c["source_violations"]),
             "configs": {}}
        for name, _tpb, _exact in CONFIGS:
            he, re_ = Counter(), Counter()
            side, newv = Counter(), Counter()
            merges = splits = collapses = constrained = equal = 0
            for c in cs:
                cfg = c["configs"][name]
                he.update({int(v): n for v, n in cfg["head_err"].items()})
                re_.update({int(v): n for v, n in cfg["release_err"].items()})
                side.update(cfg["sidecar"])
                newv.update(cfg["new_violations"])
                merges += cfg["chord_merges"]
                splits += cfg["chord_splits"]
                collapses += cfg["short_ln_collapses"]
                constrained += cfg["constrained_ticks"]
                equal += cfg["multiset_equal"]
            # song level: per recording, the share of heads off by more than 5 ms
            song = defaultdict(lambda: [0, 0])
            for c in cs:
                h = c["configs"][name]["head_err"]
                song[c["group"]][0] += sum(n for v, n in h.items() if abs(int(v)) > 5)
                song[c["group"]][1] += sum(h.values())
            rates = [100 * a / b for a, b in (song[g] for g in sorted(song)) if b]
            k["configs"][name] = {
                "head_error_ms": hist_stats(he), "release_error_ms": hist_stats(re_),
                "charts_multiset_equal": equal, "sidecar_events": dict(side), "chord_merges": merges,
                "chord_splits": splits, "short_ln_collapses": collapses, "constrained_ticks": constrained,
                "new_violations_after_decode": dict(newv),
                "song_head_over_5ms_pct": {"songs": len(rates), **dist([round(r, 4) for r in rates]),
                                           "bootstrap95_mean": bootstrap_mean(rates)},
            }
        k["sections"] = {}
        for w in windows:
            ss = [s for c in cs for s in c["sections"] if s["window_beats"] == w]
            entry = {"sections": len(ss), "v32_tokens_estimate": dist([s["v32_tokens_estimate"] for s in ss]),
                     "heads": dist([s["heads"] for s in ss])}
            for name, _tpb, _exact in CONFIGS:
                entry[name] = {f: dist([s[name][f] for s in ss]) for f in
                               ("rows", "padding", "nonempty_rows", "active_cells", "dense_bytes", "sparse_bytes")}
            k["sections"][str(w)] = entry
        res = {tpb: {f: dist([c["resources"][tpb][f] for c in cs]) for f in
                     ("encode_s", "decode_s", "interchange_bytes", "rows", "dense_chart_bytes")} for tpb in ("24", "48")}
        k["resources"] = res
        per_keys[str(keys)] = k
    gate_fail = [c["osu"] for c in ok for g in c["gate"].values()
                 if not (g["interchange_equal"] and g["dense_plus_sidecar_equal"])]
    exact_layer_fail = [c["osu"] for c in charts if c.get("exact_layer_bytes_equal") is False]
    return {
        "inputs": len(charts), "audited": len(ok), "excluded": dict(excl), "excluded_detail": dict(excl_detail),
        "gate": {"exact_roundtrip_failures": len(gate_fail), "examples": gate_fail[:20],
                 "exact_layer_byte_failures": len(exact_layer_fail), "exact_layer_examples": exact_layer_fail[:20],
                 "passed": not gate_fail and not exact_layer_fail},
        "per_keys": per_keys,
    }


# --------------------------------------------------------------------------- report


def report_md(summary: dict, meta: dict) -> str:
    L = ["# Beat-grid representation audit", "",
         f"Source: {meta['source']}. Charts in: {summary['inputs']}, audited: {summary['audited']}.",
         f"Generated by `experiments/beatgrid/audit.py` at commit `{meta['commit']}`.", ""]
    if meta.get("synthetic"):
        L += ["**Synthetic fixtures only.** These numbers exercise the pipeline; they are not evidence about "
              "Ranked charts.", ""]
    g = summary["gate"]
    L += [f"Exact gate (24/exact and 48/exact, interchange and dense+sidecar; exact layer bytes): "
          f"**{'PASS' if g['passed'] else 'FAIL'}** ({g['exact_roundtrip_failures']} round-trip failures, "
          f"{g['exact_layer_byte_failures']} byte failures).", "",
          f"Exclusions: {json.dumps(summary['excluded_detail'])}", "",
          "## Errors per key count (ms, decoded minus source)", "",
          "| K | config | charts | recordings | heads | head >2 / >5 / >10 ms % | head abs p95 / p99 / max | "
          "LN releases | release >2 / >5 / >10 ms % | release abs p95 / p99 / max | charts exact |",
          "|---|---|---|---|---|---|---|---|---|---|---|"]
    for keys, k in summary["per_keys"].items():
        for name, c in k["configs"].items():
            h, r = c["head_error_ms"], c["release_error_ms"]

            def pc(x):
                return " / ".join(str(x.get(f"over_{t}ms_pct", "-")) for t in THRESHOLDS)

            def ab(x):
                return " / ".join(str(x.get("abs", {}).get(f, "-")) for f in ("p95", "p99", "max"))
            L.append(f"| {keys} | {name} | {k['charts']} | {k['recordings']} | {h.get('n', 0)} | {pc(h)} | {ab(h)} | "
                     f"{r.get('n', 0)} | {pc(r)} | {ab(r)} | {c['charts_multiset_equal']} |")
    L += ["", "## Collisions and fallbacks", "",
          "| K | config | sidecar events | chord merges | chord splits | short-LN collapses | constrained ticks | "
          "new violations after decode | song mean head >5 ms % (95% CI) |", "|---|---|---|---|---|---|---|---|---|"]
    for keys, k in summary["per_keys"].items():
        for name, c in k["configs"].items():
            s = c["song_head_over_5ms_pct"]
            L.append(f"| {keys} | {name} | {json.dumps(c['sidecar_events'])} | {c['chord_merges']} | {c['chord_splits']} | "
                     f"{c['short_ln_collapses']} | {c['constrained_ticks']} | {json.dumps(c['new_violations_after_decode'])} | "
                     f"{s.get('mean', '-')} ({s.get('bootstrap95_mean')}) |")
    L += ["", "## Section sizes (medians; V32 tokens are a formula estimate, not the tokenizer)", "",
          "| K | beats | sections | heads | V32 est. tokens | config | rows | nonempty rows | active cells | "
          "dense bytes | sparse bytes |", "|---|---|---|---|---|---|---|---|---|---|---|"]
    for keys, k in summary["per_keys"].items():
        for w, s in k["sections"].items():
            for name in (n for n, _, _ in CONFIGS):
                c = s[name]
                L.append(f"| {keys} | {w} | {s['sections']} | {s['heads'].get('median')} | "
                         f"{s['v32_tokens_estimate'].get('median')} | {name} | {c['rows'].get('median')} | "
                         f"{c['nonempty_rows'].get('median')} | {c['active_cells'].get('median')} | "
                         f"{c['dense_bytes'].get('median')} | {c['sparse_bytes'].get('median')} |")
    L += ["", "## Resources per chart (medians)", "",
          "| K | tpb | encode s | decode s | interchange bytes | rows |", "|---|---|---|---|---|---|"]
    for keys, k in summary["per_keys"].items():
        for tpb, r in k["resources"].items():
            L.append(f"| {keys} | {tpb} | {r['encode_s'].get('median')} | {r['decode_s'].get('median')} | "
                     f"{r['interchange_bytes'].get('median')} | {r['rows'].get('median')} |")
    L += ["", f"Peak host RAM (max RSS): {meta.get('max_rss_mb')} MB. Wall time: {meta.get('wall_s')} s.", ""]
    return "\n".join(L)


def git_commit() -> str:
    head = HERE.parents[1] / ".git" / "HEAD"
    try:
        ref = head.read_text().strip()
        if ref.startswith("ref: "):
            return (HERE.parents[1] / ".git" / ref[5:]).read_text().strip()[:12]
        return ref[:12]
    except OSError:
        return "unknown"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--charts-jsonl", help="charts.jsonl from experiments/v33/data/audit.py")
    src.add_argument("--data-dir", nargs="+", help="folders of '<set id> Artist - Title' beatmap folders")
    src.add_argument("--osu", nargs="+")
    src.add_argument("--synthetic", type=int, help="N seeds each for 4K, 7K and 10K fixtures")
    p.add_argument("--split", help="with --charts-jsonl: keep only this split (train/dev/final)")
    p.add_argument("--heldout", action="store_true", help="with --data-dir: only set id %% 3 == 0")
    p.add_argument("--keys", default="4-10", help="key counts to audit, e.g. 4-10 or 4,7")
    p.add_argument("--windows", default="32,64,128", help="section lengths in beats")
    p.add_argument("--max-charts", type=int, default=0)
    p.add_argument("--out", required=True)
    a = p.parse_args(argv)
    if a.split == "final":
        p.error("the final split stays sealed until all choices are fixed")
    if "-" in a.keys:
        lo, hi = (int(x) for x in a.keys.split("-"))
        keys = set(range(lo, hi + 1))
    else:
        keys = {int(x) for x in a.keys.split(",")}
    windows = [int(x) for x in a.windows.split(",")]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    charts = []
    for row in inputs_from_args(a):
        c = audit_chart(row, windows)
        if "keys" in c and c["keys"] not in keys:
            c = {k: v for k, v in c.items() if k in ("osu", "osu_sha256", "keys", "group", "split", "v33_exclude")}
            c["excluded"] = "keys_out_of_scope"
        charts.append(c)
    summary = aggregate(charts, windows)
    try:
        import resource
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        max_rss_mb = round(rss / (1024 * 1024 if sys.platform == "darwin" else 1024), 1)
    except ImportError:
        max_rss_mb = None
    meta = {"source": a.charts_jsonl or a.data_dir or ("synthetic" if a.synthetic else "osu files"),
            "split": a.split, "heldout_rule": "set id % 3 == 0" if a.heldout else None,
            "synthetic": bool(a.synthetic), "keys": sorted(keys), "windows_beats": windows,
            "configs": [n for n, _, _ in CONFIGS], "commit": git_commit(), "python": sys.version.split()[0],
            "v32_token_formula": {"per_event": V32_TOKENS, "sustain_ms": V32_SUSTAIN_MS,
                                  "note": "estimate from experiments/v33/data/audit.py; excludes timing/beat, "
                                          "special and context tokens; not the pinned tokenizer"},
            "wall_s": round(time.perf_counter() - started, 2), "max_rss_mb": max_rss_mb}
    (out / "audit.json").write_text(json.dumps({"meta": meta, **summary}, indent=1, sort_keys=True), encoding="utf-8")
    with open(out / "charts.jsonl", "w", encoding="utf-8") as f:
        for c in charts:
            f.write(json.dumps({k: v for k, v in c.items() if k != "sections"}, sort_keys=True) + "\n")
    with open(out / "sections.jsonl", "w", encoding="utf-8") as f:
        for c in charts:
            for s in c.get("sections", []):
                f.write(json.dumps({"osu": c["osu"], "osu_sha256": c["osu_sha256"], "keys": c["keys"],
                                    "group": c["group"], **{k: s[k] for k in ("window_beats", "index", "start_ms",
                                                                               "end_ms", "heads", "v32_tokens_estimate")}},
                                   sort_keys=True) + "\n")
    with open(out / "divergences.jsonl", "w", encoding="utf-8") as f:
        for c in charts:
            for name, cfg in c.get("configs", {}).items():
                if cfg["first_divergence"] is not None:
                    f.write(json.dumps({"osu": c["osu"], "config": name, **cfg["first_divergence"]}) + "\n")
    (out / "REPORT.md").write_text(report_md(summary, meta), encoding="utf-8")
    print(json.dumps({"audited": summary["audited"], "excluded": summary["excluded"], "gate": summary["gate"]["passed"]}))
    return 0 if summary["gate"]["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
