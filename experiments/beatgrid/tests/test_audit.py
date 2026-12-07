"""The CPU audit command on synthetic fixtures: outputs, gate, exclusions and split rules."""
from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))

from synth import osu_text, random_chart, red, tap  # noqa: E402

spec = importlib.util.spec_from_file_location("beatgrid_audit", HERE.parent / "audit.py")
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class AuditCommand(unittest.TestCase):
    def test_synthetic_run_writes_outputs_and_passes_gate(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(audit.main(["--synthetic", "2", "--windows", "32,64", "--out", d]), 0)
            s = json.loads((Path(d) / "audit.json").read_text())
            self.assertTrue(s["meta"]["synthetic"])
            self.assertTrue(s["gate"]["passed"])
            self.assertEqual(sorted(s["per_keys"]), ["10", "4", "7"])
            for k in s["per_keys"].values():
                self.assertEqual(sorted(k["configs"]), ["24/exact", "24/zero", "48/zero"])
                exact = k["configs"]["24/exact"]
                self.assertEqual(exact["head_error_ms"]["nonzero"], 0)
                self.assertEqual(exact["charts_multiset_equal"], k["charts"])
                self.assertEqual(sorted(k["sections"]), ["32", "64"])
            sections = [json.loads(x) for x in (Path(d) / "sections.jsonl").read_text().splitlines()]
            self.assertTrue(all({"start_ms", "end_ms", "v32_tokens_estimate"} <= set(x) for x in sections))
            self.assertIn("Synthetic fixtures only", (Path(d) / "REPORT.md").read_text())

    def test_deterministic_outputs(self):
        outs = []
        for _ in range(2):
            with tempfile.TemporaryDirectory() as d:
                audit.main(["--synthetic", "1", "--windows", "32", "--out", d])
                outs.append([(Path(d) / f).read_text() for f in ("charts.jsonl", "sections.jsonl", "divergences.jsonl")])
        strip = lambda rows: [json.dumps({k: v for k, v in json.loads(r).items() if k != "resources"})  # noqa: E731
                              for r in rows[0].splitlines()]
        self.assertEqual(strip(outs[0]), strip(outs[1]))  # timings differ between runs, nothing else
        self.assertEqual(outs[0][1:], outs[1][1:])

    def test_exclusions_heldout_rule_and_key_scope(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "songs"
            for name, text in (("3 a - held", random_chart(4, 1)), ("4 b - train", random_chart(7, 2)),
                               ("6 c - no red", osu_text(4, [], [tap(4, 0, 0)])),
                               ("9 d - 18k", osu_text(18, [red(0, 500)], [tap(18, 0, 0)]))):
                (root / name).mkdir(parents=True)
                (root / name / "x.osu").write_text(text, encoding="utf-8", newline="")
            out = Path(d) / "out"
            self.assertEqual(audit.main(["--data-dir", str(root), "--heldout", "--windows", "32", "--out", str(out)]), 0)
            s = json.loads((out / "audit.json").read_text())
            self.assertEqual(s["inputs"], 3)  # set 4 is training data under set id % 3
            self.assertEqual(s["audited"], 1)
            self.assertEqual(s["excluded"], {"unsupported_timing": 1, "keys_out_of_scope": 1})

    def test_final_split_stays_sealed(self):
        with tempfile.TemporaryDirectory() as d, self.assertRaises(SystemExit):
            audit.main(["--charts-jsonl", str(Path(d) / "c.jsonl"), "--split", "final", "--out", d])


if __name__ == "__main__":
    unittest.main()
