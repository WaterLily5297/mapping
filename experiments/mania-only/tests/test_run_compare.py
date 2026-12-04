"""run_compare.py: chart counting, arm overrides, and (optionally) the four arms end to end.

    python -m unittest discover -s experiments/mania-only/tests -v

The end-to-end case is skipped unless ``MAPPERATORINATOR_DIR`` points at an upstream
checkout with mania-only-vocab.patch applied. It uses a random one-layer model offline,
so it checks wiring (the flag reaches decoding, arms run, output is reproducible),
never quality.
"""
from __future__ import annotations

import argparse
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
sys.path.insert(0, str(HERE.parent))

from run_compare import ARMS, chart_stats, overrides_for  # noqa: E402

MAI = os.environ.get("MAPPERATORINATOR_DIR")

OSU = """osu file format v14

[General]
Mode: 3

[TimingPoints]
1000,500,4,2,0,50,1,0
3000,-50,4,2,0,50,0,0

[HitObjects]
36,192,1000,1,0,0:0:0:0:
109,192,1500,128,0,2000:0:0:0:0:
256,192,1600,2,0,B|300:192,1,70
256,192,1700,12,0,2500
"""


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


class ChartStats(unittest.TestCase):
    def test_counts(self):
        s = chart_stats(OSU)
        self.assertEqual((s["objects"], s["notes"], s["holds"], s["non_mania_objects"]), (4, 1, 1, 2))
        self.assertEqual((s["timing_points"], s["uninherited_points"], s["first_bpm"]), (2, 1, 120.0))

    def test_chart_hash_ignores_metadata(self):
        a = chart_stats(OSU.replace("[General]", "[Metadata]\nTags:model=a\n\n[General]"))
        b = chart_stats(OSU.replace("[General]", "[Metadata]\nTags:model=b\n\n[General]"))
        self.assertEqual(a["chart_sha256"], b["chart_sha256"])
        self.assertNotEqual(a["chart_sha256"], chart_stats(OSU.replace("1000,1,0", "1001,1,0"))["chart_sha256"])


class Overrides(unittest.TestCase):
    def args(self, *hydra):
        return argparse.Namespace(audio="song.mp3", keys=7, stars=4.0, seed=3, hydra=list(hydra))

    def test_arms_differ_only_in_model_path_and_mask(self):
        out, mania = Path("/o"), Path("/w/gamemode=3")
        base = overrides_for("stock", self.args(), out, None)
        self.assertIn("gamemode=3", base)
        self.assertIn("seed=3", base)
        self.assertIn("use_server=false", base)
        self.assertFalse(any(o.startswith(("model_path=", "mania_only_vocab=")) for o in base))
        self.assertEqual(overrides_for("vocab", self.args(), out, None), base + ["mania_only_vocab=true"])
        self.assertEqual(overrides_for("weights", self.args(), out, mania), base + ['model_path="/w/gamemode=3"'])
        self.assertEqual(overrides_for("both", self.args(), out, mania),
                         base + ['model_path="/w/gamemode=3"', "mania_only_vocab=true"])

    def test_extra_overrides_come_last_and_weights_need_a_folder(self):
        self.assertEqual(overrides_for("stock", self.args("device=cuda"), Path("/o"), None)[-1], "device=cuda")
        with self.assertRaises(ValueError):
            overrides_for("weights", self.args(), Path("/o"), None)
        self.assertEqual(set(ARMS), {"stock", "vocab", "weights", "both"})


@unittest.skipUnless(MAI and Path(MAI, "inference.py").exists(), "set MAPPERATORINATOR_DIR to run")
class FourArmsEndToEnd(unittest.TestCase):
    def test_tiny_model_all_arms(self):
        tmp = Path(tempfile.mkdtemp(prefix="mania-only-"))
        write_clicks(tmp / "audio.wav", 20)
        sys.path.insert(0, str(HERE.parents[1] / "v33" / "tests"))
        from test_skeleton import note, osu  # a complete 7K .osu used as the timing reference
        (tmp / "ref.osu").write_text(osu(7, [note(0, 7, 1000)]))
        cmd = [sys.executable, str(HERE.parent / "run_compare.py"), "--mai-dir", MAI, "--audio", str(tmp / "audio.wav"),
               "--keys", "7", "--seed", "1", "--out", str(tmp / "out"), "--repeat", "2", "--tiny-random-model",
               "device=cpu", "precision=fp32", f"beatmap_path={json.dumps(str(tmp / 'ref.osu'))}",
               "in_context=[TIMING]", "output_type=[MAP]"]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        self.assertEqual(r.returncode, 0, r.stdout[-3000:] + r.stderr[-3000:])
        arms = json.loads((tmp / "out" / "summary.json").read_text())["arms"]
        for name, arm in arms.items():
            self.assertTrue(arm["identical_across_repeats"], name)
            run = arm["runs"][0]
            self.assertEqual(run["chart"]["non_mania_objects"], 0, name)
            if ARMS[name]["vocab"]:
                self.assertGreater(run["mask"]["decode_rows"], 0, name)
                self.assertGreater(run["mask"]["mean_masked_probability"], 0, name)
            else:
                self.assertEqual(run["mask"]["decode_rows"], 0, name)
        # the tiny model replaces loading, so the weights arm only changes model_path
        self.assertEqual(arms["stock"]["runs"][0]["chart"]["chart_sha256"],
                         arms["weights"]["runs"][0]["chart"]["chart_sha256"])


if __name__ == "__main__":
    unittest.main()
