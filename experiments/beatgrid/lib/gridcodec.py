"""Exact chart representation, beat-grid interchange format and dense model view.

Standard library only (Python 3.10+). Three layers, each lossless with respect to the one
before it for supported input:

1. ``ExactChart``: key count, the source text (so every field we do not model is written
   back byte for byte), the red-line segments, and one ``Event`` per hit object with its
   integer head time, lane, type (tap or LN head) and exact LN release.
2. ``GridChart`` (interchange): every event as (segment, tick, residual) for its head and
   for its release. Decoding with residuals reproduces the exact times for every event.
   Events the dense view cannot hold are listed in ``sidecar`` with a reason, not dropped.
3. ``DenseChart`` (model view): beat-indexed rows x lanes with a per-lane attack type
   (NONE/TAP/LN_HEAD), a release channel, a sustain mask derived from the ordered edges,
   and int16 residual channels. ``decode_dense`` plus the sidecar reproduces the chart.

Within one row and lane the edge order is release first, then attack: the order
``experiments/v33/lib/skeleton.py`` ``Skeleton.events`` and upstream's parser use at equal
times. So a release and a re-attack in the same lane at the same ms are both preserved.
Whether that re-attack is *legal* is a separate question answered by ``holds.validate``.
"""
from __future__ import annotations

import json
import sys
from array import array
from collections import defaultdict
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "v33" / "lib"))

from skeleton import column_of, x_of  # noqa: E402  (same lane mapping as the game and V33)

from beatclock import BeatClock, GridPos, RowIndex, Segment, TimingError, red_segments  # noqa: E402

NONE, TAP, LN_HEAD = 0, 1, 2
KIND_NAME = {TAP: "tap", LN_HEAD: "ln_head"}
K_MAX = 10  # lane width of the model tensor (scope 4K-10K)
INT16 = 32767
FORMAT = "maniamap-beatgrid-1"


class ChartError(ValueError):
    """The input cannot be represented exactly (reason in ``.reason``)."""

    def __init__(self, reason: str, detail: str):
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


# --------------------------------------------------------------------------- exact layer


@dataclass(frozen=True)
class Event:
    id: int  # canonical order: (time, lane, kind, release, src)
    time: int
    lane: int
    release: int | None  # LN release in ms; None for a tap
    src: int | None = None  # index among the source's hit-object lines; None for new events

    @property
    def kind(self) -> int:
        return TAP if self.release is None else LN_HEAD

    def key(self) -> tuple:
        """Identity for multiset comparison: timing, kind, lane and release."""
        return (self.time, self.lane, self.kind, -1 if self.release is None else self.release)


@dataclass
class ExactChart:
    keys: int
    text: str
    segments: list[Segment] | None  # None when the timing cannot define a clock
    timing_error: dict | None
    timing_notes: list[dict]
    events: tuple[Event, ...]
    lines: list[str] = field(repr=False)  # raw hit-object lines by src index
    problems: list[dict] = field(default_factory=list)  # unsupported objects, with provenance


def general_value(text: str, section: str, key: str) -> str | None:
    inside = False
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("[") and s.endswith("]"):
            inside = s == f"[{section}]"
            continue
        if inside and ":" in s and not s.startswith("//"):
            k, v = s.split(":", 1)
            if k.strip() == key:
                return v.strip()
    return None


def _int_ms(raw: str, what: str, index: int) -> int:
    try:
        value = Fraction(raw.strip())
    except (ValueError, ZeroDivisionError) as exc:
        raise ChartError("non_numeric_time", f"hit object {index}: {what} {raw!r}") from exc
    if value.denominator != 1:
        raise ChartError("non_integer_time", f"hit object {index}: {what} {raw!r}")
    return int(value)


def canonical_events(items: list[tuple[int, int, int | None, int | None]]) -> tuple[Event, ...]:
    """Events from (time, lane, release, src), ids in canonical order (chords by exact onset)."""
    order = sorted(items, key=lambda e: (e[0], e[1], 0 if e[2] is None else 1, -1 if e[2] is None else e[2],
                                         -1 if e[3] is None else e[3]))
    return tuple(Event(i, t, lane, rel, src) for i, (t, lane, rel, src) in enumerate(order))


def parse_exact(text: str) -> ExactChart:
    """Parse a mania ``.osu`` text into the exact chart representation.

    Raises ``ChartError`` for input the exact layer cannot carry (not mania, bad key count,
    unknown object types, non-integer times). Non-positive LN lengths are kept out of the
    events and listed in ``problems`` so an audit can count them with provenance. Timing
    that cannot define a beat clock leaves ``segments`` as None (exact-only fallback).
    """
    if text.startswith("﻿"):
        text = text[1:]
    if (general_value(text, "General", "Mode") or "0") != "3":
        raise ChartError("not_mania", "Mode != 3")
    cs = general_value(text, "Difficulty", "CircleSize")
    try:
        keys_f = float(cs) if cs is not None else float("nan")
    except ValueError as exc:
        raise ChartError("bad_key_count", repr(cs)) from exc
    if not keys_f == keys_f or keys_f != round(keys_f) or not 1 <= keys_f <= 18:
        raise ChartError("bad_key_count", repr(cs))
    keys = int(keys_f)
    lines, items, problems = [], [], []
    inside = False
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("[") and s.endswith("]"):
            inside = s == "[HitObjects]"
            continue
        if not inside or not s or s.startswith("//"):
            continue
        index = len(lines)
        lines.append(raw)
        p = s.split(",")
        if len(p) < 5:
            raise ChartError("broken_hit_object", f"hit object {index}: {s!r}")
        try:
            x = int(Fraction(p[0].strip()))
            type_bits = int(p[3])
        except (ValueError, ZeroDivisionError) as exc:
            raise ChartError("broken_hit_object", f"hit object {index}: {s!r}") from exc
        time = _int_ms(p[2], "time", index)
        lane = column_of(x, keys)
        if type_bits & 128:
            end = _int_ms((p[5] if len(p) > 5 else "").split(":", 1)[0], "end", index)
            if end <= time:
                problems.append({"reason": "nonpositive_ln", "src": index, "time": time, "lane": lane, "end": end})
                continue
            items.append((time, lane, end, index))
        elif type_bits & 1:
            items.append((time, lane, None, index))
        else:
            raise ChartError("not_a_mania_object", f"hit object {index}: type {type_bits}")
    try:
        segments, notes = red_segments(text)
        timing_error = None
    except TimingError as exc:
        segments, notes, timing_error = None, [], {"reason": exc.reason, "detail": exc.detail}
    return ExactChart(keys, text, segments, timing_error, notes, canonical_events(items), lines, problems)


def object_line(ev: Event, keys: int, template: str | None) -> str:
    """A hit-object line for ``ev``. Unchanged events keep their source line verbatim;
    changed ones keep the template's hitsound and sample fields."""
    if template is not None:
        p = template.strip().split(",")
        x, time, type_bits = int(Fraction(p[0])), int(Fraction(p[2])), int(p[3])
        was_ln = bool(type_bits & 128)
        end = int(Fraction(p[5].split(":", 1)[0])) if was_ln else None
        if column_of(x, keys) == ev.lane and time == ev.time and end == ev.release:
            return template
        sound = p[4]
        sample = (p[5].split(":", 1)[1] if ":" in p[5] else "0:0:0:0:") if was_ln else (",".join(p[5:]) or "0:0:0:0:")
        extra = type_bits & (4 | 112)
    else:
        sound, sample, extra = "0", "0:0:0:0:", 0
    x = x_of(ev.lane, keys)
    if ev.release is None:
        return f"{x},192,{ev.time},{1 | extra},{sound},{sample}"
    return f"{x},192,{ev.time},{128 | extra},{sound},{ev.release}:{sample}"


def write_osu(chart: ExactChart, events: tuple[Event, ...] | list[Event]) -> str:
    """``chart.text`` with only its hit objects replaced by ``events``.

    Source objects stay in their file position (by ``src``); removed ones are dropped and new
    ones (``src`` None) are appended in canonical order. Every other byte, including timing
    points, SV, hitsounds of unchanged objects and line endings, is copied from the source.
    """
    by_src = {e.src: e for e in events if e.src is not None}
    new = sorted((e for e in events if e.src is None), key=lambda e: e.key())
    keep_newline = "\r\n" if "\r\n" in chart.text else "\n"
    out, inside, index = [], False, 0
    for raw in chart.text.splitlines(keepends=True):
        s = raw.strip()
        if s.startswith("[") and s.endswith("]"):
            if inside:
                out.extend(object_line(e, chart.keys, None) + keep_newline for e in new)
                new = []
            inside = s == "[HitObjects]"
            out.append(raw)
            continue
        if inside and s and not s.startswith("//"):
            ev = by_src.get(index)
            if ev is not None:
                body = raw.rstrip("\r\n")
                ending = raw[len(body):]
                out.append(object_line(ev, chart.keys, chart.lines[index]) + ending)
            index += 1
            continue
        out.append(raw)
    if new:
        if out and not out[-1].endswith(("\n", "\r")):
            out[-1] += keep_newline
        out.extend(object_line(e, chart.keys, None) + keep_newline for e in new)
    return "".join(out)


# --------------------------------------------------------------------------- interchange layer


@dataclass(frozen=True)
class GridEvent:
    id: int
    lane: int
    head: GridPos
    release: GridPos | None
    src: int | None

    @property
    def kind(self) -> int:
        return TAP if self.release is None else LN_HEAD


@dataclass
class GridChart:
    keys: int
    tpb: int
    clock: BeatClock
    rows: RowIndex
    events: tuple[GridEvent, ...]
    head_row: dict[int, int]
    release_row: dict[int, int]
    sidecar: dict[int, str] = field(default_factory=dict)  # event id -> reason it is not in the dense view

    def to_json(self) -> dict:
        return {
            "format": FORMAT, "keys": self.keys, "tpb": self.tpb,
            "clock": {"segments": [s.to_json() for s in self.clock.segments],
                      "ownership": "last red line with anchor <= t + 0.5 ms (src/core/timing.ts redLineAt)",
                      "tick": "nearest, ties half-up, constrained to [anchor, next anchor)",
                      "canonical_ms": "floor(anchor + tick * beat_ms / tpb + 1/2)"},
            "events": [[e.id, e.lane, e.kind, e.head.to_json(), None if e.release is None else e.release.to_json(), e.src]
                       for e in self.events],
            "sidecar": {str(k): v for k, v in sorted(self.sidecar.items())},
        }


def encode(chart: ExactChart, tpb: int) -> GridChart:
    """Quantize every event onto a ``tpb`` grid with exact residuals and build the row index."""
    if chart.segments is None:
        raise TimingError(chart.timing_error["reason"], chart.timing_error["detail"])
    clock = BeatClock(chart.segments, tpb)
    gevents, needed = [], {}

    def need(p: GridPos) -> None:
        lo, hi = needed.get(p.seg, (p.tick, p.tick))
        needed[p.seg] = (min(lo, p.tick), max(hi, p.tick))

    for e in chart.events:
        h = clock.quantize(e.time)
        need(h)
        r = None
        if e.release is not None:
            r = clock.quantize(e.release)
            need(r)
        gevents.append(GridEvent(e.id, e.lane, h, r, e.src))
    rows = RowIndex(clock, needed)
    head_row = {g.id: rows.row_of(g.head) for g in gevents}
    release_row = {g.id: rows.row_of(g.release) for g in gevents if g.release is not None}
    return GridChart(chart.keys, tpb, clock, rows, tuple(gevents), head_row, release_row)


def decode(grid: GridChart, use_residual: bool = True, ids: set[int] | None = None) -> tuple[Event, ...]:
    """Events from the interchange form; ``use_residual=False`` gives canonical grid times."""
    out = []
    for g in grid.events:
        if ids is not None and g.id not in ids:
            continue
        t = grid.clock.time_of(g.head, use_residual)
        rel = None if g.release is None else grid.clock.time_of(g.release, use_residual)
        out.append(Event(g.id, t, g.lane, rel, g.src))
    return tuple(out)


# --------------------------------------------------------------------------- dense layer


@dataclass
class DenseChart:
    rows: int
    keys: int
    attack: bytearray  # rows * keys, NONE/TAP/LN_HEAD
    release: bytearray  # rows * keys, 0/1
    sustain: bytearray  # rows * keys, 1 while a lane is held after the row's edges
    head_res: array  # int16 residual of the attack in this cell
    rel_res: array  # int16 residual of the release in this cell
    cell_event: dict[tuple[int, int, str], int]  # (row, lane, "a"|"r") -> event id (provenance)


def build_dense(grid: GridChart) -> DenseChart:
    """Place events into the dense view; record every event it cannot hold in ``grid.sidecar``.

    Per lane, events are taken in (head time, id) order. An event goes to the sidecar when
    its attack cell is taken (``lane_row_collision``), when it starts while an earlier LN in
    the lane is still held (``overlap``: release later than this head), when its LN head and
    release share a row (``short_ln_collapse``), when its release cell is taken
    (``release_collision``), or when a residual does not fit int16 (``residual_overflow``).
    Rejection is atomic: an LN is placed with both edges or not at all.
    """
    R, K = grid.rows.total, grid.keys
    attack, release, sustain = bytearray(R * K), bytearray(R * K), bytearray(R * K)
    head_res, rel_res = array("h", bytes(2 * R * K)), array("h", bytes(2 * R * K))
    cell_event: dict[tuple[int, int, str], int] = {}
    by_lane: dict[int, list[GridEvent]] = defaultdict(list)
    times = {}
    for g in grid.events:
        by_lane[g.lane].append(g)
        times[g.id] = grid.clock.time_of(g.head)
    sidecar = grid.sidecar
    sidecar.clear()
    for lane in sorted(by_lane):
        open_release: int | None = None  # exact release ms of the last placed LN in this lane
        for g in sorted(by_lane[lane], key=lambda g: (times[g.id], g.id)):
            rh = grid.head_row[g.id]
            t = times[g.id]
            if (rh, lane, "a") in cell_event:
                sidecar[g.id] = "lane_row_collision"
                continue
            if open_release is not None and open_release > t:
                sidecar[g.id] = "overlap"
                continue
            if abs(g.head.residual) > INT16:
                sidecar[g.id] = "residual_overflow"
                continue
            if g.release is not None:
                rr = grid.release_row[g.id]
                if rr == rh:
                    sidecar[g.id] = "short_ln_collapse"
                    continue
                if (rr, lane, "r") in cell_event:
                    sidecar[g.id] = "release_collision"
                    continue
                if abs(g.release.residual) > INT16:
                    sidecar[g.id] = "residual_overflow"
                    continue
                release[rr * K + lane] = 1
                rel_res[rr * K + lane] = g.release.residual
                cell_event[(rr, lane, "r")] = g.id
                for r in range(rh, rr):
                    sustain[r * K + lane] = 1
                open_release = grid.clock.time_of(g.release)
            attack[rh * K + lane] = g.kind
            head_res[rh * K + lane] = g.head.residual
            cell_event[(rh, lane, "a")] = g.id
    return DenseChart(R, K, attack, release, sustain, head_res, rel_res, cell_event)


class DenseDecodeError(ValueError):
    pass


def decode_dense(dense: DenseChart, grid: GridChart, use_residual: bool = True,
                 row_range: tuple[int, int] | None = None,
                 incoming: dict[int, tuple[int, int]] | None = None) -> tuple[list[tuple], dict[int, tuple[int, int]]]:
    """Read events back from the dense view, row by row, release before attack.

    Returns ``(events, outgoing)``: events as (head_ms, lane, release_ms | None) and the open
    holds at the end of the range as {lane: (head_ms, head_row)}. ``incoming`` gives the
    holds open at the start of the range (from the previous window's ``outgoing``). Pure
    function of the arrays: it never looks at ``grid.events``, only at the row clock.
    """
    lo, hi = row_range or (0, dense.rows)
    K = dense.keys
    open_ln: dict[int, tuple[int, int]] = dict(incoming or {})
    out = []
    for r in range(lo, hi):
        seg, tick = grid.rows.pos_of(r)
        base = grid.clock.canonical_ms(seg, tick)
        for lane in range(K):
            i = r * K + lane
            if dense.release[i]:
                if lane not in open_ln:
                    raise DenseDecodeError(f"unmatched release at row {r} lane {lane}")
                head_ms, _ = open_ln.pop(lane)
                out.append((head_ms, lane, base + (dense.rel_res[i] if use_residual else 0)))
            a = dense.attack[i]
            if a == NONE:
                continue
            t = base + (dense.head_res[i] if use_residual else 0)
            if lane in open_ln:
                raise DenseDecodeError(f"attack while held at row {r} lane {lane}")
            if a == TAP:
                out.append((t, lane, None))
            elif a == LN_HEAD:
                open_ln[lane] = (t, r)
            else:
                raise DenseDecodeError(f"unknown attack type {a} at row {r} lane {lane}")
    return out, open_ln


def sustain_from_edges(dense: DenseChart, row_range: tuple[int, int],
                       incoming_lanes: set[int]) -> bytearray:
    """Recompute the sustain mask of a row range from its edges and the incoming holds."""
    lo, hi = row_range
    K = dense.keys
    held = set(incoming_lanes)
    out = bytearray((hi - lo) * K)
    for r in range(lo, hi):
        for lane in range(K):
            i = r * K + lane
            if dense.release[i]:
                held.discard(lane)
            if dense.attack[i] == LN_HEAD:
                held.add(lane)
            if lane in held:
                out[(r - lo) * K + lane] = 1
    return out


def roundtrip_dense(chart: ExactChart, grid: GridChart, dense: DenseChart) -> tuple[Event, ...]:
    """Events from dense view + sidecar (exact residuals). Must equal ``chart.events`` by key."""
    triples, open_ln = decode_dense(dense, grid)
    if open_ln:
        raise DenseDecodeError(f"{len(open_ln)} LN heads without a release")
    side = decode(grid, True, set(grid.sidecar))
    items = [(t, lane, rel, None) for t, lane, rel in triples] + [(e.time, e.lane, e.release, None) for e in side]
    return canonical_events(items)


def multiset(events) -> list[tuple]:
    return sorted(e.key() for e in events)


def first_divergence(a, b) -> tuple | None:
    """First differing key between two sorted event-key lists (None when equal)."""
    for x, y in zip(a, b):
        if x != y:
            return (x, y)
    if len(a) != len(b):
        return (a[len(b)] if len(a) > len(b) else None, b[len(a)] if len(b) > len(a) else None)
    return None


def dumps(grid: GridChart) -> str:
    return json.dumps(grid.to_json(), separators=(",", ":"), sort_keys=True)


# --------------------------------------------------------------------------- lane-free inputs


def skeleton_rows(grid: GridChart) -> list[tuple[int, int, int, int]]:
    """Lane-free fixed-skeleton input per row: (heads, LN heads, releases, held lanes after row).

    Built from times, kinds and releases only, so changing any lane assignment, including
    future target lanes, leaves it unchanged. This is the skeleton a lane-placement model may
    read for the whole window; lanes are only available as already-committed context.
    """
    counts = [[0, 0, 0, 0] for _ in range(grid.rows.total)]
    for g in grid.events:
        rh = grid.head_row[g.id]
        counts[rh][0] += 1
        if g.release is not None:
            rr = grid.release_row[g.id]
            counts[rh][1] += 1
            counts[rr][2] += 1
            for r in range(rh, rr):
                counts[r][3] += 1
    return [tuple(c) for c in counts]


def mirror(events, keys: int) -> tuple[Event, ...]:
    """Lane mirror ``lane -> keys - 1 - lane`` (the centre lane of odd key counts stays)."""
    return tuple(Event(e.id, e.time, keys - 1 - e.lane, e.release, e.src) for e in events)
