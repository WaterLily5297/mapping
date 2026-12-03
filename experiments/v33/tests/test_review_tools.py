"""Section list and blind review kit on synthetic charts (standard library only)."""
from __future__ import annotations

import csv
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from test_skeleton import hold, note, osu  # noqa: E402

EVAL = HERE.parent / "eval"


def make_gen(root: Path) -> Path:
    gen = root / "gen"
    (gen / "cases").mkdir(parents=True)
    human = [note(c % 4, 4, 1000 + 250 * i) for i, c in enumerate(range(40))] + [hold(3, 4, 12000, 13000)]
    raw = [note((c * 3) % 4, 4, 1000 + 250 * i) for i, c in enumerate(range(40))] + [hold(3, 4, 12000, 13000)]
    delivered = [note((c * 3) % 4, 4, 1000 + 250 * i) for i, c in enumerate(range(30))] + [hold(3, 4, 12000, 13000)]
    overlap = raw + [note(3, 4, 12500)]  # head inside an active hold: a violation
    files = {"human": human, "v32_raw": raw, "v32_delivered": delivered, "skel_raw_v32": human,
             "skel_raw_v32_noholdstate": overlap}
    paths = {}
    for name, objs in files.items():
        p = root / f"{name}.osu"
        p.write_text(osu(4, objs).replace("Creator:c", "Creator:maniamap-" + name), encoding="utf-8")
        paths[name] = str(p)
    (root / "audio.mp3").write_bytes(b"not real audio")
    case = {"song": "song-1", "keys": 4, "reference": paths["human"], "audio": str(root / "audio.mp3"),
            "candidates": {f"{m}/s1": paths[m] for m in files if m != "human"} | {"adapter_x/s1": str(root / "missing.osu")}}
    (gen / "cases" / "song-1.json").write_text(json.dumps(case), encoding="utf-8")
    return gen


class ReviewTools(unittest.TestCase):
    def test_sections_rank_changes_and_violations(self):
        root = Path(tempfile.mkdtemp(prefix="v33-sections-"))
        gen = make_gen(root)
        subprocess.run([sys.executable, str(EVAL / "sections.py"), "--gen", str(gen), "--window-ms", "2000", "--top", "50"], check=True,
                       capture_output=True)
        result = json.loads((gen / "sections.json").read_text())["song-1"][0]
        counts = {}
        for sec in result["sections"]:
            for k, v in sec["counts"].items():
                counts[k] = counts.get(k, 0) + v
        self.assertIn("violations:skel_raw_v32_noholdstate", counts)
        self.assertNotIn("violations:skel_raw_v32", counts)
        self.assertTrue(any(k.startswith("delivered_edits:v32_raw->v32_delivered") for k in counts))
        self.assertTrue(any(k.startswith("onset_misses:v32_delivered") for k in counts))
        self.assertIn("adapter_x", result["failed_candidates"])
        self.assertTrue((gen / "sections.md").read_text().startswith("# Sections to review"))

    def test_blind_kit_hides_methods_and_keeps_the_key_outside(self):
        root = Path(tempfile.mkdtemp(prefix="v33-blind-"))
        gen = make_gen(root)
        kit = root / "kit"
        subprocess.run([sys.executable, str(EVAL / "blind_review.py"), "--gen", str(gen), "--out", str(kit),
                        "--methods", "v32_raw,v32_delivered,skel_raw_v32,adapter_x", "--include-human", "--osz"],
                       check=True, capture_output=True)
        key = json.loads((root / "kit.key.json").read_text())
        song = key["songs"]["01"]
        self.assertEqual(sorted(song["charts"].values()), ["human", "skel_raw_v32", "v32_delivered", "v32_raw"])
        self.assertEqual(song["missing"], ["adapter_x"])  # failed generation is reported, not dropped silently
        for f in (kit / "songs" / "01").glob("*.osu"):
            text = f.read_text()
            self.assertNotIn("maniamap-", text)
            for method in ("v32", "skel", "human", "delivered"):
                self.assertNotIn(method, f.name)
            self.assertIn("AudioFilename: audio.mp3", text)
        self.assertFalse(any(p.name.endswith("key.json") for p in kit.rglob("*")))
        self.assertTrue((kit / "songs" / "01.osz").is_file())

        with open(kit / "ratings.csv", newline="") as f:
            rows = list(csv.DictReader(f))
        best = next(letter for letter, m in song["charts"].items() if m == "skel_raw_v32")
        for r in rows:
            r["music_fit_1to5"] = "5" if r["chart"] == best else "2"
            r["rank_within_song"] = "1" if r["chart"] == best else "3"
        filled = root / "filled.csv"
        with open(filled, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0]))
            w.writeheader()
            w.writerows(rows)
        out = subprocess.run([sys.executable, str(EVAL / "blind_review.py"), "--score", str(filled),
                              "--key", str(root / "kit.key.json")], check=True, capture_output=True, text=True)
        summary = json.loads(out.stdout)["summary"]
        self.assertEqual(summary["skel_raw_v32"]["music_fit_1to5"]["mean"], 5.0)
        self.assertEqual(summary["v32_raw"]["rank_within_song"]["mean"], 3.0)
        self.assertEqual(summary["v32_raw"]["patterns_1to5"], {"n": 0})


if __name__ == "__main__":
    unittest.main()
