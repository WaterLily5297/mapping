"""Loading the pinned V32 snapshot from a local folder (no weights, no network).

``checkpoint_dir`` and ``verify`` are tested with the standard library. When
``MAPPERATORINATOR_DIR`` is set and Transformers imports, a child process also checks
upstream's own resolution: the snapshot root yields ``subfolder=None`` (which
Transformers rejects), the resolved folder yields a usable one.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))
sys.path.insert(0, str(HERE.parent / "run"))

import diagnostic_set  # noqa: E402
import pinned_base  # noqa: E402

MAI = os.environ.get("MAPPERATORINATOR_DIR")


def snapshot(root: Path) -> Path:
    """A fake Hub snapshot: gamemode=3 checkpoint + root files + manifest, like pinned_base.py writes."""
    sub = root / "gamemode=3"
    sub.mkdir(parents=True)
    (sub / "tokenizer.json").write_text("{}")
    (sub / "config.json").write_text('{"model_type": "x"}')
    (sub / "model.safetensors").write_bytes(b"weights")
    (root / "README.md").write_text("root file")
    info = {"repository": "r", "revision": "abc", "gamemode": 3, **pinned_base.describe(root, 3)}
    (root / "base_manifest.json").write_text(json.dumps(info))
    return sub


class CheckpointDir(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "base"
        self.sub = snapshot(self.root)

    def tearDown(self):
        self._tmp.cleanup()

    def test_snapshot_root_resolves_to_the_gamemode_folder(self):
        self.assertEqual(pinned_base.checkpoint_dir(self.root), str(self.sub.resolve()))
        self.assertEqual(pinned_base.checkpoint_dir(str(self.root)), str(self.sub.resolve()))
        self.assertEqual(pinned_base.checkpoint_dir(self.sub), str(self.sub.resolve()))

    def test_flat_folder_and_repo_id_are_unchanged(self):
        flat = Path(self._tmp.name) / "flat"
        flat.mkdir()
        self.assertEqual(pinned_base.checkpoint_dir(flat), str(flat.resolve()))
        self.assertEqual(pinned_base.checkpoint_dir("OliBomby/Mapperatorinator-v32"), "OliBomby/Mapperatorinator-v32")
        self.assertIsNone(pinned_base.checkpoint_dir(None))

    def test_generation_uses_the_resolved_folder(self):
        args = diagnostic_set.build_args({"audio": "a.ogg", "keys": 4}, {"lookback": 0.2, "lookahead": 0.7,
                                         "temperature": 0.78, "top_p": 0.85}, 1, Path("out"), str(self.root), None, None)
        self.assertIn(f"model_path={json.dumps(str(self.sub.resolve()))}", args)

    def test_verify_matches_the_manifest(self):
        v = pinned_base.verify(self.root)
        self.assertTrue(v["matches_manifest"])
        self.assertEqual(v["checkpoint_dir"], str(self.sub.resolve()))
        self.assertEqual(set(v["files"]), {"gamemode=3/config.json", "gamemode=3/model.safetensors",
                                           "gamemode=3/tokenizer.json"})
        self.assertEqual(v["revision"], "abc")

    def test_verify_rejects_changed_weights(self):
        (self.sub / "model.safetensors").write_bytes(b"other weights")
        with self.assertRaises(SystemExit) as e:
            pinned_base.verify(self.root)
        self.assertIn("gamemode=3/model.safetensors", str(e.exception))

    def test_verify_without_manifest_records_hashes(self):
        (self.root / "base_manifest.json").unlink()
        v = pinned_base.verify(self.root)
        self.assertIsNone(v["matches_manifest"])
        self.assertIn("gamemode=3/model.safetensors", v["files"])


CHILD = r"""
import json, sys, tempfile
from pathlib import Path
mai, lib = sys.argv[1:3]
sys.path[:0] = [lib, mai]
import pinned_base
from osuT5.osuT5.utils.model_utils import get_model_checkpoint_subfolder, resolve_model_checkpoint_path
from transformers import BertConfig, BertModel
root = Path(tempfile.mkdtemp()) / "base"
BertModel(BertConfig(hidden_size=8, num_hidden_layers=1, num_attention_heads=1, intermediate_size=8,
                     vocab_size=10)).save_pretrained(root / "gamemode=3")
out = {}
for name, p in (("root", str(root)), ("resolved", pinned_base.checkpoint_dir(root))):
    path, sub = resolve_model_checkpoint_path(p, gamemode=3)
    try:
        BertModel.from_pretrained(Path(path).as_posix(), subfolder=sub)
        loaded = True
    except TypeError:
        loaded = False
    out[name] = {"path": str(path), "subfolder": sub, "lora_subfolder": get_model_checkpoint_subfolder(path, sub),
                 "loaded": loaded}
print(json.dumps(out))
"""


@unittest.skipUnless(MAI and Path(MAI, "inference.py").exists(), "set MAPPERATORINATOR_DIR to run")
class UpstreamResolution(unittest.TestCase):
    def test_resolved_folder_loads_where_the_root_fails(self):
        r = subprocess.run([sys.executable, "-c", CHILD, MAI, str(HERE.parent / "lib")], capture_output=True, text=True,
                           timeout=600, env={**os.environ, "PYTHONWARNINGS": "ignore", "HF_HUB_OFFLINE": "1"})
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertIsNone(out["root"]["subfolder"])  # upstream's behaviour that broke local snapshots
        self.assertFalse(out["root"]["loaded"])
        self.assertEqual(out["resolved"]["subfolder"], "")
        self.assertTrue(out["resolved"]["loaded"])
        self.assertEqual(out["resolved"]["path"], out["root"]["path"])  # the same files either way
        self.assertEqual(out["resolved"]["lora_subfolder"], "gamemode=3")


if __name__ == "__main__":
    unittest.main()
