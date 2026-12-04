"""Every planned song x seed x method stays in diagnostic_set.py's output (standard library only).

The runner is replaced by a stub that writes synthetic charts and reports, so no model,
audio, npx or GPU is needed. One V32 raw run fails, one skeleton run reports a failure
and one Stage 1 run fails; the dependent methods must appear as ``not_run`` and the
metrics must keep them in their counts.
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "run"))

import diagnostic_set  # noqa: E402
from test_skeleton import note, osu  # noqa: E402

K = 4
CHART = osu(K, [note(i % K, K, 500 * i) for i in range(8)])
SONGS, SEEDS = ("A", "B"), (1, 2)
FAIL_RAW = ("A", 1)          # V32 raw fails: delivered and every skel_raw_* are not run
FAIL_SKEL = ("B", 2)         # skel_human_v32 reports a failure
FAIL_STAGE1 = ("A", 2)       # Stage 1 fails: skel_slot_v32 and v33_slot_arr are not run


def fake_run(cmd: list[str], cwd: Path, log: Path) -> tuple[int, float]:
    """Writes what each runner would write; song and seed come from the output path."""
    log.write_text("stub\n")  # the real run() always opens its log
    d = log.parent
    joined = " ".join(map(str, cmd))
    if "deliver.ts" in joined:
        log.with_suffix(".osu").write_text(CHART)
        return 0, 0.0
    song, seed = d.parent.name, int(d.name[1:])
    if "inference.py" in cmd:  # V32 raw or adapter
        if d.parts[-3] == "raw" and (song, seed) == FAIL_RAW:
            return 1, 0.0
        (d / "out.osu").write_text(CHART)
        return 0, 0.0
    if "generate_skeleton.py" in joined:
        ok = (song, seed) != FAIL_STAGE1
        (d / "stage1.osu").write_text(CHART)  # written even on failure, as the real script does
        (d / "report.json").write_text(json.dumps({"status": "complete" if ok else "failed",
                                                   "failures": [] if ok else [{"kind": "empty_output"}]}))
        return (0 if ok else 1), 0.0
    ok = not (d.parts[-3] == "skel_human_v32" and (song, seed) == FAIL_SKEL)
    if ok:
        (d / "arranged.osu").write_text(CHART)
    (d / "report.json").write_text(json.dumps({"status": "complete" if ok else "failed",
                                               "failures": [] if ok else [{"kind": "empty_legal_set"}]}))
    return (0 if ok else 1), 0.0


class DiagnosticAccounting(unittest.TestCase):
    def test_planned_runs_stay_in_the_denominator(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for s in SONGS:
                (root / f"{s}.osu").write_text(CHART)
            cfg = {"mai_dir": str(root), "base": None, "seeds": list(SEEDS),
                   "adapters": {"lora": "adapter-dir"}, "arrangers": {"arr": "arr.pt"}, "stage1": {"slot": None},
                   "songs": [{"id": s, "audio": f"{s}.ogg", "keys": K, "human": f"{s}.osu"} for s in SONGS]}
            (root / "diag.json").write_text(json.dumps(cfg))
            argv = ["diagnostic_set.py", "--config", str(root / "diag.json"), "--out", str(root / "gen")]
            with mock.patch.object(diagnostic_set, "run", side_effect=fake_run), mock.patch.object(sys, "argv", argv):
                diagnostic_set.main()

            cases = {s: json.loads((root / "gen" / "cases" / f"{s}.json").read_text()) for s in SONGS}
            methods = ["v32_raw", "v32_delivered", "adapter_lora", "skel_human_v32", "skel_raw_v32",
                       "skel_raw_v32_noholdstate", "skel_raw_lora", "skel_human_arr", "skel_raw_arr",
                       "skel_slot_v32", "v33_slot_arr"]
            for m in methods:
                for s in SONGS:
                    for seed in SEEDS:
                        self.assertIn(f"{m}/s{seed}", cases[s]["candidates"], f"{m} {s} s{seed} dropped")

            status = {s: c.get("status_by_candidate", {}) for s, c in cases.items()}
            self.assertEqual(status["A"]["v32_raw/s1"], {"status": "failed", "reason": "exit 1"})
            for m in ("v32_delivered", "skel_raw_v32", "skel_raw_v32_noholdstate", "skel_raw_lora", "skel_raw_arr"):
                self.assertEqual(status["A"][f"{m}/s1"], {"status": "not_run", "reason": "no V32 raw chart"})
            self.assertEqual(status["B"]["skel_human_v32/s2"]["status"], "failed")
            self.assertIn("empty_legal_set", status["B"]["skel_human_v32/s2"]["reason"])
            for m in ("skel_slot_v32", "v33_slot_arr"):
                self.assertEqual(status["A"][f"{m}/s2"]["status"], "not_run")
            self.assertEqual(sum(len(v) for v in status.values()), 1 + 5 + 1 + 2)

            summary = json.loads((root / "gen" / "metrics.json").read_text())["summary"]
            for m in methods:
                self.assertEqual(summary[m]["runs"], len(SONGS) * len(SEEDS), m)
            self.assertEqual((summary["v32_raw"]["failed"], summary["v32_raw"]["not_run"]), (1, 0))
            self.assertEqual((summary["skel_raw_v32"]["failed"], summary["skel_raw_v32"]["not_run"]), (0, 1))
            self.assertEqual((summary["skel_human_v32"]["failed"], summary["skel_human_v32"]["ok"]), (1, 3))
            self.assertEqual(summary["v33_slot_arr"]["not_run"], 1)

            runs = [json.loads(line) for line in (root / "gen" / "runs.jsonl").read_text().splitlines()]
            self.assertEqual(sum(r.get("status") == "not_run" for r in runs), 5 + 2)

            # resuming does not retry the failed raw run (that would hide the failure)
            calls = []
            with mock.patch.object(diagnostic_set, "run", side_effect=lambda *x: calls.append(x) or fake_run(*x)), \
                    mock.patch.object(sys, "argv", argv):
                diagnostic_set.main()
            self.assertFalse([c for c in calls if "inference.py" in c[0]], "a finished or failed generation was re-run")
            again = json.loads((root / "gen" / "cases" / "A.json").read_text())["status_by_candidate"]
            self.assertEqual(again["v32_raw/s1"]["status"], "failed")
            self.assertEqual(again["skel_raw_v32/s1"]["status"], "not_run")


if __name__ == "__main__":
    unittest.main()
