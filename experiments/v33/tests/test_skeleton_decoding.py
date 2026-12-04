"""Window planning and the skeleton-constrained logits processor.

The planner tests are standard library only. The processor tests use PyTorch with a
synthetic tokenizer layout and random scores; they check the decoding contract
(forced skeleton, legal columns, LN column identity, EOS, failure reporting), not
model quality. ``test_upstream_wiring.py`` runs the real upstream decoder loop.
"""
from __future__ import annotations

import random
import sys
import unittest
from enum import Enum
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import ArrangementState, extract_skeleton, parse_osu, replay  # noqa: E402
from skeleton_decoding import (  # noqa: E402
    HALF_STEP, MILLISECONDS_PER_STEP, SkeletonController, TokenSpace, WindowGeometry, plan_windows, window_accepts,
)
from test_skeleton import HARD_4K, hold, note, osu  # noqa: E402

try:
    import torch
except ImportError:  # pragma: no cover
    torch = None


def frame_times(song_ms: float, geo: WindowGeometry) -> list[float]:
    stride = (1 - geo.lookback - geo.lookahead) * geo.ms_per_sequence
    n = max(1, int((song_ms - geo.ms_per_sequence) // stride) + 2)
    return [i * stride for i in range(n)]


def upstream_keeps(t: float, frames: list[float], i: int, v: int, geo: WindowGeometry) -> bool:
    """Independent restatement of upstream's EOS ranges and lookahead trimming."""
    n = len(frames)
    if i > 0 and geo.lookback_time > 0 and v < int(geo.lookback_time / MILLISECONDS_PER_STEP):
        return False
    if i != n - 1:
        eos_from = geo.max_time_value + 1 - int(geo.lookahead_time / MILLISECONDS_PER_STEP)
        decoded = frames[i] + v * MILLISECONDS_PER_STEP + HALF_STEP
        if v >= eos_from or decoded > frames[i] + geo.lookahead_max_time:
            return False
    return 0 <= v <= geo.max_time_value


GEOMETRIES = [
    WindowGeometry(16376.0, 0.2, 0.7, 1637),  # maniamap AI_WINDOW
    WindowGeometry(16376.0, 0.5, 0.4, 1637),  # upstream inference default
    WindowGeometry(16376.0, 0.0, 0.0, 1637),
]


class Planner(unittest.TestCase):
    def test_every_event_is_kept_exactly_once(self):
        rng = random.Random(0)
        for geo in GEOMETRIES:
            frames = frame_times(120_000, geo)
            times = sorted(rng.uniform(0, frames[-1] + geo.ms_per_sequence - 50) for _ in range(3000))
            sk_lines = [note(rng.randrange(7), 7, int(t)) for t in times]
            sk, _ = extract_skeleton(parse_osu(osu(7, sk_lines)))
            plan = plan_windows(sk.events(), frames, geo)
            self.assertEqual(plan.unplaceable, [], geo)
            placed = [(pe.event, i) for i, w in enumerate(plan.windows) for pe in w]
            self.assertEqual(len(placed), len(sk.events()))
            for i, w in enumerate(plan.windows):
                values = [pe.time_value for pe in w]
                self.assertEqual(values, sorted(values))
                for pe in w:
                    self.assertTrue(upstream_keeps(pe.event.time, frames, i, pe.time_value, geo))
                    self.assertEqual(pe.time_value, int((pe.event.time - frames[i]) / MILLISECONDS_PER_STEP))

    def test_event_after_last_window_is_unplaceable(self):
        geo = GEOMETRIES[0]
        frames = [0.0]
        self.assertIsNone(window_accepts(geo.ms_per_sequence + 100, 0.0, 0, 1, geo))
        sk, _ = extract_skeleton(parse_osu(osu(4, [note(0, 4, 100), note(1, 4, int(geo.ms_per_sequence) + 100)])))
        plan = plan_windows(sk.events(), frames, geo)
        self.assertEqual(len(plan.unplaceable), 1)


# ---------------------------------------------------------------- synthetic tokenizer


class ET(Enum):
    TIME_SHIFT = 1
    SNAPPING = 2
    MANIA_COLUMN = 3
    HITSOUND = 4
    VOLUME = 5
    CIRCLE = 6
    HOLD_NOTE = 7
    HOLD_NOTE_END = 8
    HOLD_NOTE_SUSTAIN = 9


def fake_tokenizer(max_time=1637):
    sizes = [(ET.TIME_SHIFT, max_time + 1), (ET.SNAPPING, 17), (ET.MANIA_COLUMN, 18), (ET.HITSOUND, 72),
             (ET.VOLUME, 101), (ET.CIRCLE, 1), (ET.HOLD_NOTE, 1), (ET.HOLD_NOTE_END, 1), (ET.HOLD_NOTE_SUSTAIN, 1)]
    start, end, ranges, offset = {}, {}, {}, 3
    for t, n in sizes:
        start[t], end[t] = offset, offset + n
        ranges[t] = SimpleNamespace(min_value=0, max_value=n - 1)
        offset += n
    return SimpleNamespace(event_start=start, event_end=end, event_range=ranges, eos_id=2, vocab_size_out=offset)


def run_window(controller: SkeletonController, rng: torch.Generator, max_new: int = 10_000, prompt: int = 5):
    vocab = controller.tokens.vocab_size
    wp = controller.start_window(prompt)
    ids = torch.zeros((1, prompt), dtype=torch.long)
    for _ in range(max_new):
        scores = torch.randn((1, vocab), generator=rng)
        out = wp(ids, scores)
        probs = torch.softmax(out, -1)
        tok = int(torch.multinomial(probs, 1, generator=rng))
        ids = torch.cat([ids, torch.tensor([[tok]])], 1)
        if tok in controller.tokens.eos_ids:
            break
    wp(ids, torch.zeros((1, vocab)))  # consume the last token
    controller.finish_window(wp)
    return ids[0, prompt:].tolist()


@unittest.skipIf(torch is None, "PyTorch is required for processor tests")
class Processor(unittest.TestCase):
    def controller(self, text: str, geo=GEOMETRIES[0], song_ms=None):
        chart = parse_osu(text)
        sk, gold = extract_skeleton(chart)
        last = max((n.end or n.time) for n in sk.notes)
        frames = frame_times(song_ms or last + 2000, geo)
        tokens = TokenSpace.from_tokenizer(fake_tokenizer(geo.max_time_value), ET)
        return sk, gold, SkeletonController(sk, tokens, frames, geo, sustain_interval=8000)

    def test_random_scores_complete_a_legal_arrangement(self):
        text = osu(4, HARD_4K + [hold(0, 4, 20000, 40000)] + [note(c, 4, t) for t in range(21000, 39000, 250) for c in (1, 3)])
        for seed in range(5):
            sk, gold, c = self.controller(text)
            rng = torch.Generator().manual_seed(seed)
            for _ in c.plan.windows:
                run_window(c, rng)
            self.assertEqual(c.failures, [])
            self.assertEqual(len(c.assignment), len(sk.notes))
            self.assertTrue(replay(sk, c.assignment).ok)
            self.assertGreater(c.stats.forced_columns, 0)  # releases and sustains

    def test_token_stream_follows_upstream_grammar(self):
        sk, gold, c = self.controller(osu(4, [hold(2, 4, 1000, 9500), note(0, 4, 1000), note(1, 4, 9500)]), song_ms=12000)
        tk = c.tokens
        rng = torch.Generator().manual_seed(3)
        stream = []
        for _ in c.plan.windows:
            stream += run_window(c, rng)
        cat = []
        for t in stream:
            if t in tk.eos_ids:
                cat.append("eos")
            elif tk.time_start <= t < tk.snapping.start:
                cat.append("T")
            elif t in tk.snapping:
                cat.append("S")
            elif tk.column_start <= t < tk.column_end:
                cat.append("C")
            elif t in tk.hitsound:
                cat.append("H")
            elif t in tk.volume:
                cat.append("V")
            else:
                cat.append({tk.circle: "note", tk.hold: "hold", tk.hold_end: "end", tk.sustain: "sus"}[t])
        groups = " ".join(cat).replace(" eos", "|").split("|")
        flat = " ".join(g.strip() for g in groups if g.strip())
        # head order at 1000: plain note (kind rank 0) then hold; sustain at 9000; release then head at 9500
        self.assertEqual(flat, "T S C H V note T S C H V hold T C sus T S C end T S C H V note")
        hold_id = next(n.id for n in sk.notes if n.end)
        cols = [t - tk.column_start for t in stream if tk.column_start <= t < tk.column_end]
        self.assertEqual(cols[1], c.assignment[hold_id])
        self.assertEqual(cols[2], cols[1])  # sustain keeps the head column
        self.assertEqual(cols[3], cols[1])  # release keeps the head column

    def test_impossible_chord_is_a_recorded_failure(self):
        objs = [hold(c, 4, 1000, 3000) for c in range(3)] + [note(0, 4, 2000), note(3, 4, 2000)]
        _, _, c = self.controller(osu(4, objs))
        rng = torch.Generator().manual_seed(0)
        for _ in c.plan.windows:
            run_window(c, rng)
        self.assertEqual([f.kind for f in c.failures], ["empty_legal_set"])
        self.assertLess(len(c.assignment), 5)  # nothing was silently fixed

    def test_truncated_window_is_a_recorded_failure(self):
        _, _, c = self.controller(osu(4, [note(i % 4, 4, 1000 + 50 * i) for i in range(40)]))
        rng = torch.Generator().manual_seed(0)
        run_window(c, rng, max_new=12)
        self.assertEqual(c.failures[0].kind, "truncated")

    def test_skeleton_and_eos_are_forced(self):
        sk, _, c = self.controller(osu(4, [note(0, 4, 1000), note(1, 4, 1500)]))
        wp = c.start_window(1)
        vocab = c.tokens.vocab_size
        first = wp(torch.zeros((1, 1), dtype=torch.long), torch.zeros((1, vocab)))
        finite = torch.isfinite(first[0]).nonzero().flatten().tolist()
        self.assertEqual(finite, [c.tokens.time_token(100)])


if __name__ == "__main__":
    unittest.main()
