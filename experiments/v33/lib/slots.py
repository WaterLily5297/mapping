"""Voice slots: a layout-free relabeling of mania columns for the Stage 1 skeleton model.

Stage 1 teaches V32 rhythm and polyphony without the column decision. Every chart is
rewritten so that each head takes the lowest *slot* that is legal at its time (not held,
not used by another head of the same chord, not released at that instant). Slots are
written where columns normally go, so V32's tokenizer, grammar and hold pairing
(HOLD_NOTE_END on the same column as its head) are unchanged, but the slot of a note
carries no layout information: mirrored or permuted charts give the same slot chart.

``SlotPolicy`` applies the same rule while decoding V32's token stream (``types_first``
false: ``TIME [SNAP] COLUMN [HITSOUND VOLUME] TYPE``; sustains are ``TIME COLUMN SUSTAIN``),
so a Stage 1 model can only write slot charts. Columns of the result are discarded:
the arranger chooses them. Pure Python (no torch), so it is testable with the stdlib.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from skeleton import ArrangementState, Skeleton, extract_skeleton, parse_osu, reconstruct, replace_hitobjects


def slot_assignment(skeleton: Skeleton) -> dict[int, int]:
    """The lowest legal column for every head, in decoder event order."""
    state = ArrangementState(skeleton)
    out: dict[int, int] = {}
    for ev in skeleton.events():
        if ev.kind == "head":
            legal = state.legal_head_columns(ev.note_id)
            if not legal:  # impossible for a chart whose own columns replay cleanly
                raise ValueError(f"note {ev.note_id} at {ev.time} ms has no legal slot")
            out[ev.note_id] = legal[0]
            state.apply(ev, legal[0])
        else:
            state.apply(ev)
    return out


def slot_chart(osu_text: str) -> tuple[str, dict]:
    """Rewrite a mania chart with slot columns. Everything except [HitObjects] is kept."""
    chart = parse_osu(osu_text)
    skeleton, columns = extract_skeleton(chart)
    slots = slot_assignment(skeleton)
    text = replace_hitobjects(osu_text, reconstruct(skeleton, slots), chart.keys)
    stats = {"notes": len(skeleton.notes), "keys": chart.keys,
             "max_slot": max(slots.values(), default=-1),
             "changed_columns": sum(1 for i in slots if slots[i] != columns[i])}
    return text, stats


@dataclass
class SlotTokens:
    """The token ids SlotPolicy reads (take them from the loaded tokenizer)."""
    sos_ids: frozenset[int]
    time: range
    snapping: range | None
    column: range
    hitsound: range | None
    volume: range | None
    circle: int
    hold: int
    hold_end: int
    sustain: int | None

    @classmethod
    def from_tokenizer(cls, tokenizer, EventType) -> "SlotTokens":
        def rng(t):
            return range(tokenizer.event_start[t], tokenizer.event_end[t]) if t in tokenizer.event_start else None
        return cls(
            sos_ids=frozenset({tokenizer.sos_id, *getattr(tokenizer, "context_sos", {}).values()}),
            time=rng(EventType.TIME_SHIFT), snapping=rng(EventType.SNAPPING), column=rng(EventType.MANIA_COLUMN),
            hitsound=rng(EventType.HITSOUND), volume=rng(EventType.VOLUME),
            circle=tokenizer.event_start[EventType.CIRCLE], hold=tokenizer.event_start[EventType.HOLD_NOTE],
            hold_end=tokenizer.event_start[EventType.HOLD_NOTE_END],
            sustain=tokenizer.event_start.get(EventType.HOLD_NOTE_SUSTAIN))


@dataclass
class SlotState:
    held: set[int] = field(default_factory=set)
    time: int | None = None
    used_now: set[int] = field(default_factory=set)
    released_now: set[int] = field(default_factory=set)
    started_now: set[int] = field(default_factory=set)  # holds whose head is at the current time
    column: int | None = None


def held_before(events: list, event_times: list, before: float, EventType) -> set[int]:
    """Columns held at ``before`` from upstream's decoded output events (Event objects)."""
    held, column = set(), None
    for ev, t in zip(events, event_times):
        if t >= before:
            break
        if ev.type == EventType.MANIA_COLUMN:
            column = ev.value
        elif column is not None and ev.type in (EventType.HOLD_NOTE, EventType.HOLD_NOTE_SUSTAIN):
            held.add(column)
            column = None
        elif column is not None and ev.type == EventType.HOLD_NOTE_END:
            held.discard(column)
            column = None
        elif ev.type == EventType.CIRCLE:
            column = None
    return held


class SlotPolicy:
    """Allowed next tokens so that decoding writes a slot chart.

    ``held_at_start`` holds the slots of holds that began before the prompt (from the
    context; see ``held_before``). Tokens are parsed from the last SOS on.
    """

    def __init__(self, tokens: SlotTokens, keys: int, held_at_start: set[int] | None = None):
        if keys < 1 or keys > len(tokens.column):
            raise ValueError(f"keys {keys} outside the tokenizer's column range")
        self.t, self.keys = tokens, keys
        self.held_at_start = set(held_at_start or ())
        self.state = self._fresh()
        self.n = 0
        self.stats = {"column_steps": 0, "type_steps": 0, "forced_release_only": 0}

    def _fresh(self) -> SlotState:
        return SlotState(held=set(self.held_at_start))

    def lowest_free(self) -> int | None:
        s = self.state
        for c in range(self.keys):
            if c not in s.held and c not in s.used_now and c not in s.released_now:
                return c
        return None

    def consume(self, token: int) -> None:
        t, s = self.t, self.state
        if token in t.sos_ids:
            self.state = self._fresh()
        elif token in t.time:
            if token != s.time:
                s.time, s.used_now, s.released_now, s.started_now = token, set(), set(), set()
        elif token in t.column:
            s.column = token - t.column.start
        elif s.column is not None and token in (t.circle, t.hold, t.hold_end, t.sustain):
            if token in (t.circle, t.hold):
                s.used_now.add(s.column)
            if token == t.hold:
                s.started_now.add(s.column)
            if token in (t.hold, t.sustain):
                s.held.add(s.column)
            elif token == t.hold_end:
                s.held.discard(s.column)
                s.released_now.add(s.column)
            s.column = None

    def feed(self, ids: list[int]) -> None:
        """Consume the tokens of ``ids`` not seen yet (a shorter list means a new call)."""
        if len(ids) < self.n:
            self.state, self.n = self._fresh(), 0
        for token in ids[self.n:]:
            self.consume(token)
        self.n = len(ids)

    def banned(self, last: int | None) -> list[range]:
        """Token ranges to mask for the next token, given the last token."""
        t, s = self.t, self.state
        if last is None:
            return []
        if last in t.time or (t.snapping is not None and last in t.snapping):
            # the next token may be a column: a head takes the lowest free slot, a sustain/end a held
            # one (not a hold that starts at this same time, which would have zero length)
            self.stats["column_steps"] += 1
            allowed = s.held - s.started_now
            free = self.lowest_free()
            if free is not None:
                allowed.add(free)
            return [range(t.column.start + c, t.column.start + c + 1) for c in range(len(t.column)) if c not in allowed]
        if last in t.column:
            self.stats["type_steps"] += 1
            col = last - t.column.start
            if col in s.held:
                self.stats["forced_release_only"] += 1
                heads = [range(t.circle, t.circle + 1), range(t.hold, t.hold + 1)]
                return heads + [r for r in (t.hitsound, t.volume) if r is not None]
            ends = [range(t.hold_end, t.hold_end + 1)] + ([range(t.sustain, t.sustain + 1)] if t.sustain is not None else [])
            return ends
        return []
