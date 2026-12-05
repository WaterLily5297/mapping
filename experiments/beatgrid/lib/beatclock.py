"""Exact beat clock for osu!mania charts: red-line segments, tick quantization, residuals.

Standard library only (Python 3.10+). All boundary and tie decisions use ``fractions.Fraction``
built from the decimal strings in the ``.osu`` file, so a red line written as
``333.333333333333`` is used exactly as written, and every tick is derived from its own
segment anchor (never by adding rounded beat lengths).

Reference relationship for every event time ``t`` (integer ms) owned by a segment::

    grid_exact(s, k) = s.anchor + k * s.beat_ms / tpb          (rational)
    canonical_ms(s, k) = floor(grid_exact(s, k) + 1/2)         (integer ms, half-up)
    t = canonical_ms(s, k) + residual                          (residual: signed int)

Ownership follows ``src/core/timing.ts`` ``redLineAt``: the segment of the *last* red line
with ``anchor <= t + 0.5`` (later file lines win among equal anchors, as in that loop), and
the first red line for times before every red line. Ownership is decided before quantizing.
The tick is the nearest one (ties half-up, the ``Math.round`` rule ``snapTime`` uses), then
constrained to the owner's active interval ``[anchor, next_anchor)``: a nearest tick at or
past the next anchor falls back to the floor tick, and a negative tick in a later segment
becomes tick 0. Both cases are counted as ``constrained``; the residual stays exact.

Inherited (green) lines and SV are not part of the clock. They stay in the source text and
are written back untouched by the codec.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from fractions import Fraction

HALF = Fraction(1, 2)
OWNERSHIP_TOLERANCE = HALF  # ms; src/core/timing.ts redLineAt uses `r.time <= time + 0.5`
MAX_ROWS = 4_000_000  # loop guard for extreme BPM; a chart needing more rows is unsupported


class TimingError(ValueError):
    """The chart's red lines cannot define a beat clock (reason in ``.reason``)."""

    def __init__(self, reason: str, detail: str):
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


def round_half_up(x: Fraction) -> int:
    return math.floor(x + HALF)


@dataclass(frozen=True)
class Segment:
    index: int  # position in the sorted red-line list
    line: int  # 0-based line number inside [TimingPoints] (provenance)
    anchor: Fraction  # ms
    beat_ms: Fraction  # ms per quarter-note beat
    meter: int  # beats per bar as written (bar features only)
    end: Fraction | None  # next segment's anchor (exclusive), None for the last one

    def to_json(self) -> list:
        return [self.line, str(self.anchor), str(self.beat_ms), self.meter]


@dataclass(frozen=True)
class GridPos:
    seg: int
    tick: int
    residual: int
    constrained: bool = False

    def to_json(self) -> list:
        return [self.seg, self.tick, self.residual]


def _section_lines(text: str, name: str) -> list[str]:
    out, inside = [], False
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("[") and s.endswith("]"):
            inside = s == f"[{name}]"
            continue
        if inside:
            out.append(raw)
    return out


def red_segments(text: str) -> tuple[list[Segment], list[dict]]:
    """Red-line segments of an ``.osu`` text and non-fatal timing notes.

    Raises ``TimingError`` when no clock can be defined: no red line, or a red line whose
    offset or beat length is not a finite number, or whose beat length is not positive.
    (``parseOsu`` keeps such lines, so ``redLineAt`` would hand them out; refusing them is
    safer than inventing a tempo.) A non-positive meter is kept and reported: it only
    affects bar features, never tick positions.
    """
    reds: list[tuple[Fraction, int, Fraction, int]] = []
    notes: list[dict] = []
    for line_no, raw in enumerate(_section_lines(text, "TimingPoints")):
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        p = line.split(",")
        if len(p) < 2:
            raise TimingError("broken_timing_line", f"line {line_no}: {line!r}")
        try:
            beat = Fraction(p[1].strip())
        except (ValueError, ZeroDivisionError) as exc:
            raise TimingError("non_numeric_beat_length", f"line {line_no}: {p[1]!r}") from exc
        uninherited = p[6].strip() == "1" if len(p) > 6 else beat > 0
        if not uninherited:
            continue
        try:
            offset = Fraction(p[0].strip())
        except (ValueError, ZeroDivisionError) as exc:
            raise TimingError("non_numeric_offset", f"line {line_no}: {p[0]!r}") from exc
        if beat <= 0:
            raise TimingError("nonpositive_beat_length", f"line {line_no}: {p[1].strip()}")
        meter = int(p[2]) if len(p) > 2 and p[2].strip().lstrip("-").isdigit() else 4
        if meter <= 0:
            notes.append({"reason": "nonpositive_meter", "line": line_no, "meter": meter})
        reds.append((offset, line_no, beat, meter))
    if not reds:
        raise TimingError("no_uninherited_timing", "no red line")
    reds.sort(key=lambda r: (r[0], r[1]))  # stable: equal anchors keep file order
    for a, b in zip(reds, reds[1:]):
        if a[0] == b[0]:
            notes.append({"reason": "duplicate_red_anchor", "line": b[1], "anchor": str(b[0])})
    segs = []
    for i, (offset, line_no, beat, meter) in enumerate(reds):
        end = reds[i + 1][0] if i + 1 < len(reds) else None
        segs.append(Segment(i, line_no, offset, beat, meter, end))
    return segs, notes


class BeatClock:
    """Quantizer for one chart and one resolution (``tpb`` ticks per quarter-note beat)."""

    def __init__(self, segments: list[Segment], tpb: int):
        if tpb < 1:
            raise ValueError("tpb must be >= 1")
        if not segments:
            raise TimingError("no_uninherited_timing", "no red line")
        self.segments = segments
        self.tpb = tpb
        self._anchors = [s.anchor for s in segments]

    # -- geometry

    def grid_exact(self, seg: int, tick: int) -> Fraction:
        s = self.segments[seg]
        return s.anchor + tick * s.beat_ms / self.tpb

    def canonical_ms(self, seg: int, tick: int) -> int:
        return round_half_up(self.grid_exact(seg, tick))

    def owner(self, t: int | Fraction) -> int:
        """Index of the segment that owns time ``t`` (see the module docstring)."""
        lim = Fraction(t) + OWNERSHIP_TOLERANCE
        # last index with anchor <= lim; anchors are sorted, so bisect by hand (Fractions)
        lo, hi = 0, len(self._anchors)
        while lo < hi:
            mid = (lo + hi) // 2
            if self._anchors[mid] <= lim:
                lo = mid + 1
            else:
                hi = mid
        return max(lo - 1, 0)

    def quantize(self, t: int) -> GridPos:
        si = self.owner(t)
        s = self.segments[si]
        x = (Fraction(t) - s.anchor) * self.tpb / s.beat_ms
        k = round_half_up(x)
        constrained = False
        if s.end is not None and self.grid_exact(si, k) >= s.end:
            k = math.floor(x)
            constrained = True
            if self.grid_exact(si, k) >= s.end:  # cannot happen for an owned t; keep the invariant loud
                raise TimingError("ownership_inconsistent", f"t={t} seg={si}")
        if si > 0 and k < 0:
            k, constrained = 0, True
        return GridPos(si, k, t - self.canonical_ms(si, k), constrained)

    def time_of(self, pos: GridPos, use_residual: bool = True) -> int:
        return self.canonical_ms(pos.seg, pos.tick) + (pos.residual if use_residual else 0)

    # -- rows

    def tick_range(self, seg: int, first_needed: int, last_needed: int) -> tuple[int, int]:
        """Inclusive tick range of a segment's rows.

        A segment starts at tick 0 (the first one may start earlier to hold lead-in events)
        and ends at its last tick strictly before the next anchor. The last segment ends at
        the latest tick an event needs. Empty ranges (equal anchors) return ``(0, -1)``.
        """
        s = self.segments[seg]
        start = min(0, first_needed) if seg == 0 else 0
        if s.end is None:
            stop = max(last_needed, start - 1)
        else:
            span = (s.end - s.anchor) * self.tpb / s.beat_ms
            stop = math.ceil(span) - 1  # largest k with grid_exact(k) < end
        if stop - start + 1 > MAX_ROWS:
            raise TimingError("row_budget_exceeded", f"segment {seg}: {stop - start + 1} rows")
        return start, stop

    def bar_position(self, pos: GridPos) -> tuple[int, int]:
        """(bar index, tick in bar) within the segment; bars restart at every red line."""
        meter = self.segments[pos.seg].meter
        per_bar = max(meter, 1) * self.tpb
        return pos.tick // per_bar, pos.tick % per_bar


class RowIndex:
    """Global row numbering for one chart: segments in order, each with its tick range."""

    def __init__(self, clock: BeatClock, needed: dict[int, tuple[int, int]]):
        self.clock = clock
        self.ranges: list[tuple[int, int]] = []
        self.offsets: list[int] = []
        total = 0
        for s in clock.segments:
            lo, hi = needed.get(s.index, (0, -1))
            start, stop = clock.tick_range(s.index, lo, hi)
            self.ranges.append((start, stop))
            self.offsets.append(total)
            total += max(0, stop - start + 1)
            if total > MAX_ROWS:
                raise TimingError("row_budget_exceeded", f"{total} rows")
        self.total = total

    def row_of(self, pos: GridPos) -> int:
        start, stop = self.ranges[pos.seg]
        if not start <= pos.tick <= stop:
            raise TimingError("tick_outside_segment_rows", f"seg {pos.seg} tick {pos.tick} not in [{start}, {stop}]")
        return self.offsets[pos.seg] + pos.tick - start

    def pos_of(self, row: int) -> tuple[int, int]:
        """(segment, tick) of a global row."""
        if not 0 <= row < self.total:
            raise IndexError(row)
        lo, hi = 0, len(self.offsets)
        while lo < hi:  # last segment whose offset <= row and that has rows
            mid = (lo + hi) // 2
            if self.offsets[mid] <= row:
                lo = mid + 1
            else:
                hi = mid
        si = lo - 1
        while self.ranges[si][1] < self.ranges[si][0]:  # skip empty segments sharing the offset
            si -= 1
        return si, self.ranges[si][0] + row - self.offsets[si]

    def row_time(self, row: int) -> Fraction:
        si, k = self.pos_of(row)
        return self.clock.grid_exact(si, k)

    def first_row_at_or_after(self, t: Fraction) -> int:
        lo, hi = 0, self.total
        while lo < hi:
            mid = (lo + hi) // 2
            if self.row_time(mid) < t:
                lo = mid + 1
            else:
                hi = mid
        return lo
