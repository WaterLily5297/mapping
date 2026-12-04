"""The truncated-window flag must agree with what upstream actually cuts.

The budget tests are standard library only. The upstream comparison runs the real
``_pad_and_split_token_sequence`` from the pinned checkout and is skipped unless
``MAPPERATORINATOR_DIR`` is set and PyTorch plus upstream's dependencies import.
Synthetic token ids only; no model, data or GPU.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "run"))

import train_v33  # noqa: E402

MAI = os.environ.get("MAPPERATORINATOR_DIR")
TGT = 32
SPECIAL = [10, 11]


def window(events: int, typed: bool = True, contexts: int = 1, pre: int = 0, make=list) -> dict:
    """One synthetic window: ``events`` out-context event tokens split over ``contexts`` contexts."""
    sizes = [events // contexts + (1 if i < events % contexts else 0) for i in range(contexts)]
    out, start = [], 100
    for n in sizes:
        out.append({"tokens": make(range(start, start + n)), "add_type": typed, "context_type": "map",
                    "special_tokens": [], "labels_offset": 0})
        start += n
    seq = {"special_tokens": list(SPECIAL), "special": {}, "in_context": [], "out_context": out}
    if pre:
        seq["pre_tokens"] = make(range(500, 500 + pre))
    return seq


def budget(typed: bool, contexts: int = 1) -> int:
    return TGT - 1 - len(SPECIAL) - (2 * contexts if typed else 0)


class Budget(unittest.TestCase):
    def check(self, typed: bool, contexts: int = 1) -> None:
        cap = budget(typed, contexts)
        for events, expected in ((cap - 2, False), (cap - 1, False), (cap, False), (cap + 1, True)):
            with self.subTest(typed=typed, contexts=contexts, events=events):
                self.assertEqual(train_v33.upstream_truncates(window(events, typed, contexts), TGT, -1, 0), expected)

    def test_typed_context_counted_once(self):
        # regression: the typed SOS/EOS pair used to be subtracted a second time,
        # so windows with capacity-2 < events <= capacity were flagged as truncated
        self.check(typed=True)

    def test_untyped_context(self):
        self.check(typed=False)

    def test_two_typed_contexts(self):
        self.check(typed=True, contexts=2)

    def test_reserved_prefix(self):
        cap = budget(True)
        seq = window(cap - 3, pre=8)
        self.assertFalse(train_v33.upstream_truncates(seq, TGT, -1, 3))
        self.assertTrue(train_v33.upstream_truncates(window(cap - 2, pre=8), TGT, -1, 3))
        # max_pre_token_len caps the reserved prefix
        self.assertFalse(train_v33.upstream_truncates(window(cap - 2, pre=8), TGT, 2, 3))


# Runs in a child process: upstream's import root (`osuT5` = the inner package, as in
# train_v33.setup_upstream) clashes with tests that import `osuT5.osuT5` in this process.
CHILD = r"""
import json, sys
from pathlib import Path
from types import SimpleNamespace
mai, run_dir, tests_dir = (Path(p) for p in sys.argv[1:4])
sys.path[:0] = [str(tests_dir), str(run_dir)]
import train_v33
train_v33.setup_upstream(mai)
import torch
from osuT5.dataset import data_utils
from test_truncation_flag import TGT, budget, window
mixin = data_utils.SequenceDatasetMixin
original = mixin._pad_and_split_token_sequence
train_v33.patch_dataset("upstream", None, [])
patched = mixin._pad_and_split_token_sequence
mixin._pad_and_split_token_sequence = original
tok = SimpleNamespace(pad_id=0, sos_id=1, eos_id=2, context_sos={"map": 3}, context_eos={"map": 4})
mk = lambda r: torch.tensor(list(r), dtype=torch.long)
rows = []
for typed in (True, False):
    for contexts in (1, 2):
        for pre, min_pre in ((0, 0), (8, 3)):
            cap = budget(typed, contexts) - min(pre, min_pre)
            for events in range(cap - 3, cap + 3):
                args = SimpleNamespace(tgt_seq_len=TGT, center_pad_decoder=False, max_pre_token_len=-1,
                                       timing_random_offset=0, timing_random_offset_2=0, snapping_random_prob=0)
                ds = SimpleNamespace(args=args, tokenizer=tok, min_pre_token_len=min_pre)
                placed = original(ds, window(events, typed, contexts, pre, mk))["decoder_input_ids"].tolist()
                flag = bool(patched(ds, window(events, typed, contexts, pre, mk))["v33_truncated"])
                rows.append({"typed": typed, "contexts": contexts, "pre": pre, "events": events, "capacity": cap,
                             "cut": (100 + events - 1) not in placed, "flag": flag})
print(json.dumps(rows))
"""


@unittest.skipUnless(MAI and Path(MAI, "inference.py").exists(), "set MAPPERATORINATOR_DIR to run")
class MatchesUpstream(unittest.TestCase):
    """The flag set by the patched dataset equals 'upstream dropped the last event token'."""

    def test_flag_matches_upstream_cut(self):
        r = subprocess.run([sys.executable, "-c", CHILD, MAI, str(HERE.parent / "run"), str(HERE)],
                           capture_output=True, text=True, timeout=600,
                           env={**os.environ, "PYTHONWARNINGS": "ignore"})
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        rows = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual(len(rows), 48)
        for row in rows:
            with self.subTest(**{k: row[k] for k in ("typed", "contexts", "pre", "events")}):
                self.assertEqual(row["flag"], row["cut"])
                self.assertEqual(row["cut"], row["events"] > row["capacity"])


if __name__ == "__main__":
    unittest.main()
