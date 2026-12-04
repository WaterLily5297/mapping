"""The arranger: windows, label leakage, legality, training signal, decoding, V32 layer equivalence.

PyTorch tests run on CPU with random weights. The V32 layer-equivalence test also needs
``MAPPERATORINATOR_DIR`` (upstream checkout); it compares against the real VarWhisper layer.
"""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "model"))
sys.path.insert(0, str(HERE.parent / "lib"))

from test_skeleton import hold, note, osu  # noqa: E402

try:
    import torch
    HAVE_TORCH = True
except ImportError:
    HAVE_TORCH = False


def chart(keys=4, mirror=False, seconds=40):
    """A legal synthetic chart (no head inside an active hold) with notes, chords and LNs."""
    import random
    rng = random.Random(5)
    objs, t, held = [], 1000, {}
    flip = (lambda c: keys - 1 - c) if mirror else (lambda c: c)
    while t < seconds * 1000:
        free = [c for c in range(keys) if held.get(c, -1) < t]
        r = rng.random()
        if free and r < 0.15:
            c = rng.choice(free)
            end = t + rng.choice([300, 600, 1200])
            held[c] = end
            objs.append(hold(flip(c), keys, t, end))
        elif len(free) >= 2 and r < 0.35:
            objs += [note(flip(x), keys, t) for x in rng.sample(free, 2)]
        elif free:
            objs.append(note(flip(rng.choice(free)), keys, t))
        t += rng.choice([125, 250, 375, 500])
    text = osu(keys, objs)
    point = "1000,500,4,1,0,100,1,0"
    return text.replace("[TimingPoints]", "[TimingPoints]\n" + point) if "[TimingPoints]" in text else text + "\n[TimingPoints]\n" + point + "\n"


@unittest.skipUnless(HAVE_TORCH, "needs torch")
class ArrangerTests(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(0)
        from arranger import Arranger, ArrangerConfig
        self.cfg = ArrangerConfig(d_model=32, heads=2, ffn=64, encoder_layers=2, decoder_layers=2, dropout=0.0)
        self.model = Arranger(self.cfg)

    def test_every_note_is_predicted_once_and_prefix_was_predicted_before(self):
        from arranger_data import chart_notes, windows
        cn = chart_notes(osu_text := chart(seconds=70))
        predicted, seen = [], set()
        for w in windows(cn):
            for i, role in w["notes"]:
                if role == 0:
                    self.assertIn(i, seen, "a prefix note must come from an earlier window")
                if role == 1:
                    predicted.append(i)
                    seen.add(i)
        self.assertEqual(sorted(predicted), list(range(len(cn.time))))
        self.assertTrue(osu_text)

    def test_inputs_do_not_depend_on_columns(self):
        from arranger_data import build_window, chart_notes, windows
        a, b = chart_notes(chart()), chart_notes(chart(mirror=True))
        self.assertEqual(a.skeleton.fingerprint(), b.skeleton.fingerprint())
        self.assertEqual(a.features, b.features)
        self.assertEqual(a.snap, b.snap)
        self.assertNotEqual(a.target, b.target)
        for wa, wb in zip(windows(a), windows(b)):
            xa, xb = build_window(a, wa), build_window(b, wb)
            for k in ("features", "snap", "kind", "prefix", "context", "note_index"):
                self.assertEqual(xa[k], xb[k], k)
            # columns appear only as targets, the shifted previous column and fixed prefix columns
            for j, is_prefix in enumerate(xa["prefix"]):
                if not is_prefix:
                    self.assertEqual(xa["fixed_col"][j], 18)

    def test_legal_mask_of_a_note_does_not_use_its_own_target(self):
        from arranger_data import chart_notes
        from skeleton import ArrangementState
        cn = chart_notes(chart())
        st = ArrangementState(cn.skeleton)
        for ev in cn.skeleton.events():
            if ev.kind == "head":
                self.assertEqual(st.legal_head_columns(ev.note_id), cn.legal[ev.note_id])
                self.assertIn(cn.target[ev.note_id], cn.legal[ev.note_id])  # human charts replay cleanly
                st.apply(ev, cn.target[ev.note_id])
            else:
                st.apply(ev)

    def test_loss_ignores_prefix_lookahead_and_forced_notes_and_learns(self):
        from arranger import arranger_loss
        from arranger_data import build_window, chart_notes, collate, windows
        cn = chart_notes(chart(seconds=70))
        ws = windows(cn)
        batch = collate([build_window(cn, w) for w in ws[:2]])
        audio = torch.randn(2, 16, self.cfg.d_model)
        logits = self.model(batch, audio)
        self.assertTrue(torch.isinf(logits[~batch["legal"]]).all())
        loss, stats = arranger_loss(logits, batch)
        expected = int((~batch["pad"] & ~batch["prefix"] & ~batch["context"] & (batch["legal"].sum(-1) > 1)).sum())
        self.assertEqual(stats["count"], expected)
        opt = torch.optim.AdamW(self.model.parameters(), lr=3e-3)
        first = float(loss)
        for _ in range(60):
            opt.zero_grad()
            loss, _ = arranger_loss(self.model(batch, audio), batch)
            loss.backward()
            opt.step()
        self.assertLess(float(loss), first * 0.5)

    def test_future_target_does_not_change_earlier_logits(self):
        from arranger_data import build_window, chart_notes, collate, windows
        cn = chart_notes(chart())
        item = build_window(cn, windows(cn)[0])
        batch = collate([item])
        audio = torch.randn(1, 16, self.cfg.d_model)
        self.model.eval()
        base = self.model(batch, audio)
        j = len(item["snap"]) // 2
        changed = dict(batch)
        changed["prev_col"] = batch["prev_col"].clone()
        changed["prev_col"][0, j + 1:] = (batch["prev_col"][0, j + 1:] + 1) % 4
        changed["target"] = (batch["target"] + 1) % 4
        out = self.model(changed, audio)
        self.assertTrue(torch.allclose(base[0, : j + 1], out[0, : j + 1], atol=1e-5))

    def test_arrange_chart_is_complete_legal_and_keeps_the_skeleton(self):
        from arranger_run import arrange_chart
        from skeleton import extract_skeleton, parse_osu, replay
        d = self.cfg.d_model

        class FakeV32:
            device = torch.device("cpu")

            def get_encoder(self):
                return lambda frames: (torch.randn(frames.shape[0], 16, d),)
        text = chart(keys=7, seconds=60)
        res = arrange_chart(self.model, FakeV32(), text, torch.zeros(16000 * 61), temperature=1.0, seed=3)
        self.assertTrue(res["complete"], res["failures"])
        out = parse_osu(res["osu"])
        sk_in, _ = extract_skeleton(parse_osu(text))
        sk_out, a = extract_skeleton(out)
        self.assertEqual(sk_in.fingerprint(), sk_out.fingerprint())
        self.assertTrue(replay(sk_out, a).ok)

    def test_init_copies_layers_and_rejects_shape_mismatch(self):
        from arranger import Arranger, ArrangerConfig, Layer, init_from_v32
        src = [Layer(self.cfg, causal=True) for _ in range(3)]
        rep = init_from_v32(self.model, src)
        self.assertEqual(rep, {"encoder": [0, 1], "decoder": [1, 2]})
        self.assertTrue(torch.equal(self.model.decoder[1].fc2.weight, src[2].fc2.weight))
        bad = [Layer(ArrangerConfig(d_model=16, heads=2, ffn=32), causal=True)]
        with self.assertRaises(ValueError):
            init_from_v32(Arranger(self.cfg), bad)


MAI = os.environ.get("MAPPERATORINATOR_DIR")


@unittest.skipUnless(HAVE_TORCH and MAI and Path(MAI, "inference.py").exists(), "set MAPPERATORINATOR_DIR")
class V32LayerEquivalence(unittest.TestCase):
    def test_arranger_layer_computes_the_same_function_as_a_v32_decoder_layer(self):
        sys.path.insert(0, MAI)
        from osuT5.osuT5.model.custom_transformers.configuration_varwhisper import VarWhisperConfig
        from osuT5.osuT5.model.custom_transformers.modeling_varwhisper import VarWhisperDecoderLayer
        from arranger import ArrangerConfig, Layer, init_from_v32, Arranger
        torch.manual_seed(1)
        vc = VarWhisperConfig(d_model=64, decoder_attention_heads=4, encoder_attention_heads=4, decoder_ffn_dim=128, encoder_layers=1,
                              decoder_layers=1, dropout=0.0, attention_dropout=0.0, activation_dropout=0.0)
        vc._attn_implementation = "sdpa"
        ref = VarWhisperDecoderLayer(vc, layer_idx=0).eval()
        cfg = ArrangerConfig(d_model=64, heads=4, ffn=128, encoder_layers=1, decoder_layers=1, dropout=0.0,
                             activation=vc.activation_function, rope_theta=vc.global_rope_theta)
        arr = Arranger(cfg).eval()
        init_from_v32(arr, [ref], encoder_from=[0], decoder_from=[0])
        x, mem = torch.randn(2, 10, 64), torch.randn(2, 7, 64)
        pos = torch.arange(10)[None].expand(2, -1)
        with torch.no_grad():
            want = ref(x, attention_mask=None, encoder_hidden_states=mem, position_ids=pos)[0]
            got = arr.decoder[0](x, mem)
        self.assertTrue(torch.allclose(want, got, atol=1e-4), float((want - got).abs().max()))


if __name__ == "__main__":
    unittest.main()
