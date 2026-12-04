"""Failure handling in eval/chart_metrics.py (standard library only, synthetic charts)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from test_skeleton import note, osu  # noqa: E402

METRICS = HERE.parent / "eval" / "chart_metrics.py"
K = 4
REF = [note(i % K, K, 500 * i) for i in range(10)]
HALF = [note(i % K, K, 500 * i) for i in range(0, 10, 2)]  # 5 of 10 onsets: F1 = 2/3


class ChartMetricsFailures(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.cases: list[str] = []

    def tearDown(self):
        self._tmp.cleanup()

    def chart(self, name: str, objs: list) -> str:
        (self.root / name).write_text(osu(K, objs))
        return name

    def case(self, song: str, candidates: dict, status: dict | None = None, reference: bool = True) -> None:
        c = {"song": song, "keys": K, "hands": None, "candidates": candidates,
             "reference": self.chart(f"{song}_ref.osu", REF) if reference else None}
        if status:
            c["status_by_candidate"] = status
        path = self.root / f"{song}.json"
        path.write_text(json.dumps(c))
        self.cases.append(str(path))

    def summary(self, *extra: str) -> dict:
        out = self.root / "metrics.json"
        subprocess.run([sys.executable, str(METRICS), *sum((["--case", c] for c in self.cases), []),
                        "--out", str(out), *extra], check=True, capture_output=True, text=True)
        return json.loads(out.read_text())["summary"]

    def test_failed_generation_cannot_raise_the_mean(self):
        # "flaky" is perfect on A and fails on B; "steady" is 2/3 on both
        for song in ("A", "B"):
            cands = {"steady/s1": self.chart(f"{song}_steady.osu", HALF),
                     "flaky/s1": self.chart("A_flaky.osu", REF) if song == "A" else "B_flaky_missing.osu"}
            self.case(song, cands)
        s = self.summary("--baseline", "steady")
        self.assertEqual((s["flaky"]["runs"], s["flaky"]["ok"], s["flaky"]["failed"]), (2, 1, 1))
        self.assertEqual(s["flaky"]["onset_f1"]["n"], 2)
        self.assertEqual(s["flaky"]["onset_f1"]["mean"], 0.5)
        self.assertLessEqual(s["flaky"]["onset_f1"]["mean"], s["steady"]["onset_f1"]["mean"])
        self.assertEqual(s["flaky"]["onset_f1_ok_only"]["mean"], 1.0)
        self.assertEqual(s["flaky"]["songs_without_ok"], 1)
        # the matched comparison uses only song A, where both methods have a chart
        cmp = s["flaky"]["vs_steady"]
        self.assertEqual(cmp["songs"], 1)
        self.assertAlmostEqual(cmp["onset_f1_ok_only"]["difference"]["mean"], 1 - 0.6667, places=3)

    def test_declared_not_run_stays_in_the_denominator(self):
        self.case("A", {"v32_raw/s1": "A_raw_missing.osu", "skel_raw_v32/s1": "A_skel_missing.osu"},
                  status={"v32_raw/s1": {"status": "failed", "reason": "exit 1"},
                          "skel_raw_v32/s1": {"status": "not_run", "reason": "no V32 raw chart"}})
        self.case("B", {"v32_raw/s1": self.chart("B_raw.osu", HALF), "skel_raw_v32/s1": self.chart("B_skel.osu", HALF)})
        s = self.summary()
        self.assertEqual((s["v32_raw"]["runs"], s["v32_raw"]["failed"], s["v32_raw"]["not_run"]), (2, 1, 0))
        self.assertEqual((s["skel_raw_v32"]["runs"], s["skel_raw_v32"]["failed"], s["skel_raw_v32"]["not_run"]), (2, 0, 1))
        self.assertEqual(s["skel_raw_v32"]["completion"], 0.5)
        self.assertEqual(s["skel_raw_v32"]["onset_f1"]["n"], 2)
        self.assertEqual(s["skel_raw_v32"]["vs_v32_raw"]["songs"], 1)

    def test_declared_failure_wins_over_a_leftover_file(self):
        self.case("A", {"m/s1": self.chart("A_stale.osu", REF)}, status={"m/s1": {"status": "failed", "reason": "exit 1"}})
        s = self.summary()
        self.assertEqual((s["m"]["ok"], s["m"]["failed"]), (0, 1))
        self.assertEqual(s["m"]["onset_f1"]["mean"], 0.0)

    def test_failures_without_a_reference_are_not_scored(self):
        self.case("A", {"m/s1": "missing.osu"}, reference=False)
        s = self.summary()
        self.assertEqual(s["m"]["failed"], 1)
        self.assertEqual(s["m"]["onset_f1"], {"n": 0})

    def test_unknown_status_is_an_error(self):
        self.case("A", {"m/s1": "x.osu"}, status={"m/s1": {"status": "skipped"}})
        with self.assertRaises(subprocess.CalledProcessError):
            self.summary()


if __name__ == "__main__":
    unittest.main()
