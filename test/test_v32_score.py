"""CPU integration test using a one-layer random Mapperatorinator and synthetic charts."""

import argparse
import math
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "rerank"))
import v32_score


class V32Critic(unittest.TestCase):
    def test_scores_taps_and_hold_boundaries_in_the_requested_range(self):
        if not os.environ.get("MAPPERATORINATOR_DIR"):
            self.skipTest("Set MAPPERATORINATOR_DIR to run the tiny CPU critic test.")
        mai = v32_score.upstream_checkout()
        sys.path.insert(0, str(mai))
        try:
            import torch
            import inference  # noqa: F401 - register upstream Hydra configs
        except ImportError as exc:
            self.skipTest(f"Pinned upstream dependencies are unavailable: {exc}")

        from osuT5.osuT5.model.custom_transformers.configuration_varwhisper import VarWhisperConfig
        from osuT5.osuT5.utils.model_utils import get_tokenizer, _get_model

        torch.manual_seed(33)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            wave_path = root / "tone.wav"
            with wave.open(str(wave_path), "wb") as audio:
                audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                audio.writeframes(b"".join(struct.pack("<h", int(11000 * math.sin(i * 0.13))) for i in range(11200)))

            candidates = []
            for i, x in enumerate((64, 448)):
                chart = root / f"candidate-{i}.osu"
                chart.write_text(
                    "osu file format v14\n\n[General]\nAudioFilename: tone.wav\nMode: 3\n"
                    "\n[Metadata]\nTitle: CPU critic\nArtist: Test\nCreator: Test\nVersion: Test\n"
                    "\n[Difficulty]\nHPDrainRate:5\nCircleSize:4\nOverallDifficulty:5\nApproachRate:5\n"
                    "SliderMultiplier:1.4\nSliderTickRate:1\n\n[TimingPoints]\n0,500,4,2,1,100,1,0\n"
                    f"\n[HitObjects]\n{x},192,120,1,0,0:0:0:0:\n"
                    f"{x},192,260,128,0,440:0:0:0:0:\n{x},192,560,1,0,0:0:0:0:\n",
                    encoding="utf-8",
                )
                candidates.append(chart)

            cli = argparse.Namespace(audio=wave_path, start=None, end=None, model="v32",
                                     model_path=None, keys=4, difficulty=3.5, device="cpu", override=[])
            args = v32_score.inference_args(cli, mai)
            args.train.data.src_seq_len = 64
            args.train.data.tgt_seq_len = 256
            (root / "mappers.json").write_text('{"1": 1}', encoding="utf-8")
            (root / "descriptors.csv").write_text("1,style/test\n", encoding="utf-8")
            args.train.data.mappers_path = str(root / "mappers.json")
            args.train.data.descriptor_source = "local"
            args.train.data.descriptors_path = str(root / "descriptors.csv")
            tiny_backbone = root / "openai" / "whisper-base"
            VarWhisperConfig(d_model=16, encoder_layers=1, decoder_layers=1, encoder_attention_heads=2,
                             decoder_attention_heads=2, encoder_ffn_dim=32, decoder_ffn_dim=32).save_pretrained(tiny_backbone)
            cwd = Path.cwd()
            try:
                os.chdir(root)
                args.train.model.name = "OliBomby/varwhisper-base"
                tokenizer = get_tokenizer(args.train)
                model = _get_model(args.train, tokenizer, dtype=torch.float32, attn_implementation="sdpa").eval()
            finally:
                os.chdir(cwd)

            first, second = v32_score.score_candidates(args, candidates, model=model, tokenizer=tokenizer,
                                                       start=120, end=560)
            for result in (first, second):
                self.assertEqual(result["tokens"], 6)
                types = result["by_type"]
                self.assertEqual(sorted(row["tokens"] for row in types.values()), [1, 1, 1, 3])
                self.assertGreater(result["mean_surprisal"], 0)
                self.assertGreater(result["mean_relative_surprisal"], 0)
                self.assertTrue(math.isfinite(result["mean_surprisal"]))
                self.assertTrue(math.isfinite(result["mean_relative_surprisal"]))
                self.assertAlmostEqual(
                    result["mean_surprisal"],
                    sum(row["mean_surprisal"] * row["tokens"] for row in types.values()) / result["tokens"],
                )
            self.assertNotEqual(first["by_type"]["column"], second["by_type"]["column"])


if __name__ == "__main__":
    unittest.main()
