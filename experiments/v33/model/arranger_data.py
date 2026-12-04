"""Column-free note features, legality masks and windows for the arranger (no upstream imports).

Every feature is computed from the skeleton (times, types, LN ends) and the chart's
timing points. Columns enter only as (a) training targets, (b) the previous note's
column for the causal decoder (teacher forcing) and (c) the fixed columns of prefix
notes that an earlier window already placed. ``test_arranger`` checks that changing
the target columns of a skeleton leaves every other input unchanged.
"""
from __future__ import annotations

import bisect
import math
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import (ArrangementState, Skeleton, StateConfig, _sections, extract_skeleton,  # noqa: E402
                      parse_osu, snapping_of, uninherited_points)

FEATURE_DIM = 40
WINDOW_MS = 16376.0       # V32 audio window: (src_seq_len - 1) * hop / sample_rate = 2047 * 128 / 16000
PREFIX_FRACTION = 0.2     # first 20% of a window: notes already placed by the previous window
LOOKAHEAD_FRACTION = 0.2  # last 20%: notes visible as rhythm, placed by the next window
NO_COLUMN = 18


def timing(text: str) -> list[tuple[float, float, int]]:
    """(offset ms, ms per beat, meter) of uninherited timing points."""
    pts = []
    for line in _sections(text).get("TimingPoints", []):
        parts = line.split(",")
        if len(parts) < 2:
            continue
        offset, beat = float(parts[0]), float(parts[1])
        uninherited = parts[6].strip() == "1" if len(parts) > 6 else beat > 0
        if uninherited and beat > 0:
            meter = int(parts[2]) if len(parts) > 2 and parts[2].strip().isdigit() and int(parts[2]) > 0 else 4
            pts.append((offset, beat, meter))
    return sorted(pts) or [(0.0, 500.0, 4)]


def beat_position(t: float, pts) -> tuple[float, float, float]:
    """(beat phase in [0,1), measure phase in [0,1), ms per beat) at time t."""
    offset, mpb, meter = pts[0]
    for o, b, m in pts:
        if o <= t:
            offset, mpb, meter = o, b, m
    beats = (t - offset) / mpb
    return beats % 1.0, (beats / meter) % 1.0, mpb


@dataclass
class ChartNotes:
    """Per-head data for a whole chart, in skeleton order (time, then canonical chord order)."""
    keys: int
    features: list[list[float]]
    snap: list[int]
    kind: list[int]
    time: list[int]
    target: list[int] | None          # canonical human columns; None for inference
    legal: list[list[int]] | None     # legal columns given the human's earlier columns (training)
    skeleton: Skeleton


def chart_notes(text: str, with_targets: bool = True, state_config: StateConfig | None = None) -> ChartNotes:
    chart = parse_osu(text)
    sk, assignment = extract_skeleton(chart)
    pts = timing(text)
    red = uninherited_points(text)
    notes = sk.notes
    times = [n.time for n in notes]
    chord_times = sorted(set(times))
    by_time: dict[int, list[int]] = {}
    for n in notes:
        by_time.setdefault(n.time, []).append(n.id)
    holds = [(n.time, n.end) for n in notes if n.end is not None]
    feats, snaps, kinds = [], [], []
    k = sk.keys
    for n in notes:
        t = n.time
        ci = bisect.bisect_left(chord_times, t)
        dt_prev = t - chord_times[ci - 1] if ci > 0 else 4000
        dt_next = chord_times[ci + 1] - t if ci + 1 < len(chord_times) else 4000
        bphase, mphase, mpb = beat_position(t, pts)
        chord = by_time[t]
        idx = chord.index(n.id)
        active = sum(1 for s, e in holds if s < t <= e)
        ending = sum(1 for s, e in holds if t < e <= t + 200)
        lo, hi = bisect.bisect_left(times, t - 1000), bisect.bisect_right(times, t + 1000)
        lo2, hi2 = bisect.bisect_left(times, t - 250), bisect.bisect_right(times, t + 250)
        dur = (n.end - t) if n.end is not None else 0
        f = []
        for kk in (1, 2, 4):
            f += [math.sin(2 * math.pi * kk * bphase), math.cos(2 * math.pi * kk * bphase)]
        for kk in (1, 2):
            f += [math.sin(2 * math.pi * kk * mphase), math.cos(2 * math.pi * kk * mphase)]
        f += [math.log1p(dt_prev) / 8, math.log1p(dt_next) / 8, min(dt_prev / mpb, 8) / 4, min(dt_next / mpb, 8) / 4]
        f += [math.log1p(dur) / 8, min(dur / mpb, 32) / 8]
        f += [len(chord) / k, idx / k, len(chord) / 10, idx / 10]
        f += [active / k, active / 10, ending / k]
        f += [(hi - lo) / 20, (hi2 - lo2) / 8, 60000 / mpb / 300]
        f += [k / 18, 1 / k, mpb / 1000]
        feats.append(f)  # window-relative features (8 time + 2 position + pad) are added per window
        snaps.append(snapping_of(t, red))
        kinds.append(1 if n.end is not None else 0)
    target = legal = None
    if with_targets:
        state = ArrangementState(sk, state_config or StateConfig())
        target, legal = [], []
        for ev in sk.events():
            if ev.kind == "head":
                legal.append(state.legal_head_columns(ev.note_id))
                target.append(assignment[ev.note_id])
                state.apply(ev, assignment[ev.note_id])
            else:
                state.apply(ev)
        # events() is in skeleton order for heads, so the lists line up with ``notes``
    return ChartNotes(k, feats, snaps, kinds, times, target, legal, sk)


def window_features(base: list[float], t: int, start: float, i_in_window: int, n_in_window: int) -> list[float]:
    rel = (t - start) / WINDOW_MS
    f = list(base)
    for kk in (1, 2, 4, 8):
        f += [math.sin(2 * math.pi * kk * rel / 2), math.cos(2 * math.pi * kk * rel / 2)]
    f += [rel, i_in_window / max(1, n_in_window)]
    f += [0.0] * (FEATURE_DIM - len(f))
    return f[:FEATURE_DIM]


def windows(cn: ChartNotes, prefix_fraction: float = PREFIX_FRACTION,
            lookahead_fraction: float = 0.2) -> list[dict]:
    """Slice a chart into audio windows of WINDOW_MS.

    Window k predicts the notes in [k*S, (k+1)*S) with S = (1 - prefix - lookahead) * WINDOW_MS.
    It starts P = prefix * WINDOW_MS earlier, so the previous window's last notes are its
    prefix (columns fixed), and it ends with a lookahead span whose notes are visible to
    the note encoder (rhythm only) but not yet placed. Every note is predicted exactly once.
    Roles: 0 prefix, 1 predict, 2 lookahead.
    """
    P = WINDOW_MS * prefix_fraction
    S = WINDOW_MS * (1 - prefix_fraction - lookahead_fraction)
    last = max(cn.time) if cn.time else 0
    out, k = [], 0
    while True:
        lo, hi = k * S, (k + 1) * S
        start = lo - P
        final = hi > last
        rows = []
        for i, t in enumerate(cn.time):
            if start <= t < lo:
                rows.append((i, 0))
            elif lo <= t < hi or (final and t >= hi):
                rows.append((i, 1))
            elif hi <= t < start + WINDOW_MS:
                rows.append((i, 2))
        out.append({"start_ms": start, "notes": rows})
        if final:
            return out
        k += 1


def build_window(cn: ChartNotes, w: dict, columns: dict[int, int] | None = None) -> dict:
    """Python lists for one window. ``columns`` holds already-placed columns (inference);
    in training the human columns serve as prefix columns and targets."""
    rows = w["notes"]
    n = len(rows)
    out = {"features": [], "snap": [], "kind": [], "prefix": [], "context": [], "fixed_col": [], "prev_col": [],
           "target": [], "legal": [], "note_index": []}
    prev = NO_COLUMN
    for j, (i, role) in enumerate(rows):
        col = cn.target[i] if cn.target is not None else None
        if role == 0 and columns is not None:
            col = columns[i]
        if role == 2 and columns is not None:
            col = None
        out["features"].append(window_features(cn.features[i], cn.time[i], w["start_ms"], j, n))
        out["snap"].append(cn.snap[i])
        out["kind"].append(cn.kind[i])
        out["prefix"].append(role == 0)
        out["context"].append(role == 2)
        out["fixed_col"].append(col if role == 0 and col is not None else NO_COLUMN)
        out["prev_col"].append(prev)
        out["target"].append(col if col is not None else 0)
        legal = cn.legal[i] if (cn.legal is not None and role == 1) else list(range(cn.keys))
        out["legal"].append([c in legal for c in range(18)])
        out["note_index"].append(i)
        prev = col if col is not None else NO_COLUMN
    out["keys"] = cn.keys
    out["start_ms"] = w["start_ms"]
    return out


def collate(items: list[dict]):
    import torch
    n = max(1, max(len(x["snap"]) for x in items))
    b = len(items)
    t = {
        "features": torch.zeros(b, n, FEATURE_DIM),
        "snap": torch.zeros(b, n, dtype=torch.long),
        "kind": torch.zeros(b, n, dtype=torch.long),
        "prefix": torch.zeros(b, n, dtype=torch.bool),
        "context": torch.zeros(b, n, dtype=torch.bool),
        "fixed_col": torch.full((b, n), NO_COLUMN, dtype=torch.long),
        "prev_col": torch.full((b, n), NO_COLUMN, dtype=torch.long),
        "target": torch.zeros(b, n, dtype=torch.long),
        "legal": torch.zeros(b, n, 18, dtype=torch.bool),
        "pad": torch.ones(b, n, dtype=torch.bool),
        "keys": torch.tensor([x["keys"] for x in items], dtype=torch.long),
    }
    for r, x in enumerate(items):
        m = len(x["snap"])
        if not m:
            continue
        t["features"][r, :m] = torch.tensor(x["features"])
        for k in ("snap", "kind", "fixed_col", "prev_col", "target"):
            t[k][r, :m] = torch.tensor(x[k])
        t["prefix"][r, :m] = torch.tensor(x["prefix"])
        t["context"][r, :m] = torch.tensor(x["context"])
        t["legal"][r, :m] = torch.tensor(x["legal"])
        t["pad"][r, :m] = False
    t["legal"] = t["legal"] | t["pad"][..., None]  # padding rows: any column (masked out of the loss anyway)
    return t
