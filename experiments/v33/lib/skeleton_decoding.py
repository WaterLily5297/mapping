"""Skeleton-constrained V32 decoding: the model chooses columns, the skeleton fixes the rest.

This connects the fixed-skeleton arrangement task to the real upstream decoder loop.
For each inference window it plans which skeleton events upstream will *keep*
(mirroring upstream lookback/lookahead trimming), then a ``LogitsProcessor`` walks
the V32 mania group grammar (``types_first=False``)::

    head:     TIME_SHIFT  SNAPPING  MANIA_COLUMN  HITSOUND  VOLUME  CIRCLE|HOLD_NOTE
    sustain:  TIME_SHIFT            MANIA_COLUMN                    HOLD_NOTE_SUSTAIN
    release:  TIME_SHIFT  SNAPPING  MANIA_COLUMN                    HOLD_NOTE_END

TIME_SHIFT and the type token are forced from the skeleton. SNAPPING, HITSOUND and
VOLUME keep the model's distribution restricted to their own category. A head's
column is sampled from the model restricted to the legal columns of
``ArrangementState``; sustain and release columns are forced to the head's column.
After the last kept event of a window, EOS is forced.

An empty legal set, a skeleton event that no window can keep, or a window that runs
out of tokens is recorded as a failure. Nothing is deleted, moved or released early.
Exported charts use the skeleton's exact millisecond times, not the 10 ms tokens.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Sequence

from skeleton import ArrangementState, IllegalPlacement, Skeleton, SkeletonEvent, StateConfig

MILLISECONDS_PER_STEP = 10
HALF_STEP = MILLISECONDS_PER_STEP // 2

# slot names in group order
T, SNAP, COL, HS, VOL, TYPE = "time", "snap", "column", "hitsound", "volume", "type"


@dataclass(frozen=True)
class WindowGeometry:
    """Upstream window parameters (all in ms, except ``max_time_value`` which is in tokens)."""
    ms_per_sequence: float
    lookback: float  # fraction
    lookahead: float  # fraction
    max_time_value: int  # tokenizer.event_range[TIME_SHIFT].max_value

    @property
    def lookback_time(self) -> float:
        return self.lookback * self.ms_per_sequence

    @property
    def lookahead_time(self) -> float:
        return self.lookahead * self.ms_per_sequence

    @property
    def lookahead_max_time(self) -> float:
        return (1 - self.lookahead) * self.ms_per_sequence


@dataclass(frozen=True)
class PlannedEvent:
    event: SkeletonEvent
    time_value: int  # TIME_SHIFT value relative to the window start


@dataclass
class WindowPlanResult:
    windows: list[list[PlannedEvent]]
    unplaceable: list[SkeletonEvent]


def window_accepts(t: float, frame_time: float, index: int, n_windows: int, geo: WindowGeometry) -> int | None:
    """TIME_SHIFT value if upstream would keep an event at ``t`` generated in this window."""
    if t < frame_time:
        return None
    v = int((t - frame_time) / MILLISECONDS_PER_STEP)
    if v > geo.max_time_value:
        return None
    trim_lookback = index != 0 and geo.lookback_time > 0
    trim_lookahead = index != n_windows - 1
    if trim_lookback and v < int(geo.lookback_time / MILLISECONDS_PER_STEP):
        return None  # upstream treats these time tokens as EOS
    if trim_lookahead:
        if v >= geo.max_time_value + 1 - int(geo.lookahead_time / MILLISECONDS_PER_STEP):
            return None  # EOS range
        if v * MILLISECONDS_PER_STEP + HALF_STEP > geo.lookahead_max_time:
            return None  # decoded, then trimmed by _trim_events_after_time
    return v


def plan_windows(events: Sequence[SkeletonEvent], frame_times: Sequence[float], geo: WindowGeometry) -> WindowPlanResult:
    """Assign each event to the first window that keeps it; keep the event order inside windows."""
    n = len(frame_times)
    windows: list[list[PlannedEvent]] = [[] for _ in range(n)]
    unplaceable = []
    w = 0
    for ev in events:
        placed = False
        # events are time-ordered, so never go back to an earlier window
        for i in range(w, n):
            v = window_accepts(ev.time, float(frame_times[i]), i, n, geo)
            if v is not None:
                if windows[i] and windows[i][-1].time_value > v:
                    break  # would violate monotonic time inside the window
                windows[i].append(PlannedEvent(ev, v))
                w = i
                placed = True
                break
        if not placed:
            unplaceable.append(ev)
    return WindowPlanResult(windows, unplaceable)


@dataclass
class TokenSpace:
    """Token ids taken from the loaded tokenizer (never hard-coded)."""
    time_start: int
    time_min_value: int
    snapping: range | None
    column_start: int
    column_end: int
    hitsound: range | None
    volume: range | None
    circle: int
    hold: int
    hold_end: int
    sustain: int | None
    eos_ids: tuple[int, ...]
    vocab_size: int

    @classmethod
    def from_tokenizer(cls, tokenizer, EventType, add_snapping: bool = True, add_hitsounds: bool = True) -> "TokenSpace":
        def rng(t):
            return range(tokenizer.event_start[t], tokenizer.event_end[t])
        has = lambda t: t in tokenizer.event_start  # noqa: E731
        return cls(
            time_start=tokenizer.event_start[EventType.TIME_SHIFT],
            time_min_value=tokenizer.event_range[EventType.TIME_SHIFT].min_value,
            snapping=rng(EventType.SNAPPING) if add_snapping and has(EventType.SNAPPING) else None,
            column_start=tokenizer.event_start[EventType.MANIA_COLUMN],
            column_end=tokenizer.event_end[EventType.MANIA_COLUMN],
            hitsound=rng(EventType.HITSOUND) if add_hitsounds and has(EventType.HITSOUND) else None,
            volume=rng(EventType.VOLUME) if add_hitsounds and has(EventType.VOLUME) else None,
            circle=tokenizer.event_start[EventType.CIRCLE],
            hold=tokenizer.event_start[EventType.HOLD_NOTE],
            hold_end=tokenizer.event_start[EventType.HOLD_NOTE_END],
            sustain=tokenizer.event_start[EventType.HOLD_NOTE_SUSTAIN] if has(EventType.HOLD_NOTE_SUSTAIN) else None,
            eos_ids=(tokenizer.eos_id,),
            vocab_size=tokenizer.vocab_size_out,
        )

    def time_token(self, value: int) -> int:
        return self.time_start + value - self.time_min_value

    def column_token(self, column: int) -> int:
        tok = self.column_start + column
        if not self.column_start <= tok < self.column_end:
            raise IllegalPlacement(f"column {column} outside the tokenizer column range")
        return tok

    def column_of(self, token: int) -> int:
        return token - self.column_start

    def slots(self, ev: SkeletonEvent) -> list[str]:
        if ev.kind == "head":
            s = [T] + ([SNAP] if self.snapping else []) + [COL] + ([HS] if self.hitsound else []) + ([VOL] if self.volume else [])
        elif ev.kind == "sustain":
            s = [T, COL]
        else:
            s = [T] + ([SNAP] if self.snapping else []) + [COL]
        return s + [TYPE]


@dataclass
class ControllerStats:
    forced_tokens: int = 0
    sampled_columns: int = 0
    forced_columns: int = 0
    uniform_fallbacks: int = 0  # every allowed token arrived as -inf (e.g. an earlier warper)
    single_choice_columns: int = 0


@dataclass
class Failure:
    kind: str  # empty_legal_set | unplaceable | truncated | unexpected_token
    window: int
    time: int | None
    note_id: int | None
    detail: str = ""


class SkeletonController:
    """Holds the global arrangement state across windows and builds per-window processors."""

    def __init__(self, skeleton: Skeleton, tokens: TokenSpace, frame_times: Sequence[float], geo: WindowGeometry,
                 config: StateConfig | None = None, sustain_interval: int | None = None,
                 snapping: Callable[[int], int] | None = None):
        self.skeleton = skeleton
        self.tokens = tokens
        self.state = ArrangementState(skeleton, config)
        self.events = skeleton.events(sustain_interval)
        self.plan = plan_windows(self.events, frame_times, geo)
        self.failures: list[Failure] = [Failure("unplaceable", -1, e.time, e.note_id, e.kind) for e in self.plan.unplaceable]
        self.stats = ControllerStats()
        # optional: force SNAPPING to the value upstream's parser derives from the timing points
        self.snapping = snapping
        self.window_index = -1
        self.windows_completed = 0

    @property
    def assignment(self) -> dict[int, int]:
        return dict(self.state.columns)

    @property
    def failed(self) -> bool:
        return bool(self.failures)

    def start_window(self, prompt_length: int) -> "WindowProcessor":
        self.window_index += 1
        if self.window_index >= len(self.plan.windows):
            raise RuntimeError("more windows were generated than planned")
        return WindowProcessor(self, self.plan.windows[self.window_index], prompt_length)

    def finish_window(self, processor: "WindowProcessor") -> None:
        if processor.event_i < len(processor.plan) and not self.failed:
            nxt = processor.next_event()
            self.failures.append(Failure("truncated", self.window_index, nxt.time if nxt else None,
                                         nxt.note_id if nxt else None, "window ended before its planned events"))
        self.windows_completed += 1


class WindowProcessor:
    """A ``transformers`` ``LogitsProcessor`` for one window (batch size 1).

    Append it as the last processor so its restriction is applied to the final scores.
    """

    def __init__(self, controller: SkeletonController, plan: list[PlannedEvent], prompt_length: int):
        self.c = controller
        self.plan = plan
        self.prompt_length = prompt_length
        self.consumed = 0  # generated tokens already applied
        self.event_i = 0
        self.slot_i = 0
        self.done = False
        self.aborted = False

    # -- grammar cursor

    def next_event(self) -> SkeletonEvent | None:
        return self.plan[self.event_i].event if self.event_i < len(self.plan) else None

    def _slots(self) -> list[str]:
        return self.c.tokens.slots(self.plan[self.event_i].event)

    def _type_token(self, ev: SkeletonEvent) -> int:
        tk = self.c.tokens
        if ev.kind == "release":
            return tk.hold_end
        if ev.kind == "sustain":
            return tk.sustain
        return tk.hold if self.c.state.notes[ev.note_id].end is not None else tk.circle

    def allowed(self) -> tuple[list[int] | range, bool]:
        """(allowed token ids, forced?) for the next position."""
        tk = self.c.tokens
        if self.aborted or self.c.failed or self.event_i >= len(self.plan):
            # after any failure the chart is abandoned: later windows only emit EOS
            return list(tk.eos_ids), True
        pe = self.plan[self.event_i]
        slot = self._slots()[self.slot_i]
        if slot == T:
            return [tk.time_token(pe.time_value)], True
        if slot == SNAP:
            if self.c.snapping is not None:
                return [tk.snapping.start + self.c.snapping(pe.event.time)], True
            return tk.snapping, False
        if slot == HS:
            return tk.hitsound, False
        if slot == VOL:
            return tk.volume, False
        if slot == TYPE:
            return [self._type_token(pe.event)], True
        # column
        if pe.event.kind == "head":
            legal = self.c.state.legal_head_columns(pe.event.note_id)
            return [tk.column_token(col) for col in legal], False
        return [tk.column_token(self.c.state.forced_column(pe.event.note_id))], True

    def _advance(self, token: int) -> None:
        if self.aborted or self.c.failed or self.event_i >= len(self.plan):
            self.done = True
            return
        allowed, _ = self.allowed()
        if token not in allowed:
            pe = self.plan[self.event_i]
            self.c.failures.append(Failure("unexpected_token", self.c.window_index, pe.event.time, pe.event.note_id,
                                           f"token {token} at slot {self._slots()[self.slot_i]}"))
            self.aborted = True
            return
        pe = self.plan[self.event_i]
        slot = self._slots()[self.slot_i]
        if slot == COL:
            self.c.state.apply(pe.event, self.c.tokens.column_of(token))
        self.slot_i += 1
        if self.slot_i == len(self._slots()):
            self.event_i += 1
            self.slot_i = 0

    def __call__(self, input_ids, scores):
        import torch

        if input_ids.shape[0] != 1:
            raise RuntimeError("skeleton-constrained decoding supports batch size 1")
        generated = input_ids[0, self.prompt_length:].tolist()
        for token in generated[self.consumed:]:
            self._advance(token)
        self.consumed = len(generated)
        if self.event_i >= len(self.plan):
            self.done = True

        allowed, forced = self.allowed()
        allowed = list(allowed)
        if not allowed:
            # only a head column can be empty: record it and stop this window
            pe = self.plan[self.event_i]
            self.c.failures.append(Failure("empty_legal_set", self.c.window_index, pe.event.time, pe.event.note_id,
                                           "no legal column for this head"))
            self.aborted = True
            allowed, forced = list(self.c.tokens.eos_ids), True
        idx = torch.tensor(allowed, device=scores.device, dtype=torch.long)
        out = torch.full_like(scores, -float("inf"))
        if forced:
            out[:, idx] = 0.0
            self.c.stats.forced_tokens += 1
            if self.event_i < len(self.plan) and not self.aborted and self._slots()[self.slot_i] == COL:
                self.c.stats.forced_columns += 1
        else:
            kept = scores[:, idx]
            if not torch.isfinite(kept).any():
                kept = torch.zeros_like(kept)
                self.c.stats.uniform_fallbacks += 1
            out[:, idx] = kept
            if self._slots()[self.slot_i] == COL:
                self.c.stats.sampled_columns += 1
                if len(allowed) == 1:
                    self.c.stats.single_choice_columns += 1
        return out
