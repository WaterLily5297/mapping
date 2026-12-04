"""Run the real upstream inference loop with the skeleton controller (offline).

Skipped unless ``MAPPERATORINATOR_DIR`` points at an upstream checkout whose Python
dependencies are importable by this interpreter. ``--tiny-random-model`` swaps V32
for a randomly initialised one-layer model of the same architecture and the real
tokenizer layout, so this verifies wiring (windows, logits processors, decoding,
export), never arrangement quality. No weights are downloaded.
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))

from skeleton import extract_skeleton, parse_osu, replay  # noqa: E402
from test_skeleton import hold, note, osu  # noqa: E402

MAI = os.environ.get("MAPPERATORINATOR_DIR")


def write_clicks(path: Path, seconds: int, rate: int = 22050) -> None:
    frames = bytearray()
    for i in range(seconds * rate):
        t = (i % (rate // 4)) / rate
        v = int(12000 * math.sin(2 * math.pi * 880 * t) * math.exp(-t * 60))
        frames += v.to_bytes(2, "little", signed=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(bytes(frames))


@unittest.skipUnless(MAI and Path(MAI, "inference.py").exists(), "set MAPPERATORINATOR_DIR to run")
class UpstreamWiring(unittest.TestCase):
    def run_case(self, lookback: str, lookahead: str) -> dict:
        tmp = Path(tempfile.mkdtemp(prefix="v33-wiring-"))
        objs = []
        for i, t in enumerate(range(500, 30000, 125)):
            objs.append(note(i % 7, 7, t))
            if i % 9 == 0:
                objs.append(note((i + 3) % 7, 7, t))
        objs += [hold(6, 7, 31000, 41000), note(0, 7, 31000), note(1, 7, 41000)]
        src = tmp / "chart.osu"
        src.write_text(osu(7, objs))
        write_clicks(tmp / "audio.wav", 44)
        cmd = [sys.executable, str(HERE.parent / "run" / "skeleton_arrange.py"), "--mai-dir", MAI,
               "--skeleton-osu", str(src), "--audio", str(tmp / "audio.wav"), "--out", str(tmp / "out"),
               "--seed", "1", "--tiny-random-model", "device=cpu", "precision=fp32",
               f"lookback={lookback}", f"lookahead={lookahead}"]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        report = json.loads((tmp / "out" / "report.json").read_text())
        self.assertEqual(report["status"], "complete", r.stdout[-2000:] + r.stderr[-4000:])
        arranged = parse_osu((tmp / "out" / "arranged.osu").read_text())
        sk_out, a_out = extract_skeleton(arranged)
        sk_in, _ = extract_skeleton(parse_osu(src.read_text()))
        self.assertEqual(sk_out.fingerprint(), sk_in.fingerprint())  # onsets, kinds, ends unchanged
        self.assertTrue(replay(sk_out, a_out).ok)
        self.assertGreaterEqual(report["controller"]["forced_columns"], 2)  # sustain + release
        return report

    def test_maniamap_window(self):
        self.run_case("0.2", "0.7")

    def test_upstream_default_window(self):
        self.run_case("0.5", "0.4")

    def test_stage1_generation_under_the_slot_policy(self):
        """Free generation through upstream's loop (scripted tiny model): the slot policy keeps it legal."""
        tmp = Path(tempfile.mkdtemp(prefix="v33-stage1-"))
        ref = tmp / "ref.osu"
        ref.write_text(osu(7, [note(0, 7, 1000)]))
        write_clicks(tmp / "audio.wav", 40)
        reports = {}
        for name, extra in (("policy", []), ("ablation", ["--no-slot-policy"])):
            cmd = [sys.executable, str(HERE.parent / "run" / "generate_skeleton.py"), "--mai-dir", MAI,
                   "--audio", str(tmp / "audio.wav"), "--keys", "7", "--out", str(tmp / name), "--seed", "1",
                   "--timing-reference", str(ref), "--tiny-random-model", *extra,
                   "device=cpu", "precision=fp32", "lookback=0.2", "lookahead=0.7"]
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
            reports[name] = json.loads((tmp / name / "report.json").read_text())
            self.assertEqual(reports[name]["status"], "complete", r.stdout[-2000:] + r.stderr[-4000:])
        rep = reports["policy"]
        self.assertGreater(rep["holds"], 0)
        self.assertTrue(rep["valid"], rep["replay"])
        self.assertEqual(rep["fallbacks"], 0)
        self.assertLess(rep["max_slot"], 7)
        self.assertGreater(rep["policy_stats"]["forced_release_only"], 0)
        self.assertEqual(reports["ablation"]["policy_stats"], {})


if __name__ == "__main__":
    unittest.main()
