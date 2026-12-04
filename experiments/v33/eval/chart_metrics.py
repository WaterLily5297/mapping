#!/usr/bin/env python3
"""Automatic chart comparisons for the V33 experiments (standard library only).

These are diagnostics, not quality scores. Fewer jacks, balanced hands or a lower
loss are not automatically better charting; intentional jacks, repetition, one-hand
load and dense holds can be the requested skill. Blind play review is separate.

    python experiments/v33/eval/chart_metrics.py --case CASE.json --out OUT.json

CASE.json::

    {"song": "recording-id", "keys": 7, "hands": "LLLxRRR" | null,
     "reference": "human.osu" | null,          # a human chart of the same audio, if any
     "skeleton": "skeleton-source.osu" | null,  # the supplied skeleton, for preservation checks
     "candidates": {"v32_raw/s1": "a.osu", "v32_delivered/s1": "b.osu", "skel_raw_v32/s1": "c.osu"},
     "status_by_candidate": {"skel_raw_v32/s1": {"status": "not_run", "reason": "no V32 raw chart"}}}

Candidates are named ``<method>/<seed>``. Every planned candidate stays in the
table. Its status is ``ok``, ``failed`` (the run failed, or its chart is missing or
unreadable) or ``not_run`` (a prerequisite output was missing, so it was never
started), as declared in ``status_by_candidate`` or found when loading the file.

The summary counts the three statuses per method. ``onset_f1`` scores a failed or
not-run generation as 0 (it placed no onsets), so failures cannot raise a method's
mean; ``onset_f1_ok_only``, ``exact_column`` and ``violations`` describe the charts
that exist. ``vs_<baseline>`` compares each method with the baseline method on the
songs where both have at least one ``ok`` chart (paired, bootstrap over songs).

``hands`` must be given explicitly ("L"/"R"/"x" per column); it is never inferred
from the key count. Onset matching against the reference uses it only as a
reference chart, not as ground truth for the music.
"""
from __future__ import annotations

import argparse
import json
import random
import statistics
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import Chart, extract_skeleton, parse_osu, replay  # noqa: E402


def chords(chart: Chart) -> list[tuple[int, tuple[int, ...]]]:
    by_time: dict[int, list[int]] = {}
    for o in chart.objects:
        by_time.setdefault(o.time, []).append(o.column)
    return [(t, tuple(sorted(cols))) for t, cols in sorted(by_time.items())]


def structure(chart: Chart, hands: str | None = None) -> dict:
    objs = sorted(chart.objects, key=lambda o: (o.time, o.column))
    ch = chords(chart)
    span = (max((o.end or o.time) for o in objs) - objs[0].time) / 1000 if objs else 0
    col_use = Counter(o.column for o in objs)
    # jacks: a head in the same column as a head of the previous chord
    jacks, fast_jacks, chordjacks = 0, 0, 0
    for (t0, c0), (t1, c1) in zip(ch, ch[1:]):
        shared = set(c0) & set(c1)
        jacks += len(shared)
        if shared and t1 - t0 <= 120:
            fast_jacks += len(shared)
        if len(c1) >= 2 and len(shared) >= 2:
            chordjacks += 1
    # trills: alternating two single-note columns a-b-a-b
    trills = sum(1 for a, b, c, d in zip(ch, ch[1:], ch[2:], ch[3:])
                 if all(len(x[1]) == 1 for x in (a, b, c, d)) and a[1] == c[1] and b[1] == d[1] and a[1] != b[1])
    # repetition: an 8-chord column pattern (rhythm-normalised) seen earlier in the chart
    pats = [tuple(c for _, c in ch[i:i + 8]) for i in range(0, max(0, len(ch) - 7))]
    seen, repeats = set(), 0
    for p in pats:
        repeats += p in seen
        seen.add(p)
    holds = [o for o in objs if o.end is not None]
    events = sorted([(h.time, 1) for h in holds] + [(h.end, -1) for h in holds], key=lambda e: (e[0], e[1]))
    active, max_active = 0, 0
    for _, d in events:
        active += d
        max_active = max(max_active, active)
    under_hold = sum(1 for o in objs if any(h.time < o.time < h.end and h.column != o.column for h in holds))
    out = {
        "notes": len(objs), "holds": len(holds), "chords": len(ch), "seconds": round(span, 3),
        "nps": round(len(objs) / span, 3) if span else None,
        "column_share": [round(col_use[c] / len(objs), 4) if objs else 0 for c in range(chart.keys)],
        "max_column_share": round(max(col_use.values()) / len(objs), 4) if objs else None,
        "jacks": jacks, "fast_jacks_le_120ms": fast_jacks, "chordjack_transitions": chordjacks,
        "trill_quads": trills, "repeated_8chord_patterns": repeats,
        "repeated_8chord_share": round(repeats / len(pats), 4) if pats else None,
        "max_simultaneous_holds": max_active, "notes_under_other_holds": under_hold,
    }
    if hands:
        if len(hands) != chart.keys:
            raise ValueError(f"hands '{hands}' does not match {chart.keys} keys")
        left = sum(1 for o in objs if hands[o.column] == "L")
        right = sum(1 for o in objs if hands[o.column] == "R")
        out["left_share"] = round(left / max(1, left + right), 4)
    return out


def onset_match(ref: Chart, cand: Chart, tol: int = 30) -> dict:
    """Greedy one-to-one matching of chord times; reference chart, not musical truth."""
    rt, ct = sorted({o.time for o in ref.objects}), sorted({o.time for o in cand.objects})
    i = j = hit = 0
    errors = []
    while i < len(rt) and j < len(ct):
        d = ct[j] - rt[i]
        if abs(d) <= tol:
            hit += 1
            errors.append(d)
            i += 1
            j += 1
        elif d < 0:
            j += 1
        else:
            i += 1
    p = hit / len(ct) if ct else 0.0
    r = hit / len(rt) if rt else 0.0
    return {"tolerance_ms": tol, "precision": round(p, 4), "recall": round(r, 4),
            "f1": round(2 * p * r / (p + r), 4) if p + r else 0.0,
            "median_abs_error_ms": statistics.median(abs(e) for e in errors) if errors else None}


def release_match(ref: Chart, cand: Chart, tol: int = 30) -> dict:
    """For holds whose heads match in time and column, the release-time error."""
    ref_holds = {(o.time, o.column): o.end for o in ref.objects if o.end is not None}
    errs = [o.end - ref_holds[(o.time, o.column)] for o in cand.objects
            if o.end is not None and (o.time, o.column) in ref_holds]
    near = [e for e in errs if abs(e) <= tol]
    return {"matched_holds": len(errs), "release_within_tol": len(near),
            "median_abs_release_error_ms": statistics.median(abs(e) for e in errs) if errs else None}


def skeleton_preservation(source: Chart, cand: Chart) -> dict:
    s, _ = extract_skeleton(source)
    c, _ = extract_skeleton(cand)
    key = lambda n: (n.time, n.kind, n.end)  # noqa: E731
    sc, cc = Counter(map(key, s.notes)), Counter(map(key, c.notes))
    return {"exact": s.fingerprint() == c.fingerprint(),
            "missing": sum((sc - cc).values()), "extra": sum((cc - sc).values())}


def column_agreement(ref: Chart, cand: Chart) -> dict | None:
    """Only meaningful when both share a skeleton. Several arrangements can be valid."""
    rs, ra = extract_skeleton(ref)
    cs, ca = extract_skeleton(cand)
    if rs.fingerprint() != cs.fingerprint():
        return None
    k = ref.keys
    exact = sum(ra[i] == ca[i] for i in ra) / len(ra) if ra else None
    mirror = sum(ra[i] == k - 1 - ca[i] for i in ra) / len(ra) if ra else None
    rc, cc = dict(chords(ref)), dict(chords(cand))
    chord_sets = sum(rc[t] == cc.get(t) for t in rc) / len(rc) if rc else None
    return {"exact_column": round(exact, 4), "mirrored_column": round(mirror, 4),
            "chord_set": round(chord_sets, 4)}


def evaluate_case(case: dict, base: Path) -> dict:
    load = lambda p: parse_osu((base / p).read_text(encoding="utf-8-sig"), invalid="report")  # noqa: E731
    ref = load(case["reference"]) if case.get("reference") else None
    skel = load(case["skeleton"]) if case.get("skeleton") else None
    hands = case.get("hands")
    out = {"song": case["song"], "keys": case["keys"], "candidates": {}}
    if ref:
        out["reference"] = structure(ref, hands)
    declared = case.get("status_by_candidate") or {}
    for name, path in case["candidates"].items():
        st = declared.get(name)
        if st and st.get("status") != "ok":
            if st.get("status") not in ("failed", "not_run"):
                raise ValueError(f"{case['song']}: unknown status {st.get('status')!r} for {name}")
            out["candidates"][name] = {"status": st["status"], "error": st.get("reason")}
            continue
        try:
            chart = load(path)
        except (OSError, ValueError) as e:  # a failed generation stays in the table
            out["candidates"][name] = {"status": "failed", "error": str(e)}
            continue
        sk, a = extract_skeleton(chart)
        rep = replay(sk, a)
        row = {"status": "ok", "structure": structure(chart, hands),
               "violations": Counter(v["reason"] for v in rep.violations)}
        for bad in chart.metadata.get("invalid_objects", []):
            row["violations"][bad["reason"]] += 1
        own_skel = (case.get("skeleton_by_candidate") or {}).get(name)
        if own_skel:
            row["skeleton"] = skeleton_preservation(load(own_skel), chart)
        elif skel:
            row["skeleton"] = skeleton_preservation(skel, chart)
        if ref:
            row["onsets_vs_reference"] = onset_match(ref, chart)
            row["releases_vs_reference"] = release_match(ref, chart)
            agree = column_agreement(ref, chart)
            if agree:
                row["columns_vs_reference"] = agree
            r, c = out["reference"], row["structure"]
            row["technique_ratio_vs_reference"] = {
                k: (round(c[k] / r[k], 3) if r[k] else None)
                for k in ("jacks", "chordjack_transitions", "trill_quads", "holds", "notes_under_other_holds")}
        out["candidates"][name] = row
    return out


def bootstrap_mean(values: list[float], reps: int = 2000, seed: int = 33) -> dict:
    """Mean and 95% interval resampling songs (recordings), not windows."""
    vals = [v for v in values if v is not None]
    if not vals:
        return {"n": 0}
    rng = random.Random(seed)
    means = sorted(statistics.fmean(rng.choices(vals, k=len(vals))) for _ in range(reps))
    return {"n": len(vals), "mean": round(statistics.fmean(vals), 4),
            "ci95": [round(means[int(0.025 * reps)], 4), round(means[int(0.975 * reps) - 1], 4)]}


def per_song_values(rows: list[dict], has_reference: bool) -> dict:
    """Seed-averaged values of one method on one song. Failed and not-run rows count as onset F1 = 0."""
    ok = [x for x in rows if x.get("status") == "ok"]
    f1_all = [x["onsets_vs_reference"]["f1"] if x.get("status") == "ok" else 0.0 for x in rows]
    f1_ok = [x["onsets_vs_reference"]["f1"] for x in ok]
    col = [x["columns_vs_reference"]["exact_column"] for x in ok if "columns_vs_reference" in x]
    if not has_reference:
        f1_all = f1_ok = []
    return {
        "onset_f1": statistics.fmean(f1_all) if f1_all else None,
        "onset_f1_ok_only": statistics.fmean(f1_ok) if f1_ok else None,
        "exact_column": statistics.fmean(col) if col else None,
        "violations": statistics.fmean(sum(x["violations"].values()) for x in ok) if ok else None,
    }


def summarize(results: list[dict], baseline: str) -> dict:
    """Per method: status counts over every planned candidate, per-song means, and a paired baseline comparison."""
    by_song: dict[str, dict[str, list[dict]]] = {}
    has_ref = {r["song"]: "reference" in r for r in results}
    for r in results:
        for n, v in r["candidates"].items():
            by_song.setdefault(r["song"], {}).setdefault(n.split("/")[0], []).append(v)
    methods = sorted({m for song in by_song.values() for m in song})
    fields = ("onset_f1", "onset_f1_ok_only", "exact_column", "violations")
    values = {song: {m: per_song_values(rows, has_ref[song]) for m, rows in ms.items()} for song, ms in by_song.items()}
    summary = {}
    for m in methods:
        rows = [x for ms in by_song.values() for x in ms.get(m, [])]
        count = Counter(x.get("status") for x in rows)
        songs = [s for s in by_song if m in by_song[s]]
        s = {"runs": len(rows), "ok": count["ok"], "failed": count["failed"], "not_run": count["not_run"],
             "completion": round(count["ok"] / len(rows), 4) if rows else None,
             "songs": len(songs),
             "songs_without_ok": sum(1 for song in songs if not any(x.get("status") == "ok" for x in by_song[song][m])),
             "skeleton_exact": sum(1 for x in rows if x.get("skeleton", {}).get("exact")),
             **{k: bootstrap_mean([values[song][m][k] for song in songs]) for k in fields}}
        if m != baseline and baseline in methods:
            matched = [song for song in songs if baseline in by_song[song]
                       and any(x.get("status") == "ok" for x in by_song[song][m])
                       and any(x.get("status") == "ok" for x in by_song[song][baseline])]
            cmp = {"songs": len(matched)}
            for k in ("onset_f1_ok_only", "exact_column", "violations"):
                pairs = [(values[song][m][k], values[song][baseline][k]) for song in matched]
                pairs = [(x, y) for x, y in pairs if x is not None and y is not None]
                cmp[k] = {"method": bootstrap_mean([x for x, _ in pairs]), "baseline": bootstrap_mean([y for _, y in pairs]),
                          "difference": bootstrap_mean([x - y for x, y in pairs])}
            s[f"vs_{baseline}"] = cmp
        summary[m] = s
    return summary


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--case", action="append", required=True, help="case JSON; repeat for several songs")
    p.add_argument("--out", required=True)
    p.add_argument("--baseline", default="v32_raw", help="method for the matched-song comparison")
    a = p.parse_args()
    results = []
    for c in a.case:
        path = Path(c)
        results.append(evaluate_case(json.loads(path.read_text(encoding="utf-8")), path.parent))
    summary = summarize(results, a.baseline)
    Path(a.out).write_text(json.dumps({"songs": results, "summary": summary}, indent=2), encoding="utf-8")
    for n, s in summary.items():
        print(f"{n:24s} runs={s['runs']} ok={s['ok']} failed={s['failed']} not_run={s['not_run']} "
              f"violations/run={s['violations'].get('mean')} onsetF1={s['onset_f1'].get('mean')} {s['onset_f1'].get('ci95')} "
              f"onsetF1(ok)={s['onset_f1_ok_only'].get('mean')} exactCol={s['exact_column'].get('mean')} "
              f"skeletonExact={s['skeleton_exact']}")


if __name__ == "__main__":
    main()
