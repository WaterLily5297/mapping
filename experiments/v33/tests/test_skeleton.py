"""Skeleton extraction, label leakage, LN state and replay of legitimate hard patterns.

Standard library only. Charts here are small synthetic fixtures written for the
tests; they are not training data and say nothing about chart quality.
"""
from __future__ import annotations

import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import (  # noqa: E402
    ArrangementState, Chart, ChartFormatError, HitObject, IllegalPlacement, StateConfig,
    canonical_assignment, column_of, extract_skeleton, parse_osu, reconstruct, replace_hitobjects,
    replay, snapping_of, uninherited_points, x_of,
)


def osu(keys: int, objects: list[str], extra_general: str = "") -> str:
    return "\n".join([
        "osu file format v14", "", "[General]", "AudioFilename: audio.mp3", "Mode: 3", extra_general, "",
        "[Metadata]", "Title:t", "Artist:a", "Creator:c", "Version:v", "",
        "[Difficulty]", "HPDrainRate:8", f"CircleSize:{keys}", "OverallDifficulty:8", "ApproachRate:5",
        "SliderMultiplier:1.4", "SliderTickRate:1", "",
        "[TimingPoints]", "0,500,4,2,0,50,1,0", "", "[HitObjects]", *objects, "",
    ])


def note(col: int, keys: int, t: int, x_jitter: int = 0) -> str:
    return f"{x_of(col, keys) + x_jitter},192,{t},1,0,0:0:0:0:"


def hold(col: int, keys: int, t: int, end: int) -> str:
    return f"{x_of(col, keys)},192,{t},128,0,{end}:0:0:0:0:"


def chart_objects(chart: Chart) -> list[tuple]:
    return sorted((o.time, o.column, o.end) for o in chart.objects)


HARD_4K = [
    # chordjack and jumpjack: same columns on consecutive beats are legal
    *(note(c, 4, 1000, 0) for c in (0, 1, 2)), *(note(c, 4, 1100, 0) for c in (0, 1, 2)),
    *(note(c, 4, 1200, 0) for c in (1, 2, 3)),
    # minijack / fast jack
    note(0, 4, 1300), note(0, 4, 1340), note(0, 4, 1380),
    # LN with notes in other columns, then a tap in the released column 1 ms later
    hold(3, 4, 1500, 2000), note(0, 4, 1600), note(1, 4, 1700), note(2, 4, 1800), note(3, 4, 2001),
    # inverse-like dense LN: three holds overlapping, a one-hand trill underneath
    hold(0, 4, 2100, 2600), hold(1, 4, 2150, 2550), note(2, 4, 2200), note(3, 4, 2250), note(2, 4, 2300), note(3, 4, 2350),
    # release and new head at the same time in different columns
    hold(2, 4, 2700, 2900), note(2, 4, 3000), hold(3, 4, 2900, 3100),
    # full 4-note chord of holds of equal length (interchangeable)
    *(hold(c, 4, 3200, 3400) for c in range(4)),
]


class ParseAndSkeleton(unittest.TestCase):
    def test_parse_rejects_non_mania(self):
        with self.assertRaises(ChartFormatError):
            parse_osu(osu(4, [note(0, 4, 0)]).replace("Mode: 3", "Mode: 0"))

    def test_column_mapping_matches_upstream_rule(self):
        for keys in range(1, 19):
            for col in range(keys):
                self.assertEqual(column_of(x_of(col, keys), keys), col)

    def test_round_trip_is_exact(self):
        chart = parse_osu(osu(4, HARD_4K))
        sk, assignment = extract_skeleton(chart)
        rebuilt = reconstruct(sk, assignment)
        self.assertEqual(sorted((o.time, o.column, o.end) for o in rebuilt), chart_objects(chart))
        text = replace_hitobjects(osu(4, HARD_4K), rebuilt, 4)
        self.assertEqual(chart_objects(parse_osu(text)), chart_objects(chart))

    def test_release_precedes_head_at_equal_time(self):
        sk, _ = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 100), note(1, 4, 100)])))
        kinds = [(e.time, e.kind) for e in sk.events()]
        self.assertEqual(kinds, [(0, "head"), (100, "release"), (100, "head")])

    def test_sustain_events_follow_upstream_interval(self):
        sk, _ = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 20000)])))
        sustains = [e.time for e in sk.events(sustain_interval=8000) if e.kind == "sustain"]
        self.assertEqual(sustains, [8000, 16000])
        sk2, _ = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 8005)])))
        self.assertEqual([e for e in sk2.events(8000) if e.kind == "sustain"], [])


class Snapping(unittest.TestCase):
    def test_upstream_snapping_rule(self):
        points = uninherited_points(osu(4, []))  # 120 BPM from 0 ms
        self.assertEqual(points, [(0.0, 500.0)])
        self.assertEqual([snapping_of(t, points) for t in (1000, 1250, 1125, 1167, 1062, 1031, 1007)],
                         [1, 2, 4, 3, 8, 16, 0])

    def test_invalid_hold_can_be_reported(self):
        text = osu(4, ["64,192,100,128,0,100:0:0:0:0:", note(1, 4, 200)])
        with self.assertRaises(ChartFormatError):
            parse_osu(text)
        chart = parse_osu(text, invalid="report")
        self.assertEqual(len(chart.objects), 1)
        self.assertEqual(chart.metadata["invalid_objects"][0]["reason"], "nonpositive_hold")


class LabelLeakage(unittest.TestCase):
    """The skeleton must not change when only the target columns change."""

    def setUp(self):
        self.base = parse_osu(osu(4, HARD_4K))
        self.skeleton, self.assignment = extract_skeleton(self.base)

    def variant(self, mapping) -> Chart:
        objs = tuple(HitObject(o.time, mapping(o), o.end, o.index) for o in self.base.objects)
        return Chart(self.base.keys, objs)

    def test_mirror_keeps_skeleton(self):
        mirrored = self.variant(lambda o: 3 - o.column)
        sk, assignment = extract_skeleton(mirrored)
        self.assertEqual(sk, self.skeleton)
        self.assertEqual(sk.fingerprint(), self.skeleton.fingerprint())
        self.assertNotEqual(assignment, self.assignment)

    def test_file_order_and_x_jitter_do_not_leak(self):
        lines = list(HARD_4K)
        random.Random(1).shuffle(lines)
        jittered = [l.replace(f"{x_of(1, 4)},", f"{x_of(1, 4) + 7},", 1) for l in lines]
        sk, _ = extract_skeleton(parse_osu(osu(4, jittered)))
        self.assertEqual(sk.fingerprint(), self.skeleton.fingerprint())

    def test_random_column_targets_keep_skeleton(self):
        rng = random.Random(7)
        for _ in range(20):
            perm = list(range(4))
            rng.shuffle(perm)
            sk, _ = extract_skeleton(self.variant(lambda o: perm[o.column]))
            self.assertEqual(sk.fingerprint(), self.skeleton.fingerprint())

    def test_skeleton_json_has_no_column_field(self):
        data = self.skeleton.to_json()
        self.assertEqual(set(data), {"keys", "layout", "notes"})
        for row in data["notes"]:
            self.assertEqual(len(row), 4)  # id, time, kind, end

    def test_interchangeable_targets_are_canonical(self):
        chord = parse_osu(osu(4, [hold(3, 4, 0, 200), hold(0, 4, 0, 200), hold(2, 4, 0, 200)]))
        sk, a = extract_skeleton(chord)
        self.assertEqual([a[n.id] for n in sk.notes], [0, 2, 3])
        self.assertEqual(canonical_assignment(sk, {0: 3, 1: 0, 2: 2}), {0: 0, 1: 2, 2: 3})


class StateMachine(unittest.TestCase):
    def test_human_hard_patterns_replay_without_violation(self):
        sk, a = extract_skeleton(parse_osu(osu(4, HARD_4K)))
        report = replay(sk, a)
        self.assertTrue(report.ok, report.violations)

    def test_7k_and_10k_hard_patterns_replay(self):
        for keys in (7, 10):
            objs = []
            for i in range(32):
                t = 1000 + i * 60
                objs += [note((i * 3) % keys, keys, t), note((i * 3 + 1) % keys, keys, t)]
            objs.append(hold(keys - 1, keys, 5000, 6000))
            objs += [note(c, keys, 5500) for c in range(keys - 1)]  # full hand chord under a hold
            sk, a = extract_skeleton(parse_osu(osu(keys, objs)))
            self.assertTrue(replay(sk, a).ok)

    def test_head_inside_hold_is_illegal_and_reported(self):
        sk, a = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 500), note(0, 4, 200)])))
        report = replay(sk, a)
        self.assertEqual([v["reason"] for v in report.violations], ["held_column"])

    def test_hold_state_ablation_allows_overlap_but_validity_check_still_reports_it(self):
        sk, _ = extract_skeleton(parse_osu(osu(2, [hold(0, 2, 0, 500), note(0, 2, 200), note(1, 2, 300)])))
        st = ArrangementState(sk, StateConfig(track_holds=False))
        assignment = {}
        for ev in sk.events():
            if ev.kind == "head":
                self.assertEqual(st.legal_head_columns(ev.note_id), [0, 1])  # held column 0 stays open
                assignment[ev.note_id] = st.apply(ev, 0)
            else:
                st.apply(ev)
        self.assertIn("held_column", [v["reason"] for v in replay(sk, assignment).violations])
        strict = ArrangementState(sk)
        head = sk.events()[0]
        strict.apply(head, 0)
        self.assertEqual(strict.legal_head_columns(sk.events()[1].note_id), [1])

    def test_head_exactly_at_release_follows_config(self):
        sk, a = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 500), note(0, 4, 500)])))
        self.assertFalse(replay(sk, a).ok)
        self.assertTrue(replay(sk, a, StateConfig(release_gap_ms=-1)).ok)

    def test_duplicate_column_in_chord_is_reported(self):
        chart = Chart(4, (HitObject(0, 1, None, 0), HitObject(0, 1, None, 1)))
        sk, a = extract_skeleton(chart)
        self.assertEqual(replay(sk, a).violations[0]["reason"], "chord_duplicate")

    def test_release_column_is_forced_and_frees_column(self):
        sk, _ = extract_skeleton(parse_osu(osu(4, [hold(0, 4, 0, 100), note(1, 4, 100), note(0, 4, 101)])))
        st = ArrangementState(sk)
        head, release, at_release, after = sk.events()
        st.apply(head, 2)
        with self.assertRaises(IllegalPlacement):
            st.apply(release, 1)  # a release cannot move to another column
        self.assertEqual(st.apply(release), 2)
        self.assertNotIn(2, st.legal_head_columns(at_release.note_id))  # same ms as the release
        st.apply(at_release, 0)
        self.assertIn(2, st.legal_head_columns(after.note_id))

    def test_chord_lookahead_prevents_dead_ends(self):
        # three interchangeable notes in 4K: the first may not take column 2 or 3
        sk, _ = extract_skeleton(parse_osu(osu(4, [note(c, 4, 0) for c in (0, 1, 2)])))
        st = ArrangementState(sk)
        self.assertEqual(st.legal_head_columns(0), [0, 1])
        st.place_head(0, 1)
        self.assertEqual(st.legal_head_columns(1), [2])

    def test_impossible_chord_yields_empty_legal_set(self):
        objs = [hold(c, 4, 0, 1000) for c in range(3)] + [note(c, 4, 500) for c in (0, 3)]
        chart = Chart(4, tuple(HitObject(o.time, o.column, o.end, i) for i, o in enumerate(parse_osu(osu(4, objs)).objects)))
        sk, _ = extract_skeleton(chart)
        st = ArrangementState(sk)
        for ev in sk.events():
            if ev.kind == "head" and sk.notes[ev.note_id].end is not None:
                st.apply(ev, st.legal_head_columns(ev.note_id)[0])
        heads_at_500 = [n.id for n in sk.notes if n.time == 500]
        self.assertEqual(st.legal_head_columns(heads_at_500[0]), [])

    def test_jacks_and_one_hand_load_are_not_rejected(self):
        objs = [note(0, 4, t) for t in range(0, 1000, 30)] + [note(1, 4, t) for t in range(15, 1000, 30)]
        sk, a = extract_skeleton(parse_osu(osu(4, objs)))
        self.assertTrue(replay(sk, a).ok)


if __name__ == "__main__":
    unittest.main()
