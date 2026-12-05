"""Hold state machine, legality, region edits and fixed-skeleton checks.

Compares the new transitions with the existing V33 replay code
(``experiments/v33/lib/skeleton.py``). Standard library only; synthetic fixtures.
"""
from __future__ import annotations

import random
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))

import gridcodec as G  # noqa: E402
import holds as H  # noqa: E402
from skeleton import ArrangementState, extract_skeleton, parse_osu, replay  # noqa: E402  (V33)
from synth import ln, osu_text, random_chart, red, tap  # noqa: E402


def ev(items):
    return G.canonical_events([(t, lane, rel, None) for t, lane, rel in items])


class Legality(unittest.TestCase):
    def test_reasons(self):
        cases = {
            "duplicate_attack": [(0, 1, None), (0, 1, None)],
            "overlap_hold": [(0, 1, 500), (250, 1, None)],
            "reattack_at_release": [(0, 1, 500), (500, 1, None)],
            "invalid_lane": [(0, 4, None)],
            "nonpositive_ln": [(10, 0, 10)],
        }
        for reason, items in cases.items():
            with self.subTest(reason=reason):
                self.assertEqual([v.reason for v in H.validate(4, ev(items))], [reason])
        self.assertEqual(H.validate(4, ev([(0, 1, 500), (501, 1, None), (500, 2, None)])), [])

    def test_matches_v33_replay_on_random_charts(self):
        rng = random.Random(5)
        for keys in (4, 7, 10):
            for seed in range(6):
                c = G.parse_exact(random_chart(keys, seed, ln_share=0.5))
                items = [(e.time, e.lane, e.release) for e in c.events]
                # inject a few heads into random lanes: some land inside holds or on releases
                for _ in range(8):
                    t, lane, rel = rng.choice(items)
                    if rel is not None and rng.random() < 0.5:
                        items.append((rel, lane, None))
                    else:
                        items.append((t + rng.randint(1, 60), rng.randrange(keys), None))
                events = ev(items)
                mine = [v for v in H.validate(keys, events) if v.reason in ("overlap_hold", "reattack_at_release", "duplicate_attack")]
                objs = [tap(keys, e.lane, e.time) if e.release is None else ln(keys, e.lane, e.time, e.release) for e in events]
                v33 = parse_osu(osu_text(keys, [red(0, 500)], objs))
                sk, assignment = extract_skeleton(v33)
                rep = replay(sk, assignment)
                with self.subTest(keys=keys, seed=seed):
                    self.assertEqual(len(mine), len(rep.violations))

    def test_same_ms_policy_matches_v33_state(self):
        sk, a = extract_skeleton(parse_osu(osu_text(4, [red(0, 500)], [ln(4, 1, 0, 500), tap(4, 1, 500)])))
        self.assertEqual([v["reason"] for v in replay(sk, a).violations], ["held_column"])
        self.assertEqual([v.reason for v in H.validate(4, ev([(0, 1, 500), (500, 1, None)]))], ["reattack_at_release"])


class Windows(unittest.TestCase):
    def test_incoming_and_outgoing_state(self):
        events = ev([(0, 0, 1000), (200, 1, None), (900, 2, 1100), (1000, 0, None)])
        inc, inside, out = H.window_events(events, 500, 1000)
        self.assertEqual(inc.lanes(), {0})
        self.assertEqual([e.time for e in inside], [900])
        self.assertEqual(out.lanes(), {0, 2})  # lane 0 releases exactly at 1000: still incoming there
        self.assertEqual(H.state_at(events, 1001).lanes(), {2})


class RegionEdit(unittest.TestCase):
    base = [(0, 0, 1500), (250, 1, None), (500, 2, None), (750, 3, 1250), (1000, 1, None), (2000, 2, None)]

    def test_outside_events_are_preserved_exactly(self):
        events = ev(self.base)
        res = H.region_edit(4, events, 500, 1000, [G.Event(-1, 500, 1, None), G.Event(-1, 750, 2, 900)])
        self.assertTrue(res.ok, res.reasons)
        outside = [e.key() for e in events if not 500 <= e.time < 1000]
        self.assertTrue(set(outside) <= {e.key() for e in res.events})
        self.assertEqual(len(res.events), len(outside) + 2)

    def test_locked_hold_crossing_the_boundary_rejects_conflicts(self):
        events = ev(self.base)
        res = H.region_edit(4, events, 500, 1000, [G.Event(-1, 600, 0, None)])  # lane 0 held until 1500
        self.assertFalse(res.ok)
        self.assertEqual(res.reasons[0]["reason"], "overlap_hold")
        res = H.region_edit(4, events, 500, 1000, [G.Event(-1, 900, 1, 1000)])  # releases at the next head
        self.assertFalse(res.ok)
        self.assertEqual(res.reasons[0]["reason"], "reattack_at_release")
        res = H.region_edit(4, events, 500, 1000, [G.Event(-1, 1000, 1, None)])
        self.assertEqual(res.reasons[0]["reason"], "head_outside_region")


class FixedSkeleton(unittest.TestCase):
    def test_infeasible_onset_matches_v33_empty_legal_set(self):
        skel = [(0, 1000), (100, None), (100, None), (100, None), (100, None)]  # 4 heads, 1 lane held
        problems = H.infeasible_onsets(4, skel)
        self.assertEqual(problems[0]["reason"], "chord_exceeds_free_lanes")
        objs = [ln(4, 0, 0, 1000)] + [tap(4, lane, 100) for lane in range(4)]
        sk, _ = extract_skeleton(parse_osu(osu_text(4, [red(0, 500)], objs)))
        state = ArrangementState(sk)
        state.place_head(0, 0)
        self.assertEqual(state.legal_head_columns(1), [])
        self.assertEqual(H.infeasible_onsets(4, skel[:4]), [])

    def test_check_keeps_cardinality_times_and_lengths(self):
        skel = ev([(0, 0, 500), (0, 1, None), (250, 2, None)])
        good = ev([(0, 3, 500), (0, 2, None), (250, 0, None)])
        self.assertEqual(H.check_fixed_skeleton(4, skel, good), [])
        dropped = ev([(0, 3, 500), (250, 0, None)])
        self.assertEqual(H.check_fixed_skeleton(4, skel, dropped)[0]["reason"], "skeleton_changed")
        shorter = ev([(0, 3, 400), (0, 2, None), (250, 0, None)])
        self.assertEqual(H.check_fixed_skeleton(4, skel, shorter)[0]["reason"], "skeleton_changed")

    def test_lane_free_inputs_do_not_see_target_lanes(self):
        c = G.parse_exact(random_chart(7, 3))
        g = G.encode(c, 24)
        rng = random.Random(1)
        shuffled = tuple(G.Event(e.id, e.time, rng.randrange(7), e.release, e.src) for e in c.events)
        c2 = G.ExactChart(c.keys, c.text, c.segments, c.timing_error, c.timing_notes, shuffled, c.lines)
        self.assertEqual(G.skeleton_rows(g), G.skeleton_rows(G.encode(c2, 24)))

    def test_7k_mirror_keeps_centre_lane(self):
        events = ev([(0, 3, None), (0, 0, 400), (100, 6, None)])
        m = G.mirror(events, 7)
        self.assertEqual([e.lane for e in m], [6, 3, 0])
        self.assertEqual(G.mirror(m, 7), events)
        self.assertEqual(H.validate(7, m), [])


if __name__ == "__main__":
    unittest.main()
