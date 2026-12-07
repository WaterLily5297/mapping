"""Deterministic hold state, engine-level legality, window boundaries and region edits.

Standard library only (Python 3.10+). Works on exact ``Event`` lists (integer ms), never on
the quantized grid, so legality never depends on the tick resolution.

Equal-time order (same as ``experiments/v33/lib/skeleton.py`` ``Skeleton.events``): all
releases at time t are applied before any attack at t.

Engine legality policy (the repository's existing one, not a new rule):

* ``experiments/v33/lib/skeleton.py`` ``StateConfig(release_gap_ms=0)``: a head in a lane is
  illegal while ``time <= hold_end`` of the lane's active LN.
* ``src/tools/transforms.ts`` ``ColumnState(minGap=1)`` / ``fixOverlaps``: a lane is free
  from ``endTime + 1`` ms, and two objects at the same ms in one lane are a duplicate.

So a release and a re-attack in one lane at the same ms are *representable* (the codec keeps
both) but *illegal* here (``reattack_at_release``). Fast jacks, hand balance and density are
style, not legality, and are not checked.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from gridcodec import Event, canonical_events


@dataclass(frozen=True)
class Violation:
    reason: str  # invalid_lane | nonpositive_ln | duplicate_attack | reattack_at_release | overlap_hold
    event_id: int
    time: int
    lane: int
    other_id: int | None = None

    def to_json(self) -> dict:
        return {"reason": self.reason, "event": self.event_id, "time": self.time, "lane": self.lane,
                "other": self.other_id}


@dataclass
class HoldState:
    """Open holds at a boundary: lane -> (release ms, event id)."""
    held: dict[int, tuple[int, int]] = field(default_factory=dict)

    def lanes(self) -> set[int]:
        return set(self.held)


def edges(events) -> list[tuple[int, int, int, int]]:
    """(time, order, lane, event id) with order 0 = release, 1 = attack."""
    out = []
    for e in events:
        out.append((e.time, 1, e.lane, e.id))
        if e.release is not None:
            out.append((e.release, 0, e.lane, e.id))
    out.sort()
    return out


def validate(keys: int, events) -> list[Violation]:
    """Engine-level violations of a chart, in time order. Never changes the input."""
    events = list(events)
    by_id = {e.id: e for e in events}
    released: dict[tuple[int, int], int] = {}  # (lane, release ms) -> first LN id
    for e in sorted(events, key=lambda e: e.id):
        if e.release is not None:
            released.setdefault((e.lane, e.release), e.id)
    out: list[Violation] = []
    held: dict[int, tuple[int, int]] = {}  # lane -> (release, id)
    last_attack: dict[int, tuple[int, int]] = {}  # lane -> (time, id)
    for e in events:
        if not 0 <= e.lane < keys:
            out.append(Violation("invalid_lane", e.id, e.time, e.lane))
        if e.release is not None and e.release <= e.time:
            out.append(Violation("nonpositive_ln", e.id, e.time, e.lane))
    for t, order, lane, eid in edges(e for e in events if 0 <= e.lane < keys
                                     and (e.release is None or e.release > e.time)):
        e = by_id[eid]
        if order == 0:
            if held.get(lane, (None, None))[1] == eid:
                del held[lane]
            continue
        prev = last_attack.get(lane)
        if prev is not None and prev[0] == t:
            out.append(Violation("duplicate_attack", eid, t, lane, prev[1]))
        else:
            # a release at this very ms was already applied (releases first), so look it up
            h = held.get(lane)
            if h is not None and t <= h[0]:
                out.append(Violation("overlap_hold", eid, t, lane, h[1]))
            elif released.get((lane, t), eid) != eid:
                out.append(Violation("reattack_at_release", eid, t, lane, released[(lane, t)]))
        last_attack[lane] = (t, eid)
        if e.release is not None:
            h = held.get(lane)
            if h is None or e.release > h[0]:
                held[lane] = (e.release, eid)
    return out


def state_at(events, t: int) -> HoldState:
    """Holds open at the start of a window beginning at ``t``: head < t <= release.

    A release exactly at ``t`` belongs to the window (its edge is at t), so that hold is
    incoming. The previous window's outgoing state is this same function at its end.
    """
    held = {}
    for e in sorted(events, key=lambda e: (e.time, e.id)):
        if e.release is not None and e.time < t <= e.release:
            held[e.lane] = (e.release, e.id)
    return HoldState(held)


def window_events(events, t0: int, t1: int) -> tuple[HoldState, list[Event], HoldState]:
    """(incoming state, events with heads in [t0, t1), outgoing state) of a window."""
    inside = [e for e in events if t0 <= e.time < t1]
    return state_at(events, t0), inside, state_at(events, t1)


@dataclass
class EditResult:
    ok: bool
    events: tuple[Event, ...] | None
    reasons: list[dict]


def region_edit(keys: int, events, t0: int, t1: int, replacement) -> EditResult:
    """Replace the heads in ``[t0, t1)`` with ``replacement``; keep every other event exactly.

    Boundary conditions: an LN that starts before ``t0`` keeps its lane and release (it is
    outside the region, so it is copied). A replacement head outside ``[t0, t1)`` is rejected.
    The merged chart must not add a violation: anything ``validate`` reports that involves a
    replacement event rejects the edit, with reasons. Nothing is repaired or dropped.
    """
    reasons = []
    for r in replacement:
        if not t0 <= r.time < t1:
            reasons.append({"reason": "head_outside_region", "time": r.time, "lane": r.lane})
    outside = [e for e in events if not t0 <= e.time < t1]
    items = [(e.time, e.lane, e.release, e.src) for e in outside]
    new_items = [(r.time, r.lane, r.release, None) for r in replacement]
    merged = canonical_events(items + new_items)
    new_keys = {(t, lane, -1 if rel is None else rel) for t, lane, rel, _ in new_items}
    base = {(v.reason, v.time, v.lane) for v in validate(keys, canonical_events(items))}
    by_id = {e.id: e for e in merged}
    for v in validate(keys, merged):
        involved = [by_id[v.event_id]] + ([by_id[v.other_id]] if v.other_id is not None else [])
        if any((e.time, e.lane, -1 if e.release is None else e.release) in new_keys for e in involved) \
                and (v.reason, v.time, v.lane) not in base:
            reasons.append(v.to_json())
    if reasons:
        return EditResult(False, None, reasons)
    return EditResult(True, merged, [])


# --------------------------------------------------------------------------- fixed skeleton


def skeleton_key(events) -> list[tuple[int, int]]:
    """Lane-free multiset (head ms, release ms or -1): cardinality, attack times and lengths."""
    return sorted((e.time, -1 if e.release is None else e.release) for e in events)


def infeasible_onsets(keys: int, skeleton: list[tuple[int, int | None]]) -> list[dict]:
    """Onsets whose chord cannot be placed whatever the lanes: chord size > free lanes.

    Lane identity does not matter for this count under the engine policy above (a lane is
    either held through ``t`` or free), so the check is exact, not a heuristic.
    """
    out, ends = [], []  # ends: release ms of LNs placed so far
    by_time: dict[int, list[int | None]] = {}
    for t, rel in skeleton:
        by_time.setdefault(t, []).append(rel)
    for t in sorted(by_time):
        held = sum(1 for r in ends if r >= t)
        size = len(by_time[t])
        if size > keys - held:
            out.append({"time": t, "chord": size, "held": held, "free": keys - held,
                        "reason": "chord_exceeds_free_lanes"})
        ends.extend(r for r in by_time[t] if r is not None)
    return out


def check_fixed_skeleton(keys: int, skeleton, output) -> list[dict]:
    """Problems of a fixed-skeleton output: changed cardinality, times or lengths, and
    engine violations. An empty list means the output keeps the skeleton and is legal."""
    problems = []
    if skeleton_key(skeleton) != skeleton_key(output):
        problems.append({"reason": "skeleton_changed", "expected": len(skeleton), "got": len(output)})
    problems.extend(v.to_json() for v in validate(keys, output))
    return problems
