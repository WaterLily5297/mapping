"""Corpus audit grouping and splitting on a small synthetic dataset.

Requires ffmpeg and numpy for the content-matching case (skipped otherwise). The
audio is generated noise and clicks; nothing here is real training data.
"""
from __future__ import annotations

import json
import math
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from test_skeleton import hold, note, osu  # noqa: E402

try:
    import numpy  # noqa: F401
    HAVE_NUMPY = True
except ImportError:
    HAVE_NUMPY = False


def write_audio(path: Path, seed: int, seconds: int = 30, rate: int = 22050) -> None:
    rng = random.Random(seed)
    clicks = sorted(rng.uniform(0.2, seconds - 0.2) for _ in range(seconds * 3))
    samples = [0.0] * (seconds * rate)
    for c in clicks:
        start = int(c * rate)
        f = rng.choice([440, 660, 990])
        for i in range(min(800, len(samples) - start)):
            samples[start + i] += 0.6 * math.sin(2 * math.pi * f * i / rate) * math.exp(-i / 200)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"".join(int(max(-1, min(1, s)) * 30000).to_bytes(2, "little", signed=True) for s in samples))


def chart_text(seed: int, title: str, set_id: int, keys: int = 4) -> str:
    rng = random.Random(seed)
    objs, t = [], 1000
    while t < 25000:
        objs.append(note(rng.randrange(keys), keys, t))
        t += rng.choice([100, 150, 200, 300])
    objs.append(hold(0, keys, 26000, 27000))
    text = osu(keys, objs).replace("Title:t", f"Title:{title}").replace("Artist:a", "Artist:artist")
    return text.replace("[Difficulty]", f"[Difficulty]\n", 1).replace("Version:v", f"Version:v\nBeatmapSetID:{set_id}")


@unittest.skipUnless(HAVE_NUMPY and shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs numpy, ffmpeg, ffprobe")
class AuditGrouping(unittest.TestCase):
    def test_groups_and_split(self):
        root = Path(tempfile.mkdtemp(prefix="v33-audit-"))
        ds = root / "ds"
        entries = []

        def add(set_id, folder, name, text, audio_src, audio_name, keys=4, source="original"):
            d = ds / "data" / folder
            d.mkdir(parents=True, exist_ok=True)
            (d / name).write_text(text)
            if not (d / audio_name).exists():
                shutil.copy(audio_src, d / audio_name)
            entries.append({"Id": len(entries) + 1, "BeatmapSetId": set_id, "BeatmapSetFolder": folder,
                            "BeatmapFile": name, "AudioFile": audio_name, "Keys": keys, "Source": source})

        base = root / "song0.wav"
        write_audio(base, 0)
        # the same recording, re-encoded and cut 2 s later, uploaded as another set with another title
        recut = root / "song0_recut.flac"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", "2", "-i", str(base), "-ar", "44100", str(recut)], check=True)
        add(1, "1 song0", "a.osu", chart_text(0, "Song Zero", 1), base, "audio.wav")
        add(1, "1 song0", "a7.osu", chart_text(0, "Song Zero", 1, 7), base, "audio.wav", 7, "convert 4K->7K")
        add(2, "2 renamed", "b.osu", chart_text(1, "Completely Different Name", 2), recut, "audio.flac")
        for k in range(3, 15):
            wav = root / f"song{k}.wav"
            write_audio(wav, k)
            add(k, f"{k} song{k}", f"s{k}.osu", chart_text(k, f"Song {k}", k), wav, "audio.wav")
        (ds / "manifest.json").write_text(json.dumps({"beatmaps": entries}))

        out = root / "out"
        r = subprocess.run([sys.executable, str(HERE.parent / "data" / "audit.py"), "--dataset", str(ds), "--out", str(out),
                            "--dev", "0.2", "--final", "0.2"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        audit = json.loads((out / "audit.json").read_text())
        rows = {json.loads(l)["osu"].split("/")[-1]: json.loads(l) for l in (out / "charts.jsonl").read_text().splitlines()}
        # the recut re-encode shares a component with the original despite another title, set and hash
        self.assertNotEqual(rows["a.osu"]["audio_sha256"], rows["b.osu"]["audio_sha256"])
        self.assertEqual(rows["a.osu"]["component"], rows["b.osu"]["component"])
        self.assertGreaterEqual(audit["relations_joined"].get("same_audio_content", 0), 1, audit["relations_joined"])
        # unrelated recordings stay apart
        self.assertNotEqual(rows["s3.osu"]["component"], rows["s4.osu"]["component"])
        # derived copies are excluded, never used as targets
        self.assertTrue(any("derived copy" in e for e in rows["a7.osu"]["exclude"]))
        # a component never spans two splits, and dev/final are non-empty
        by_comp = {}
        for row in rows.values():
            by_comp.setdefault(row["component"], set()).add(row["split"])
        self.assertTrue(all(len(s) == 1 for s in by_comp.values()))
        self.assertGreater(audit["splits_admitted"].get("dev", 0), 0)
        self.assertGreater(audit["splits_admitted"].get("final", 0), 0)
        for name in ("train", "dev", "final"):
            m = json.loads((out / "splits" / name / "manifest.json").read_text())
            for b in m["beatmaps"]:
                self.assertTrue((out / "splits" / name / "data" / b["BeatmapSetFolder"] / b["BeatmapFile"]).exists())


if __name__ == "__main__":
    unittest.main()
