"""Column-free rhythmic skeletons and an active-hold state machine for osu!mania.

Standard library only. This module is the deterministic part of the fixed-skeleton
arrangement task (candidate B in the V33 research plan):

* ``parse_osu`` reads a mania ``.osu`` file without guessing its layout.
* ``extract_skeleton`` separates a chart into a column-free ``Skeleton`` and a
  column ``assignment`` (skeleton note id -> column).
* ``reconstruct`` rebuilds hit objects from a skeleton and an assignment with the
  original millisecond times and hold ends (no quantization).
* ``ArrangementState`` tracks occupied columns, active holds and the current chord
  and yields the *legal* columns for the next head. It does not encode preferences:
  fast jacks, one-hand load, repetition and dense holds are all legal.
* ``replay`` runs an existing chart through the state machine and reports every
  rejected placement, so legitimate human charts can be checked before the state
  machine is used to constrain a decoder.

Label-leakage contract: skeleton note ids and their order are derived from time,
kind and hold end only. Columns, x coordinates and file order never influence the
skeleton. Notes that share a time, kind and end are interchangeable; their target
columns are canonicalised to ascend with id so that equivalent permutations of a
chord produce the same training target instead of a spurious penalty.
"""
from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, field
from typing import Iterable, Literal

Kind = Literal["note", "hold"]
KIND_RANK = {"note": 0, "hold": 1}


class ChartFormatError(ValueError):
    """The file is not an osu!mania chart this module can represent."""


class IllegalPlacement(ValueError):
    """A placement violates the deterministic validity rules."""


@dataclass(frozen=True)
class HitObject:
    time: int
    column: int
    end: int | None = None  # hold release time in ms; None for a plain note
    index: int = 0  # position in the source file; provenance only, never used for ordering

    @property
    def kind(self) -> Kind:
        return "hold" if self.end is not None else "note"


@dataclass(frozen=True)
class Chart:
    keys: int
    objects: tuple[HitObject, ...]
    special_style: bool = False
    metadata: dict = field(default_factory=dict, compare=False)


def column_of(x: int, keys: int) -> int:
    """osu!mania column for an x coordinate (same rule as the game and the upstream parser)."""
    return min(max(int(math.floor(x * keys / 512)), 0), keys - 1)


def x_of(column: int, keys: int) -> int:
    """A canonical x coordinate that maps back to ``column``."""
    return int((column * 512 + 256) // keys)


def _sections(text: str) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    current = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        if line.startswith("[") and line.endswith("]"):
            current = line[1:-1]
            out.setdefault(current, [])
        elif current is not None:
            out[current].append(line)
    return out


def _kv(lines: list[str]) -> dict[str, str]:
    result = {}
    for line in lines:
        if ":" in line:
            k, v = line.split(":", 1)
            result[k.strip()] = v.strip()
    return result


def parse_osu(text: str, invalid: str = "raise") -> Chart:
    """Parse a mania ``.osu``. Raises ``ChartFormatError`` for other modes or broken objects.

    With ``invalid="report"``, objects that cannot be represented (for example a hold that
    ends at or before its head) are left out of ``objects`` and listed in
    ``metadata["invalid_objects"]`` so an evaluation can count them instead of failing.
    """
    if invalid not in ("raise", "report"):
        raise ValueError("invalid must be 'raise' or 'report'")
    rejected = []
    if text.startswith("﻿"):
        text = text[1:]
    sections = _sections(text)
    general = _kv(sections.get("General", []))
    difficulty = _kv(sections.get("Difficulty", []))
    metadata = _kv(sections.get("Metadata", []))
    if general.get("Mode", "0").strip() != "3":
        raise ChartFormatError("not an osu!mania chart (Mode != 3)")
    try:
        cs = float(difficulty["CircleSize"])
    except (KeyError, ValueError) as exc:
        raise ChartFormatError("missing CircleSize") from exc
    keys = int(round(cs))
    if not (1 <= keys <= 18) or abs(cs - keys) > 1e-6:
        raise ChartFormatError(f"unsupported key count {cs}")
    objects = []
    for index, line in enumerate(sections.get("HitObjects", [])):
        parts = line.split(",")
        if len(parts) < 5:
            raise ChartFormatError(f"hit object {index}: too few fields")
        x, time, type_bits = int(float(parts[0])), int(float(parts[2])), int(parts[3])
        column = column_of(x, keys)
        if type_bits & 128:
            extra = parts[5] if len(parts) > 5 else ""
            end = int(float(extra.split(":", 1)[0]))
            if end <= time:
                if invalid == "raise":
                    raise ChartFormatError(f"hit object {index}: hold ends at or before its head")
                rejected.append({"index": index, "time": time, "column": column, "reason": "nonpositive_hold"})
                continue
            objects.append(HitObject(time, column, end, index))
        elif type_bits & 1:
            objects.append(HitObject(time, column, None, index))
        else:
            raise ChartFormatError(f"hit object {index}: type {type_bits} is not a mania note or hold")
    meta = {k: metadata.get(k) for k in ("Title", "Artist", "Creator", "Version", "BeatmapID", "BeatmapSetID")}
    meta["AudioFilename"] = general.get("AudioFilename")
    meta["invalid_objects"] = rejected
    return Chart(keys, tuple(objects), general.get("SpecialStyle", "0").strip() == "1", meta)


def uninherited_points(text: str) -> list[tuple[float, float]]:
    """(offset ms, ms per beat) of red timing points, sorted by offset."""
    points = []
    for line in _sections(text).get("TimingPoints", []):
        parts = line.split(",")
        if len(parts) < 2:
            continue
        offset, beat = float(parts[0]), float(parts[1])
        uninherited = parts[6].strip() == "1" if len(parts) > 6 else beat > 0
        if uninherited and beat > 0:
            points.append((offset, beat))
    return sorted(points)


def snapping_of(time_ms: int, points: list[tuple[float, float]]) -> int:
    """Upstream's SNAPPING value: smallest divisor 1..16 within 2 ms of a snapped time, else 0."""
    if not points:
        return 0
    offset, mpb = points[0]
    for o, b in points:
        if o <= time_ms:
            offset, mpb = o, b
        else:
            break
    beats = (time_ms - offset) / mpb
    for i in range(1, 17):
        if abs(beats - round(beats * i) / i) * mpb < 2:
            return i
    return 0


# --------------------------------------------------------------------------- skeleton


@dataclass(frozen=True)
class SkeletonNote:
    id: int
    time: int
    kind: Kind
    end: int | None = None

    def signature(self) -> tuple:
        return (self.time, KIND_RANK[self.kind], -1 if self.end is None else self.end)


@dataclass(frozen=True)
class SkeletonEvent:
    """One decoder-visible event of a skeleton. ``kind`` is head, sustain or release."""
    time: int
    kind: Literal["head", "sustain", "release"]
    note_id: int


@dataclass(frozen=True)
class Skeleton:
    keys: int
    notes: tuple[SkeletonNote, ...]
    layout: str = "unknown"

    def to_json(self) -> dict:
        return {
            "keys": self.keys,
            "layout": self.layout,
            "notes": [[n.id, n.time, n.kind, n.end] for n in self.notes],
        }

    @classmethod
    def from_json(cls, data: dict) -> "Skeleton":
        notes = tuple(SkeletonNote(int(i), int(t), k, None if e is None else int(e)) for i, t, k, e in data["notes"])
        return cls(int(data["keys"]), notes, data.get("layout", "unknown"))

    def fingerprint(self) -> str:
        blob = json.dumps(self.to_json(), sort_keys=True, separators=(",", ":")).encode()
        return hashlib.sha256(blob).hexdigest()

    def interchangeable_groups(self) -> list[tuple[int, ...]]:
        """Groups (size >= 2) of notes with identical time, kind and end."""
        groups: dict[tuple, list[int]] = {}
        for n in self.notes:
            groups.setdefault(n.signature(), []).append(n.id)
        return [tuple(ids) for ids in groups.values() if len(ids) > 1]

    def events(self, sustain_interval: int | None = None, sustain_guard: int = 10) -> list[SkeletonEvent]:
        """Decoder event order: by time; at equal time releases, then sustains, then heads.

        A release at time t frees its column before heads at t are placed (the same order
        upstream produces, because a hold that ends at t was parsed before notes starting
        at t). ``sustain_interval`` mirrors upstream ``data.sustain_interval``: a sustain
        event every interval after the head while ``time < end - sustain_guard``.
        """
        rank = {"release": 0, "sustain": 1, "head": 2}
        out = []
        for n in self.notes:
            out.append(SkeletonEvent(n.time, "head", n.id))
            if n.end is not None:
                if sustain_interval:
                    t = n.time + sustain_interval
                    while t < n.end - sustain_guard:
                        out.append(SkeletonEvent(t, "sustain", n.id))
                        t += sustain_interval
                out.append(SkeletonEvent(n.end, "release", n.id))
        out.sort(key=lambda e: (e.time, rank[e.kind], e.note_id))
        return out


def extract_skeleton(chart: Chart, layout: str = "unknown") -> tuple[Skeleton, dict[int, int]]:
    """Split a chart into a column-free skeleton and a canonical column assignment.

    Note ids follow (time, kind, end). Columns are used only to order notes that are
    interchangeable in the skeleton, which makes their assigned columns ascend with id.
    The returned skeleton is identical for any chart with the same multiset of
    (time, kind, end), whatever its columns or file order.
    """
    ordered = sorted(chart.objects, key=lambda o: (o.time, KIND_RANK[o.kind], -1 if o.end is None else o.end, o.column))
    notes, assignment = [], {}
    for i, o in enumerate(ordered):
        notes.append(SkeletonNote(i, o.time, o.kind, o.end))
        assignment[i] = o.column
    return Skeleton(chart.keys, tuple(notes), layout), assignment


def canonical_assignment(skeleton: Skeleton, assignment: dict[int, int]) -> dict[int, int]:
    """Sort columns within each interchangeable group so they ascend with note id."""
    result = dict(assignment)
    for group in skeleton.interchangeable_groups():
        cols = sorted(result[i] for i in group)
        for i, c in zip(sorted(group), cols):
            result[i] = c
    return result


def reconstruct(skeleton: Skeleton, assignment: dict[int, int]) -> tuple[HitObject, ...]:
    """Rebuild hit objects with the skeleton's exact times and hold ends."""
    missing = [n.id for n in skeleton.notes if n.id not in assignment]
    if missing:
        raise IllegalPlacement(f"{len(missing)} skeleton notes have no column (first id {missing[0]})")
    return tuple(HitObject(n.time, assignment[n.id], n.end, n.id) for n in skeleton.notes)


def hitobject_lines(objects: Iterable[HitObject], keys: int) -> list[str]:
    """``[HitObjects]`` lines for a mania chart (hitsounds default, sample set 0)."""
    lines = []
    for o in sorted(objects, key=lambda o: (o.time, o.column)):
        x = x_of(o.column, keys)
        if o.end is None:
            lines.append(f"{x},192,{o.time},1,0,0:0:0:0:")
        else:
            lines.append(f"{x},192,{o.time},128,0,{o.end}:0:0:0:0:")
    return lines


def replace_hitobjects(osu_text: str, objects: Iterable[HitObject], keys: int) -> str:
    """Return ``osu_text`` with its ``[HitObjects]`` section replaced; other sections are kept."""
    lines = osu_text.splitlines()
    out, skipping = [], False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            if skipping:
                skipping = False
            if stripped == "[HitObjects]":
                out.append(line)
                out.extend(hitobject_lines(objects, keys))
                skipping = True
                continue
        if not skipping:
            out.append(line)
    if not any(l.strip() == "[HitObjects]" for l in lines):
        out += ["", "[HitObjects]", *hitobject_lines(objects, keys)]
    return "\n".join(out) + "\n"


# --------------------------------------------------------------------------- state machine


@dataclass
class StateConfig:
    """Deterministic validity rules. These are not preferences.

    ``release_gap_ms``: a head in a column is illegal while a hold in that column is
    active, i.e. for ``time <= hold_end + release_gap_ms``. With the default 0, a head
    exactly at a release time in the same column is rejected (osu! cannot show both).
    ``canonical_chords``: interchangeable heads must take ascending columns; this
    removes permutation redundancy and is not a pattern preference.
    ``track_holds``: False is an ablation only. Held columns stay available to new
    heads, so the output can overlap an active LN; validity is then judged
    afterwards with the default rules, never by this relaxed state.
    """
    release_gap_ms: int = 0
    canonical_chords: bool = True
    track_holds: bool = True


@dataclass
class EmptyLegalSet:
    note_id: int
    time: int
    reason: str


class ArrangementState:
    """Occupancy for one chart. Feed events in ``Skeleton.events()`` order."""

    def __init__(self, skeleton: Skeleton, config: StateConfig | None = None):
        if skeleton.keys < 1:
            raise ValueError("keys must be >= 1")
        self.skeleton = skeleton
        self.config = config or StateConfig()
        self.notes = {n.id: n for n in skeleton.notes}
        self.columns: dict[int, int] = {}
        self.hold_until: dict[int, int] = {}  # column -> end of the active hold (ms)
        self.hold_note: dict[int, int] = {}  # column -> note id of the active hold
        self.chord_time: int | None = None
        self.chord_used: set[int] = set()
        self._group_of: dict[int, tuple[int, ...]] = {}
        self._heads_at: dict[int, list[int]] = {}
        for n in skeleton.notes:
            self._heads_at.setdefault(n.time, []).append(n.id)
        for group in skeleton.interchangeable_groups():
            for i in group:
                self._group_of[i] = group

    # -- queries

    def legal_head_columns(self, note_id: int) -> list[int]:
        n = self.notes[note_id]
        if n.id in self.columns:
            raise IllegalPlacement(f"note {n.id} already placed")
        used = self.chord_used if self.chord_time == n.time else set()
        lowest = 0
        if self.config.canonical_chords and n.id in self._group_of:
            earlier = [self.columns[i] for i in self._group_of[n.id] if i < n.id and i in self.columns]
            if earlier:
                lowest = max(earlier) + 1
        free = []
        for c in range(self.skeleton.keys):
            if c in used:
                continue
            end = self.hold_until.get(c)
            if self.config.track_holds and end is not None and n.time <= end + self.config.release_gap_ms:
                continue
            free.append(c)
        # Keep the chord completable: later heads at this time need free columns, and later
        # members of this interchangeable group need free columns above this one.
        later = [i for i in self._heads_at[n.time] if i > n.id]
        group = self._group_of.get(n.id, ()) if self.config.canonical_chords else ()
        later_group = [i for i in later if i in group]
        legal = [c for c in free
                 if c >= lowest and len(free) - 1 >= len(later)
                 and sum(1 for d in free if d > c) >= len(later_group)]
        return legal

    def forced_column(self, note_id: int) -> int:
        """Column of a sustain/release event: the column of its own head."""
        if note_id not in self.columns:
            raise IllegalPlacement(f"hold {note_id} has no head column")
        return self.columns[note_id]

    # -- transitions

    def place_head(self, note_id: int, column: int) -> None:
        legal = self.legal_head_columns(note_id)
        if column not in legal:
            raise IllegalPlacement(f"note {note_id} at column {column}: legal {legal}")
        n = self.notes[note_id]
        if self.chord_time != n.time:
            self.chord_time, self.chord_used = n.time, set()
        self.chord_used.add(column)
        self.columns[note_id] = column
        if n.end is not None:
            self.hold_until[column] = n.end
            self.hold_note[column] = note_id

    def release(self, note_id: int) -> int:
        column = self.forced_column(note_id)
        if self.hold_note.get(column) != note_id:
            if not self.config.track_holds:  # ablation: a later head overwrote this hold's column
                return column
            raise IllegalPlacement(f"release of {note_id}: column {column} is not held by it")
        # the column stays blocked until end + gap; the dicts keep the end time for that check
        del self.hold_note[column]
        return column

    def apply(self, event: SkeletonEvent, column: int | None = None) -> int:
        if event.kind == "head":
            if column is None:
                raise IllegalPlacement("a head needs a column")
            self.place_head(event.note_id, column)
            return column
        forced = self.forced_column(event.note_id)
        if column is not None and column != forced:
            raise IllegalPlacement(f"{event.kind} of {event.note_id} must stay in column {forced}, got {column}")
        if event.kind == "release":
            self.release(event.note_id)
        return forced


@dataclass
class ReplayReport:
    notes: int
    holds: int
    chords: int
    violations: list[dict]

    @property
    def ok(self) -> bool:
        return not self.violations

    def to_json(self) -> dict:
        return {"notes": self.notes, "holds": self.holds, "chords": self.chords,
                "violations": len(self.violations), "examples": self.violations[:20]}


def replay(skeleton: Skeleton, assignment: dict[int, int], config: StateConfig | None = None) -> ReplayReport:
    """Run an assignment through the state machine without changing it.

    The assignment is canonicalised first (interchangeable heads ascend). Every rejected
    head is recorded, then forced in so later events are still checked against the real
    chart; nothing is deleted, moved or released early.
    """
    cfg = config or StateConfig()
    assignment = canonical_assignment(skeleton, assignment) if cfg.canonical_chords else assignment
    state = ArrangementState(skeleton, cfg)
    violations = []
    chords = 0
    last_head_time = None
    for ev in skeleton.events():
        if ev.kind == "head":
            n = state.notes[ev.note_id]
            if n.time == last_head_time:
                pass
            else:
                last_head_time = n.time
                chords += 1
            col = assignment[ev.note_id]
            legal = state.legal_head_columns(ev.note_id)
            if col not in legal:
                reason = "out_of_range" if not 0 <= col < skeleton.keys else (
                    "chord_duplicate" if (state.chord_time == n.time and col in state.chord_used) else "held_column")
                violations.append({"note_id": ev.note_id, "time": n.time, "column": col, "reason": reason, "legal": legal})
                # record and continue with the chart's own choice
                if state.chord_time != n.time:
                    state.chord_time, state.chord_used = n.time, set()
                state.chord_used.add(col)
                state.columns[ev.note_id] = col
                if n.end is not None:
                    state.hold_until[col] = max(n.end, state.hold_until.get(col, n.end))
                    state.hold_note[col] = ev.note_id
            else:
                state.place_head(ev.note_id, col)
        elif ev.kind == "release":
            col = state.columns[ev.note_id]
            if state.hold_note.get(col) == ev.note_id:
                del state.hold_note[col]
    holds = sum(1 for n in skeleton.notes if n.end is not None)
    return ReplayReport(len(skeleton.notes), holds, chords, violations)
