#!/usr/bin/env python3
"""Validate the V33 experiment recipe. This entry point itself does not train or infer.

Standard library only: validation checks the template's configuration contract,
not real audio, model compatibility, dataset authenticity or generation quality.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path, PurePosixPath
import re
import sys

ROOT = Path(__file__).resolve().parent


def read_json(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path.name}: expected a JSON object")
    return value


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def number(value, label: str, low: float, high: float) -> float:
    require(isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and low <= value <= high,
            f"{label}: expected a finite number from {low} to {high}")
    return float(value)


def relative_path(value, label: str) -> None:
    require(isinstance(value, str) and bool(value), f"{label}: expected a relative path")
    path = PurePosixPath(value.replace("\\", "/"))
    require(not path.is_absolute() and ".." not in path.parts and ":" not in value,
            f"{label}: path must stay inside the future data root")


def validate_recipe(recipe: dict) -> None:
    require(recipe.get("schema_version") == 1, "unsupported recipe schema_version")
    require(recipe.get("experiment") == "maniamap-v33", "unexpected experiment identity")
    status = recipe.get("status")
    require(status in ("template", "experimental"), "status must be template or experimental")
    require(status == "experimental" or recipe.get("training_enabled") is False,
            "a template recipe cannot enable training")
    entrypoints = recipe.get("entrypoints", {}) if status == "experimental" else {}
    for name in ("train", "arrange", "audit", "diagnostics", "metrics", "pinned_base"):
        if status == "experimental":
            relative_path(entrypoints.get(name), f"entrypoints.{name}")
            require((ROOT / entrypoints[name]).is_file(), f"entrypoints.{name}: {entrypoints[name]} does not exist")
    base = recipe.get("base_model", {})
    require(base.get("repository") == "OliBomby/Mapperatorinator-v32" and base.get("gamemode") == 3,
            "the template is based on V32 mania")
    for field in ("revision", "upstream_commit"):
        require(isinstance(base.get(field), str) and bool(re.fullmatch(r"[0-9a-f]{40}", base[field])),
                f"base_model.{field}: pin a full revision")
    candidate = recipe.get("candidate", {})
    require(candidate.get("kind") == "decoder_lora" and candidate.get("adapter_path") is None
            and candidate.get("trained_steps") == 0 and candidate.get("quality_verified") is False,
            "the template must not claim trained weights or verified quality")
    objective = recipe.get("objective", {})
    require(objective.get("name") in ("arrangement", "columns"), "unsupported objective")
    number(objective.get("auxiliary_weight"), "auxiliary_weight", 0, 100)
    number(objective.get("label_smoothing"), "label_smoothing", 0, 1)
    require(objective.get("non_column_events_locked") is False,
            "a loss mask does not lock non-column events during inference")
    require(objective.get("token_range_source") == "loaded_tokenizer.MANIA_COLUMN",
            "column token IDs must come from the loaded tokenizer")
    scope = recipe.get("initial_scope", {})
    keys = scope.get("keys")
    require(isinstance(keys, list) and bool(keys) and len(set(keys)) == len(keys)
            and all(isinstance(k, int) and not isinstance(k, bool) and 2 <= k <= 18 for k in keys),
            "arrangement scope requires distinct key counts from 2 to 18; 1K has no column choice")
    require(scope.get("human_native_only") is True and scope.get("layout_required") is True
            and all(scope.get(k) is False for k in
                    ("ai_teacher", "key_conversion_augmentation", "ln_conversion_augmentation")),
            "initial data policy requires reviewed native charts and explicit layouts")
    split = recipe.get("split_policy", {})
    dev = number(split.get("dev_fraction"), "dev_fraction", 0.001, 0.999)
    final = number(split.get("final_fraction"), "final_fraction", 0.001, 0.999)
    require(dev + final < 1 and split.get("split_before_windowing") is True
            and split.get("unit") == "recording_and_chart_family", "invalid independent split policy")
    selection = recipe.get("selection_policy", {})
    require(selection.get("include_untrained_baseline") is True
            and selection.get("final_set_used_for_selection") is False
            and selection.get("checkpoint_selector_implemented") is (status == "experimental"),
            "the checkpoint selector exists only with the experiment runner; final data cannot select it")
    integration = recipe.get("integration", {})
    require(integration.get("default_model") == "v32" and all(integration.get(k) is False for k in
            ("v32_pipeline_modified", "v33_inference_enabled")),
            "V33 must remain disconnected from maniamap's V32 pipeline")
    require(integration.get("upstream_trainer_connected") is (status == "experimental"),
            "upstream_trainer_connected must match whether the experiment runner is present")


def validate_corpus(corpus: dict) -> None:
    require(corpus.get("schema_version") == 1 and corpus.get("experiment") == "maniamap-v33"
            and corpus.get("status") == "template", "unsupported corpus template identity")
    relative_path(corpus.get("data_root"), "data_root")
    require(isinstance(corpus.get("recording_groups"), list), "recording_groups must be a list")
    charts = corpus.get("charts")
    require(isinstance(charts, list), "charts must be a list")
    ids = set()
    for chart in charts:
        require(isinstance(chart, dict), "each chart must be an object")
        identity = chart.get("id")
        require(isinstance(identity, str) and bool(identity) and identity not in ids,
                "chart IDs must be nonempty and unique")
        ids.add(identity)
        relative_path(chart.get("osu_path"), "osu_path")
        relative_path(chart.get("audio_path"), "audio_path")
        keys = chart.get("keys")
        require(isinstance(keys, int) and not isinstance(keys, bool) and 1 <= keys <= 18,
                "chart keys must be 1..18")
        for field in ("osu_sha256", "audio_sha256"):
            digest = chart.get(field)
            require(digest is None or (isinstance(digest, str) and bool(re.fullmatch(r"[0-9a-f]{64}", digest))),
                    f"{field}: expected a SHA-256 or null for unverified input")
        source = chart.get("source", {})
        require(source.get("kind") in ("human_native", "converted", "synthetic", "unknown"),
                "source.kind must identify the provenance category")
        if source.get("kind") == "human_native":
            require(bool(chart.get("osu_sha256")) and bool(chart.get("audio_sha256"))
                    and bool(chart.get("layout")) and bool(source.get("url")),
                    "reviewed native chart declarations need hashes, layout and a source URL")
    splits = corpus.get("splits", {})
    require(splits.get("status") == "unassigned" and all(splits.get(k) == [] for k in ("train", "dev", "final")),
            "this template does not implement or certify a dataset split")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "validate"))
    parser.add_argument("--recipe", type=Path, default=ROOT / "recipe.json")
    parser.add_argument("--corpus", type=Path, default=ROOT / "data/corpus.template.json")
    args = parser.parse_args(argv)
    try:
        recipe, corpus = read_json(args.recipe), read_json(args.corpus)
        validate_recipe(recipe)
        validate_corpus(corpus)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print(f"V33 template validation failed: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({
        "experiment": recipe["experiment"], "status": recipe["status"],
        "template_contract_valid": True, "training_ready": False,
        "trained_weights_available": False, "default_model": "v32",
        "base_revision": recipe["base_model"]["revision"],
        "corpus_entries": len(corpus["charts"]), "verified_training_pairs": None,
        "entrypoints": recipe.get("entrypoints", {}),
        "missing_components": ["real-data audit run", "V32 diagnostics on real data", "trained adapter",
                               "human evaluation"],
        "note": "Configuration validation only. No model loaded, training started, or V32 setting changed. "
                "Runs are started by hand with the entrypoints; nothing is trained or verified yet."
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
