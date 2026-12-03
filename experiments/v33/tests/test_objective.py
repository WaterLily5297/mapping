"""Offline contracts for the experimental arrangement/columns training objective.

Run with ``python -m unittest discover -s experiments/v33/tests -p test_objective.py -v``.
No pretrained model, audio, network, pytest, or upstream checkout is required.  The
tiny low-rank model tests gradient plumbing, not beatmap quality.  Missing PyTorch
is reported as explicit skips; it is not evidence that training was validated.
"""
from __future__ import annotations

import enum
import importlib
import math
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest


try:
    import torch
except ModuleNotFoundError as exc:
    if exc.name != "torch":
        raise
    torch = None

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
objective = importlib.import_module("arrangement_objective") if torch is not None else None

TORCH_REQUIRED = "PyTorch is not installed; loss/gradient/adapter checks were NOT executed"


class EventType(enum.Enum):
    MANIA_COLUMN = "mania_column"
    TIME_SHIFT = "time_shift"


@unittest.skipIf(torch is None, TORCH_REQUIRED)
class TokenRangeTests(unittest.TestCase):
    def test_range_comes_from_tokenizer_and_retains_exclusive_end(self):
        tokenizer = SimpleNamespace(
            event_start={EventType.MANIA_COLUMN: 17, EventType.TIME_SHIFT: 40},
            event_end={EventType.MANIA_COLUMN: 23, EventType.TIME_SHIFT: 80},
        )
        self.assertEqual(objective.get_token_range(tokenizer, EventType.MANIA_COLUMN), (17, 23))

    def test_missing_or_empty_range_fails_clearly(self):
        missing = SimpleNamespace(event_start={}, event_end={})
        empty = SimpleNamespace(
            event_start={EventType.MANIA_COLUMN: 23},
            event_end={EventType.MANIA_COLUMN: 23},
        )
        for tokenizer in (missing, empty):
            with self.subTest(tokenizer=tokenizer):
                with self.assertRaises(ValueError):
                    objective.get_token_range(tokenizer, EventType.MANIA_COLUMN)


@unittest.skipIf(torch is None, TORCH_REQUIRED)
class ArrangementLossTests(unittest.TestCase):
    def setUp(self):
        # The columns are IDs 2 and 3; ID 4 explicitly tests the exclusive end.
        self.probabilities = torch.tensor([
            [0.60, 0.10, 0.10, 0.05, 0.05, 0.10],
            [0.10, 0.10, 0.40, 0.10, 0.20, 0.10],
            [0.10, 0.10, 0.10, 0.30, 0.30, 0.10],
            [0.10, 0.10, 0.20, 0.10, 0.20, 0.30],
            [0.10, 0.50, 0.10, 0.10, 0.10, 0.10],
            [1 / 6] * 6,
        ], dtype=torch.float64).unsqueeze(0)
        self.logits = self.probabilities.log()
        self.labels = torch.tensor([[0, 2, 3, 4, 1, -100]])
        self.column_sum = -math.log(0.4) - math.log(0.3)
        self.other_sum = -math.log(0.6) - math.log(0.2) - math.log(0.5)

    def loss(self, logits=None, labels=None, **kwargs):
        return objective.compute_arrangement_loss(
            self.logits if logits is None else logits,
            self.labels if labels is None else labels,
            column_range=(2, 4),
            **kwargs,
        )

    def assertScalarClose(self, actual, expected, places=6):
        self.assertAlmostEqual(float(actual.detach()), expected, places=places)

    def test_columns_ce_matches_hand_computation_and_full_vocabulary(self):
        loss, stats = self.loss(objective="columns")
        self.assertScalarClose(loss, self.column_sum / 2)
        self.assertScalarClose(stats["column_sum"], self.column_sum)
        self.assertEqual(int(stats["column_count"]), 2)
        self.assertEqual(int(stats["other_count"]), 3)
        self.assertEqual(int(stats["full_count"]), 5)
        self.assertScalarClose(stats["full_sum"], self.column_sum + self.other_sum)
        uniform, _ = self.loss(logits=torch.zeros_like(self.logits), objective="columns")
        self.assertScalarClose(uniform, math.log(6))  # not log(2)

    def test_auxiliary_ce_uses_only_other_positions_and_its_own_denominator(self):
        loss, stats = self.loss(objective="arrangement", auxiliary_weight=0.35)
        self.assertScalarClose(stats["other_ce"], self.other_sum / 3)
        self.assertScalarClose(stats["full_ce"], (self.column_sum + self.other_sum) / 5)
        self.assertScalarClose(loss, self.column_sum / 2 + 0.35 * self.other_sum / 3)
        without_aux, _ = self.loss(objective="arrangement", auxiliary_weight=0.0)
        columns, _ = self.loss(objective="columns")
        torch.testing.assert_close(without_aux, columns)

    def test_padding_and_unselected_positions_do_not_dilute_column_loss(self):
        base, _ = self.loss(objective="columns")
        logits = torch.cat([self.logits, torch.zeros(1, 7, 6, dtype=torch.float64)], dim=1)
        labels = torch.cat([self.labels, torch.tensor([[0, 1, 4, 5, -100, -100, -100]])], dim=1)
        extended, stats = self.loss(logits, labels, objective="columns")
        torch.testing.assert_close(extended, base)
        self.assertEqual(int(stats["column_count"]), 2)

    def test_gradient_masks_positions_not_vocabulary_classes(self):
        logits = self.logits.clone().requires_grad_()
        labels_before = self.labels.clone()
        logits_before = logits.detach().clone()
        loss, stats = self.loss(logits, objective="columns")
        loss.backward()
        expected_logits = self.logits.clone().requires_grad_()
        selected = torch.tensor([False, True, True, False, False, False])
        reference = torch.nn.functional.cross_entropy(
            expected_logits[0, selected], self.labels[0, selected], reduction="mean"
        )
        reference.backward()
        torch.testing.assert_close(logits.grad, expected_logits.grad)
        self.assertEqual(int(torch.count_nonzero(logits.grad[0, ~selected])), 0)
        self.assertNotEqual(float(logits.grad[0, 1, 0]), 0.0)  # non-column CLASS at a selected position
        torch.testing.assert_close(self.labels, labels_before)
        torch.testing.assert_close(logits.detach(), logits_before)
        for name, value in stats.items():
            self.assertFalse(value.requires_grad, name)

    def test_auxiliary_gradient_is_separate_and_padding_stays_ignored(self):
        logits = self.logits.clone().requires_grad_()
        weight = 0.25
        loss, _ = self.loss(logits, objective="arrangement", auxiliary_weight=weight)
        loss.backward()
        expected_logits = self.logits.clone().requires_grad_()
        col = torch.tensor([False, True, True, False, False, False])
        other = torch.tensor([True, False, False, True, True, False])
        reference = torch.nn.functional.cross_entropy(expected_logits[0, col], self.labels[0, col])
        reference = reference + weight * torch.nn.functional.cross_entropy(
            expected_logits[0, other], self.labels[0, other]
        )
        reference.backward()
        torch.testing.assert_close(logits.grad, expected_logits.grad)
        self.assertEqual(int(torch.count_nonzero(logits.grad[0, -1])), 0)

    def test_label_smoothing_uses_full_vocabulary_at_selected_positions(self):
        epsilon = 0.15
        loss, _ = self.loss(objective="columns", label_smoothing=epsilon)
        smooth = -float(self.logits[0, [1, 2]].mean())
        self.assertScalarClose(loss, (1 - epsilon) * self.column_sum / 2 + epsilon * smooth)

    def test_no_columns_rejected_for_columns_but_auxiliary_can_train_other_tokens(self):
        labels = torch.tensor([[0, 1, 4, 5, -100, -100]])
        with self.assertRaises(ValueError):
            self.loss(labels=labels, objective="columns")
        loss, stats = self.loss(labels=labels, objective="arrangement", auxiliary_weight=0.5)
        reference = torch.nn.functional.cross_entropy(self.logits[0, :4], labels[0, :4])
        self.assertScalarClose(loss, 0.5 * float(reference))
        self.assertEqual(int(stats["column_count"]), 0)
        self.assertTrue(bool(torch.isfinite(loss)))
        with self.assertRaises(ValueError):
            self.loss(labels=labels, objective="arrangement", auxiliary_weight=0.0)

    def test_all_ignored_tokens_are_rejected_instead_of_zero_loss_success(self):
        labels = torch.full_like(self.labels, -100)
        for mode in ("columns", "arrangement"):
            with self.subTest(objective=mode), self.assertRaises(ValueError):
                self.loss(labels=labels, objective=mode)

    def test_empty_window_in_mixed_batch_does_not_change_loss(self):
        base, _ = self.loss(objective="arrangement", auxiliary_weight=0.2)
        logits = torch.cat([self.logits, torch.zeros_like(self.logits)], dim=0)
        labels = torch.cat([self.labels, torch.full_like(self.labels, -100)], dim=0)
        mixed, stats = self.loss(logits, labels, objective="arrangement", auxiliary_weight=0.2)
        torch.testing.assert_close(mixed, base)
        self.assertEqual(int(stats["full_count"]), 5)

    def test_sample_weights_apply_to_numerator_without_changing_token_counts(self):
        logits = torch.cat([self.logits, self.logits], dim=0)
        labels = torch.cat([self.labels, self.labels], dim=0)
        loss, stats = self.loss(
            logits, labels, objective="arrangement", auxiliary_weight=0.2,
            sample_weights=torch.tensor([0.5, 2.0]),
        )
        self.assertEqual(int(stats["column_count"]), 4)
        self.assertEqual(int(stats["other_count"]), 6)
        self.assertScalarClose(stats["column_sum"], 2.5 * self.column_sum)
        self.assertScalarClose(loss, 1.25 * (self.column_sum / 2 + 0.2 * self.other_sum / 3))

    def test_invalid_or_entirely_zero_effective_weights_are_rejected(self):
        for weights in ([0.0], [-1.0], [float("nan")], [float("inf")], [1.0, 1.0]):
            with self.subTest(weights=weights), self.assertRaises(ValueError):
                self.loss(objective="columns", sample_weights=torch.tensor(weights))

    def test_metric_aggregation_uses_token_sum_not_mean_of_batch_means(self):
        # A 1-token batch with p=.5 and a 3-token batch with p=.25.
        one = torch.tensor([[[0.1, 0.1, 0.5, 0.1, 0.1, 0.1]]], dtype=torch.float64).log()
        three = torch.tensor([[[0.15, 0.15, 0.25, 0.15, 0.15, 0.15]]] * 3, dtype=torch.float64).log()
        _, a = self.loss(one, torch.tensor([[2]]), objective="columns")
        _, b = self.loss(three, torch.tensor([[2], [2], [2]]), objective="columns")
        aggregate = (a["column_sum"] + b["column_sum"]) / (a["column_count"] + b["column_count"])
        self.assertScalarClose(aggregate, (-math.log(0.5) - 3 * math.log(0.25)) / 4)
        self.assertNotAlmostEqual(float(aggregate), float((a["column_ce"] + b["column_ce"]) / 2))


@unittest.skipIf(torch is None, TORCH_REQUIRED)
class TrainingForwardTests(unittest.TestCase):
    def test_forward_preserves_input_context_and_already_shifted_labels(self):
        # The pinned upstream has ALREADY aligned these labels with decoder logits.
        labels = torch.tensor([[2, 0, 3, -100]])
        batch = {
            "decoder_input_ids": torch.tensor([[5, 2, 0, 3]]),
            "decoder_attention_mask": torch.tensor([[1, 1, 1, 1]]),
            "input_features": torch.arange(8, dtype=torch.float32).reshape(1, 2, 4),
            "labels": labels,
            "sample_weights": torch.tensor([1.0]),
        }
        originals = {key: value.clone() for key, value in batch.items()}
        logits = torch.zeros(1, 4, 6)
        logits[0, 0, 2] = 3.0
        logits[0, 2, 3] = 2.0

        class SpyModel:
            def __call__(self, **kwargs):
                self.received = kwargs
                return SimpleNamespace(logits=logits)

        model = SpyModel()
        forward = objective.make_training_forward(column_range=(2, 4), objective="columns")
        loss, stats = forward(model, batch)
        self.assertEqual(set(model.received), set(batch) - {"labels", "sample_weights"})
        for key in model.received:
            self.assertIs(model.received[key], batch[key])
        for key in batch:
            torch.testing.assert_close(batch[key], originals[key])
        reference = torch.nn.functional.cross_entropy(logits[0, [0, 2]], torch.tensor([2, 3]))
        torch.testing.assert_close(loss, reference)
        self.assertEqual(int(stats["column_count"]), 2)


if torch is not None:
    class TinyLowRankModel(torch.nn.Module):
        """A numerical test fixture; it has no learned music or pretrained weights."""

        def __init__(self):
            super().__init__()
            self.base = torch.nn.Linear(4, 6, bias=False, dtype=torch.float64)
            with torch.no_grad():
                self.base.weight.zero_()
            self.base.requires_grad_(False)
            self.adapter_a = torch.nn.Parameter(torch.tensor(
                [[0.3, -0.2, 0.1, 0.4], [-0.2, 0.5, 0.2, 0.1]], dtype=torch.float64,
            ))
            self.adapter_b = torch.nn.Parameter(torch.zeros(6, 2, dtype=torch.float64))

        def forward(self, input_features, decoder_input_ids):
            # Context is an actual model input, not reconstructed from masked labels.
            context = torch.nn.functional.one_hot(decoder_input_ids % 4, num_classes=4).to(torch.float64)
            hidden = input_features + 0.1 * context
            logits = self.base(hidden) + hidden @ self.adapter_a.T @ self.adapter_b.T
            return SimpleNamespace(logits=logits)

    class AttentionFixture(torch.nn.Module):
        def __init__(self, cross=False):
            super().__init__()
            names = ("Wq", "Wkv", "Wo") if cross else ("Wqkv", "Wo")
            for name in names:
                self.add_module(name, torch.nn.Linear(2, 2, bias=False))
            self.unrelated_projection = torch.nn.Linear(2, 2, bias=False)

    class LayerFixture(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.self_attn = AttentionFixture()
            self.cross_attn = AttentionFixture(cross=True)
            self.feed_forward = torch.nn.Module()
            self.feed_forward.Wq = torch.nn.Linear(2, 2, bias=False)
            self.norm = torch.nn.LayerNorm(2)

    def model_with_decoder_and_encoder():
        model = torch.nn.Module()
        model.transformer = torch.nn.Module()
        model.transformer.model = torch.nn.Module()
        for side in ("encoder", "decoder"):
            module = torch.nn.Module()
            module.layers = torch.nn.ModuleList([LayerFixture(), LayerFixture()])
            model.transformer.model.add_module(side, module)
        model.lm_head = torch.nn.Linear(2, 2, bias=False)
        model.decoder = LayerFixture()  # lookalike outside the pinned decoder path
        return model


@unittest.skipIf(torch is None, TORCH_REQUIRED)
class DecoderTargetTests(unittest.TestCase):
    def test_targets_are_exact_decoder_attention_linear_paths(self):
        model = model_with_decoder_and_encoder()
        expected = []
        for layer in range(2):
            prefix = f"transformer.model.decoder.layers.{layer}."
            expected.extend(prefix + "self_attn." + name for name in ("Wqkv", "Wo"))
            expected.extend(prefix + "cross_attn." + name for name in ("Wq", "Wkv", "Wo"))
        selected = objective.decoder_target_modules(model)
        self.assertEqual(set(selected), set(expected))
        self.assertEqual(len(selected), len(set(selected)))
        self.assertEqual(selected, objective.decoder_target_modules(model))

    def test_attention_name_without_linear_module_is_not_selected(self):
        model = model_with_decoder_and_encoder()
        model.transformer.model.decoder.layers[0].self_attn.Wqkv = torch.nn.Identity()
        selected = objective.decoder_target_modules(model)
        self.assertNotIn("transformer.model.decoder.layers.0.self_attn.Wqkv", selected)
        self.assertEqual(len(selected), 9)

    def test_no_known_decoder_fails_instead_of_falling_back_to_encoder(self):
        model = model_with_decoder_and_encoder()
        del model.transformer.model.decoder
        with self.assertRaises(ValueError):
            objective.decoder_target_modules(model)


@unittest.skipIf(torch is None, TORCH_REQUIRED)
class LowRankSmokeTests(unittest.TestCase):
    def test_adapter_learns_while_base_stays_frozen_and_state_reloads(self):
        model = TinyLowRankModel()
        batch = {
            "input_features": torch.tensor([[
                [1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0],
            ]], dtype=torch.float64),
            "decoder_input_ids": torch.tensor([[5, 2, 0, 3]]),
            "labels": torch.tensor([[2, 0, 3, -100]]),
        }
        before = {name: value.detach().clone() for name, value in model.named_parameters()}
        forward = objective.make_training_forward(column_range=(2, 4), objective="columns")
        initial, _ = forward(model, batch)
        initial_value = float(initial.detach())
        optimizer = torch.optim.SGD([p for p in model.parameters() if p.requires_grad], lr=0.3)
        for _ in range(24):
            optimizer.zero_grad(set_to_none=True)
            loss, _ = forward(model, batch)
            self.assertTrue(bool(torch.isfinite(loss)))
            loss.backward()
            self.assertIsNone(model.base.weight.grad)
            optimizer.step()
        final, _ = forward(model, batch)
        self.assertLess(float(final.detach()), initial_value - 0.05)
        torch.testing.assert_close(model.base.weight, before["base.weight"], rtol=0, atol=0)
        self.assertTrue(any(
            not torch.equal(parameter.detach(), before[name])
            for name, parameter in model.named_parameters() if name.startswith("adapter_")
        ))
        with tempfile.TemporaryDirectory(prefix="maniamap-objective-smoke-") as directory:
            path = Path(directory) / "adapter.pt"
            torch.save({
                name: value.detach().clone()
                for name, value in model.state_dict().items() if name.startswith("adapter_")
            }, path)
            restored = TinyLowRankModel()
            missing, unexpected = restored.load_state_dict(torch.load(path, weights_only=True), strict=False)
            self.assertEqual(missing, ["base.weight"])
            self.assertEqual(unexpected, [])
            restored_loss, _ = forward(restored, batch)
            torch.testing.assert_close(restored_loss, final, rtol=0, atol=0)
            inputs = {key: value for key, value in batch.items() if key != "labels"}
            torch.testing.assert_close(restored(**inputs).logits, model(**inputs).logits, rtol=0, atol=0)


if __name__ == "__main__":
    if torch is None:
        print("NOTE: " + TORCH_REQUIRED + ". Only non-torch contracts can run.", file=sys.stderr)
    unittest.main(verbosity=2)
