"""Voice slots (Stage 1): layout-free relabeling, and the decoding policy agrees with the data rule.

Stdlib only.
"""
from __future__ import annotations

import json
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "lib"))

from skeleton import ArrangementState, extract_skeleton, parse_osu, replay  # noqa: E402
from slots import SlotPolicy, SlotTokens, held_before, slot_assignment, slot_chart  # noqa: E402
from test_skeleton import hold, note, osu  # noqa: E402

KEYS = 7


def random_chart(seed: int, keys: int = KEYS, seconds: int = 30, perm=None) -> str:
    """A legal chart with chords, holds, releases at head times and jacks; ``perm`` relabels columns."""
    rng = random.Random(seed)
    perm = perm or list(range(keys))
    objs, held, t = [], {}, 500
    while t < seconds * 1000:
        free = [c for c in range(keys) if held.get(c, -1) < t]
        for c in rng.sample(free, min(len(free), rng.choice([1, 1, 1, 2, 3]))):
            if rng.random() < 0.25:
                end = t + rng.choice([125, 250, 500, 1000, 9000])
                held[c] = end
                objs.append(hold(perm[c], keys, t, end))
            else:
                objs.append(note(perm[c], keys, t))
        t += rng.choice([125, 125, 250, 375])
    return osu(keys, objs)


class FakeTokens:
    """A token layout like the real tokenizer's (only the ranges SlotPolicy reads)."""

    def __init__(self):
        self.sos, self.eos = 1, 2
        start = 10
        def take(n):
            nonlocal start
            r = range(start, start + n)
            start += n
            return r
        self.time, self.snap, self.col = take(6000), take(17), take(18)
        self.hs, self.vol = take(8), take(11)
        self.circle, self.hold, self.end, self.sus = take(1).start, take(1).start, take(1).start, take(1).start
        self.space = SlotTokens(frozenset({self.sos}), self.time, self.snap, self.col, self.hs, self.vol,
                                self.circle, self.hold, self.end, self.sus)

    def encode(self, skeleton, columns, sustain_interval=8000):
        """V32's group grammar for a skeleton (10 ms time steps)."""
        ids = [self.sos]
        notes = {n.id: n for n in skeleton.notes}
        for ev in skeleton.events(sustain_interval):
            ids.append(self.time.start + ev.time // 10)
            col = self.col.start + columns[ev.note_id]
            if ev.kind == "head":
                kind = self.hold if notes[ev.note_id].end is not None else self.circle
                ids += [self.snap.start, col, self.hs.start, self.vol.start, kind]
            elif ev.kind == "sustain":
                ids += [col, self.sus]
            else:
                ids += [self.snap.start, col, self.end]
        return ids


def allowed(policy: SlotPolicy, prefix: list[int], token: int, fresh: bool = True) -> bool:
    """Whether ``token`` may follow ``prefix``. A fresh policy parses each unrelated prefix from scratch."""
    if fresh:
        policy = SlotPolicy(policy.t, policy.keys, policy.held_at_start)
    policy.feed(prefix)
    return not any(token in r for r in policy.banned(prefix[-1]))


class SlotRelabeling(unittest.TestCase):
    def test_slot_chart_keeps_the_skeleton_and_is_legal(self):
        for seed in range(5):
            text = random_chart(seed)
            out, stats = slot_chart(text)
            a, _ = extract_skeleton(parse_osu(text))
            b, slots = extract_skeleton(parse_osu(out))
            self.assertEqual(a.fingerprint(), b.fingerprint())
            self.assertTrue(replay(b, slots).ok)
            self.assertGreater(stats["changed_columns"], 0)

    def test_slot_chart_does_not_depend_on_the_layout(self):
        base = slot_chart(random_chart(3))[0]
        mirror = slot_chart(random_chart(3, perm=list(range(KEYS))[::-1]))[0]
        shuffled = slot_chart(random_chart(3, perm=[3, 6, 0, 2, 5, 1, 4]))[0]
        self.assertEqual(base, mirror)
        self.assertEqual(base, shuffled)

    def test_every_head_takes_the_lowest_legal_column(self):
        sk, _ = extract_skeleton(parse_osu(random_chart(7)))
        slots = slot_assignment(sk)
        state = ArrangementState(sk)
        for ev in sk.events():
            if ev.kind == "head":
                self.assertEqual(slots[ev.note_id], min(state.legal_head_columns(ev.note_id)))
                state.apply(ev, slots[ev.note_id])
            else:
                state.apply(ev)


class SlotDecodingPolicy(unittest.TestCase):
    def test_the_policy_allows_every_token_of_every_slot_chart(self):
        """The decoding rule and the training-data rule agree, token by token."""
        tok = FakeTokens()
        for seed in range(5):
            sk, slots = extract_skeleton(parse_osu(slot_chart(random_chart(seed))[0]))
            ids = tok.encode(sk, slots)
            policy = SlotPolicy(tok.space, KEYS)
            for i in range(1, len(ids)):
                self.assertTrue(allowed(policy, ids[:i], ids[i], fresh=False), f"seed {seed}: token {i} ({ids[i]}) banned")

    def test_the_policy_rejects_layout_and_overlaps(self):
        tok = FakeTokens()
        T, S, C = tok.time.start, tok.snap.start, tok.col.start
        head = lambda t, c, kind: [T + t, S, C + c, tok.hs.start, tok.vol.start, kind]  # noqa: E731
        p = SlotPolicy(tok.space, KEYS)
        start = [tok.sos, *head(10, 0, tok.hold)]
        self.assertFalse(allowed(p, start + [T + 20, S], C + 2))    # a head must take the lowest free slot (1)
        self.assertTrue(allowed(p, start + [T + 20, S], C + 1))
        self.assertTrue(allowed(p, start + [T + 20, S], C + 0))     # slot 0 only to sustain or release its hold
        self.assertFalse(allowed(p, start + [T + 20, S, C + 0], tok.circle))
        self.assertFalse(allowed(p, start + [T + 20, S, C + 0], tok.hs.start))
        self.assertTrue(allowed(p, start + [T + 20, S, C + 0], tok.end))
        self.assertFalse(allowed(p, start + [T + 20, S, C + 1], tok.end))   # no release of a free slot
        self.assertFalse(allowed(p, start + [T + 10, S], C + 0))    # no zero-length hold
        chord = [tok.sos, *head(10, 0, tok.circle), T + 10, S]
        self.assertFalse(allowed(p, chord, C + 0))                  # the second chord head takes slot 1
        self.assertTrue(allowed(p, chord, C + 1))
        released = [tok.sos, *head(10, 0, tok.hold), T + 30, S, C + 0, tok.end, T + 30, S]
        self.assertFalse(allowed(p, released, C + 0))               # no head where a hold ends at this time
        self.assertTrue(allowed(p, released, C + 1))
        self.assertTrue(allowed(p, released + [C + 1, tok.hs.start, tok.vol.start, tok.circle, T + 40, S], C + 0))

    def test_holds_from_before_the_prompt_and_resets(self):
        tok = FakeTokens()
        T, S, C = tok.time.start, tok.snap.start, tok.col.start
        p = SlotPolicy(tok.space, KEYS, held_at_start={0, 1})
        self.assertTrue(allowed(p, [tok.sos, T + 5, S], C + 0))     # only as that hold's release
        self.assertFalse(allowed(p, [tok.sos, T + 5, S, C + 0], tok.hs.start))
        self.assertTrue(allowed(p, [tok.sos, T + 5, S], C + 2))     # the lowest free slot for a head
        self.assertFalse(allowed(p, [tok.sos, T + 5, S], C + 3))
        self.assertTrue(allowed(p, [tok.sos, T + 5, S, C + 1], tok.end))
        self.assertTrue(allowed(p, [tok.sos, T + 5], C + 1))        # a sustain group names a held slot

    def test_held_before_reads_upstream_events(self):
        class E:
            def __init__(self, type_, value=0):
                self.type, self.value = type_, value
        from enum import Enum
        ET = Enum("ET", "TIME_SHIFT MANIA_COLUMN HOLD_NOTE HOLD_NOTE_SUSTAIN HOLD_NOTE_END CIRCLE")
        ev = [E(ET.TIME_SHIFT), E(ET.MANIA_COLUMN, 2), E(ET.HOLD_NOTE), E(ET.MANIA_COLUMN, 3), E(ET.CIRCLE),
              E(ET.MANIA_COLUMN, 4), E(ET.HOLD_NOTE), E(ET.MANIA_COLUMN, 4), E(ET.HOLD_NOTE_END),
              E(ET.MANIA_COLUMN, 5), E(ET.HOLD_NOTE)]
        times = [0, 0, 0, 0, 0, 0, 0, 100, 100, 900, 900]
        self.assertEqual(held_before(ev, times, 500, ET), {2})
        self.assertEqual(held_before(ev, times, 50, ET), {2, 4})


class MakeSlotSplit(unittest.TestCase):
    def test_rewrites_charts_links_audio_and_keeps_metadata(self):
        tmp = Path(tempfile.mkdtemp(prefix="v33-slot-"))
        src = tmp / "split"
        (src / "data" / "set1").mkdir(parents=True)
        (src / "data" / "set1" / "a.osu").write_text(random_chart(1, perm=list(range(KEYS))[::-1]))
        (src / "data" / "set1" / "audio.mp3").write_bytes(b"not audio")
        (src / "metadata.parquet").write_bytes(b"PAR1 placeholder")
        (src / "manifest.json").write_text(json.dumps({"beatmaps": [
            {"BeatmapSetFolder": "set1", "BeatmapFile": "a.osu", "AudioFile": "audio.mp3"}]}))
        out = tmp / "slot"
        r = subprocess.run([sys.executable, str(HERE.parent / "data" / "make_slot_split.py"), str(src), str(out)],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((out / "data" / "set1" / "a.osu").read_text(), slot_chart(random_chart(1))[0])
        self.assertTrue((out / "data" / "set1" / "audio.mp3").is_symlink())
        self.assertEqual((out / "metadata.parquet").read_bytes(), b"PAR1 placeholder")
        self.assertEqual(json.loads((out / "slot_report.json").read_text())["summary"]["failures"], 0)


if __name__ == "__main__":
    unittest.main()
