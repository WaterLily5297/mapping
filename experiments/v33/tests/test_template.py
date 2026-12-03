"""Read-only template contracts; no torch, model, audio or network required."""
from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("v33_template", ROOT / "template.py")
template = importlib.util.module_from_spec(spec)
spec.loader.exec_module(template)


class TemplateTests(unittest.TestCase):
    def setUp(self):
        self.recipe = template.read_json(ROOT / "recipe.json")
        self.corpus = template.read_json(ROOT / "data/corpus.template.json")

    def test_shipped_recipe_is_experimental_but_untrained_and_empty(self):
        template.validate_recipe(self.recipe)
        template.validate_corpus(self.corpus)
        self.assertEqual(self.corpus["charts"], [])
        self.assertIsNone(self.recipe["candidate"]["adapter_path"])

    def test_explicitly_unknown_example_can_describe_future_data(self):
        self.corpus["charts"] = [template.read_json(ROOT / "data/chart.example.json")]
        template.validate_corpus(self.corpus)

    def test_training_or_inference_cannot_be_enabled_through_template_config(self):
        for section, field, value in (
            ("integration", "default_model", "v33"),
            ("integration", "v33_inference_enabled", True),
            ("integration", "v32_pipeline_modified", True),
            ("integration", "upstream_trainer_connected", False),
            ("candidate", "adapter_path", "made-up.safetensors"),
            ("candidate", "trained_steps", 300),
            ("candidate", "quality_verified", True),
        ):
            recipe = copy.deepcopy(self.recipe)
            (recipe[section] if section else recipe)[field] = value
            with self.subTest(section=section, field=field), self.assertRaises(ValueError):
                template.validate_recipe(recipe)

    def test_template_state_cannot_enable_training_or_claim_the_runner(self):
        self.recipe["status"] = "template"
        with self.assertRaises(ValueError):
            template.validate_recipe(self.recipe)  # training_enabled is true
        self.recipe["training_enabled"] = False
        with self.assertRaises(ValueError):
            template.validate_recipe(self.recipe)  # selector/trainer claimed without the experiment state

    def test_experimental_entrypoints_must_exist(self):
        self.recipe["entrypoints"]["train"] = "run/missing.py"
        with self.assertRaisesRegex(ValueError, "does not exist"):
            template.validate_recipe(self.recipe)

    def test_1k_bool_and_duplicate_key_scope_are_rejected(self):
        for keys in ([1], [True], [4, 4], [], [19]):
            self.recipe["initial_scope"]["keys"] = keys
            with self.subTest(keys=keys), self.assertRaises(ValueError):
                template.validate_recipe(self.recipe)

    def test_nonfinite_objective_and_overlapping_split_budgets_are_rejected(self):
        for value in (float("nan"), float("inf"), -1, True):
            self.recipe["objective"]["auxiliary_weight"] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                template.validate_recipe(self.recipe)
        self.recipe = template.read_json(ROOT / "recipe.json")
        self.recipe["split_policy"].update(dev_fraction=0.5, final_fraction=0.5)
        with self.assertRaises(ValueError):
            template.validate_recipe(self.recipe)

    def test_fixed_timing_and_final_set_selection_claims_are_rejected(self):
        self.recipe["objective"]["non_column_events_locked"] = True
        with self.assertRaises(ValueError):
            template.validate_recipe(self.recipe)
        self.recipe["objective"]["non_column_events_locked"] = False
        self.recipe["selection_policy"]["final_set_used_for_selection"] = True
        with self.assertRaises(ValueError):
            template.validate_recipe(self.recipe)

    def test_source_declaration_cannot_hide_missing_evidence(self):
        chart = template.read_json(ROOT / "data/chart.example.json")
        chart["source"]["kind"] = "human_native"
        self.corpus["charts"] = [chart]
        with self.assertRaisesRegex(ValueError, "hashes, layout and a source"):
            template.validate_corpus(self.corpus)

    def test_paths_and_duplicate_chart_ids_are_rejected(self):
        for path in ("../audio.ogg", "C:\\audio.ogg", "/tmp/audio.ogg", "songs/../../audio.ogg"):
            chart = template.read_json(ROOT / "data/chart.example.json")
            chart["audio_path"] = path
            self.corpus["charts"] = [chart]
            with self.subTest(path=path), self.assertRaises(ValueError):
                template.validate_corpus(self.corpus)
        chart = template.read_json(ROOT / "data/chart.example.json")
        self.corpus["charts"] = [chart, copy.deepcopy(chart)]
        with self.assertRaisesRegex(ValueError, "unique"):
            template.validate_corpus(self.corpus)

    def test_split_and_result_templates_do_not_claim_an_evaluation(self):
        self.corpus["splits"]["status"] = "complete"
        with self.assertRaises(ValueError):
            template.validate_corpus(self.corpus)
        result = template.read_json(ROOT / "evaluation/result.template.json")
        self.assertEqual(result["status"], "not_run")
        self.assertIsNone(result["teacher_forcing"]["column_ce_sum"])
        self.assertIsNone(result["acceptance"]["generation_quality_improved"])
        self.assertFalse(result["acceptance"]["approved_for_default"])

    def test_cli_status_is_read_only_and_never_claims_training_ready(self):
        before = {p.relative_to(ROOT) for p in ROOT.rglob("*") if p.is_file()}
        result = subprocess.run([sys.executable, str(ROOT / "template.py"), "status"],
                                text=True, capture_output=True, check=True)
        state = json.loads(result.stdout)
        self.assertFalse(state["training_ready"])
        self.assertFalse(state["trained_weights_available"])
        self.assertEqual(state["default_model"], "v32")
        after = {p.relative_to(ROOT) for p in ROOT.rglob("*") if p.is_file()}
        self.assertEqual(before, after)

    def test_train_command_is_not_implemented(self):
        result = subprocess.run([sys.executable, str(ROOT / "template.py"), "train"],
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("invalid choice", result.stderr)


if __name__ == "__main__":
    unittest.main()
