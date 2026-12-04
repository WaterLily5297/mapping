"""Score existing osu!mania candidates with Mapperatorinator's teacher-forced critic."""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import defaultdict
from contextlib import redirect_stdout
from pathlib import Path
from statistics import median


CONDITION_KEYS = {
    "keycount", "difficulty", "hold_note_ratio", "scroll_speed_ratio", "year", "cfg_scale",
    "device", "lookback", "lookahead", "seed", "descriptors", "negative_descriptors",
    "start_time", "end_time", "lora_path", "mapper_id",
}


def upstream_checkout() -> Path:
    root = os.environ.get("MAPPERATORINATOR_DIR")
    if not root or not Path(root, "inference.py").is_file():
        raise ValueError("Set MAPPERATORINATOR_DIR to the Mapperatorinator checkout.")
    return Path(root).resolve()


def inference_args(cli: argparse.Namespace, upstream: Path):
    # Importing inference registers the same Hydra config as the generation CLI.
    from hydra import compose, initialize_config_dir
    from inference import compile_default_args, compile_device_and_seed
    from omegaconf import OmegaConf

    defaults = [
        "gamemode=3", "hitsounded=false", "lookback=0.2", "lookahead=0.7", "year=2023",
        "hold_note_ratio=0.1", "scroll_speed_ratio=0", "seed=1",
        f"keycount={cli.keys}", f"difficulty={cli.difficulty}", f"device={cli.device}",
    ]
    if cli.model_path:
        defaults.append(f"model_path={json.dumps(cli.model_path)}")
    for override in cli.override:
        name, equals, _ = override.partition("=")
        if not equals or name not in CONDITION_KEYS:
            raise ValueError(f"Unsupported critic override: {override}")
    with initialize_config_dir(config_dir=str(upstream / "configs" / "inference"), version_base="1.1"):
        args = OmegaConf.to_object(compose(config_name=cli.model, overrides=defaults + cli.override))
    args.audio_path = str(cli.audio)
    args.start_time = cli.start if args.start_time is None else args.start_time
    args.end_time = cli.end if args.end_time is None else args.end_time
    args.max_batch_size = 1
    args.use_server = False
    compile_device_and_seed(args, verbose=True)
    compile_default_args(args, verbose=False)
    if not 1 <= args.keycount <= 18 or not math.isfinite(args.difficulty):
        raise ValueError("Critic requires 1–18 keys and a finite model difficulty.")
    if args.lookback < 0 or args.lookahead < 0 or args.lookback + args.lookahead >= 1:
        raise ValueError("Critic windows require nonnegative lookback/lookahead with a sum below 1.")
    if (args.train.data.src_seq_len - 1) * args.train.data.hop_length * (1 - args.lookback - args.lookahead) < 1:
        raise ValueError("Critic window stride is smaller than one audio sample.")
    return args


def score_candidates(args, beatmaps: list[Path], *, model, tokenizer,
                     start: int | None = None, end: int | None = None) -> list[dict]:
    import torch
    from inference import get_config
    from osuT5.osuT5.event import ContextType, EventType
    from osuT5.osuT5.inference import Preprocessor, Processor
    from slider import Beatmap

    scored_types = (EventType.CIRCLE, EventType.HOLD_NOTE, EventType.HOLD_NOTE_END, EventType.MANIA_COLUMN)

    class SurprisalProcessor(Processor):
        """Record only the MAP token probabilities omitted from ai_mod's return value."""

        def __init__(self):
            super().__init__(args, model, tokenizer)
            self.absolute = []

        def get_context_tokens(self, context, max_token_length=None, add_type_end=True):
            # Generation leaves the final EOS for the model to emit. ai_mod instead
            # locates every teacher-forced context by both of its boundary tokens.
            return super().get_context_tokens(context, max_token_length,
                                              add_type_end=add_type_end or context["finished"])

        def model_forward(self, model_kwargs):
            logits = super().model_forward(model_kwargs)
            prompts = model_kwargs["decoder_input_ids"]
            if not self.add_out_context_types or logits.shape[:2] != prompts.shape:
                raise ValueError("The critic requires V32's typed MAP context and aligned logits.")
            for prompt, frame_logits in zip(prompts, logits):
                lo, hi = self._get_token_context(
                    prompt, tokenizer.context_sos[ContextType.MAP], tokenizer.context_eos[ContextType.MAP],
                    strict=True,
                )
                tokens = prompt[lo:hi]
                keep = torch.zeros_like(tokens, dtype=torch.bool)
                for kind in scored_types:
                    keep |= (tokens >= tokenizer.event_start[kind]) & (tokens < tokenizer.event_end[kind])
                values = torch.full(tokens.shape, math.nan)
                if keep.any():
                    # The logit at position i predicts the token at position i+1.
                    rows = frame_logits[lo - 1:hi - 1][keep]
                    log_p = rows.log_softmax(dim=-1).gather(1, tokens[keep, None]).squeeze(1)
                    values[keep] = -(log_p.exp() + 1e-10).log2()
                self.absolute.append(values.tolist())
            return logits

        def summarize(self, context: dict, frame_times) -> dict:
            times = context["event_times"]
            if len(self.absolute) != len(frame_times):
                raise ValueError("Critic did not receive one logit sequence per audio frame.")
            absolute = [math.nan] * len(times)
            for i, (frame_time, values) in enumerate(zip(frame_times.tolist(), self.absolute)):
                first, last = self._get_events_time_range(times, frame_time, frame_time + self.miliseconds_per_sequence)
                if len(values) != last - first:
                    raise ValueError("MAP token probabilities do not match the parsed audio window.")
                # Use the same overlapping-window ownership as ai_mod's relative scores.
                lo = frame_time + (self.lookback_time if i else 0)
                hi = frame_time + (self.lookahead_max_time if i + 1 < len(frame_times) else self.miliseconds_per_sequence)
                left, right = self._get_events_time_range(times[first:last], lo, hi)
                absolute[first + left:first + right] = values[left:right]

            by_type = defaultdict(list)
            for event, time, raw, relative in zip(context["events"], times, absolute, context["surprisals"]):
                if event.type not in scored_types or not math.isfinite(raw):
                    continue
                if (start is None or time >= start) and (end is None or time < end):
                    by_type[event.type.value].append((raw, float(relative)))

            def means(values):
                n = len(values)
                absolute_values = [raw for raw, _ in values]
                return {
                    "mean_surprisal": math.fsum(absolute_values) / n if n else None,
                    "median_surprisal": median(absolute_values) if n else None,
                    "mean_relative_surprisal": math.fsum(relative for _, relative in values) / n if n else None,
                    "tokens": n,
                }

            return {
                **means([pair for values in by_type.values() for pair in values]),
                "by_type": {kind: means(values) for kind, values in by_type.items()},
            }

    preprocessor = Preprocessor(args, parallel=False)
    samples = preprocessor.load(args.audio_path)
    if not len(samples):
        raise ValueError("The critic requires nonempty audio.")
    sequences = preprocessor.segment(samples)
    generation, _ = get_config(args)
    processor = SurprisalProcessor()
    results = []
    with torch.inference_mode():
        for path in beatmaps:
            beatmap = Beatmap.from_path(path)
            if beatmap.mode != 3 or beatmap.circle_size != args.keycount:
                raise ValueError(f"Expected a {args.keycount}K osu!mania candidate: {path}")
            processor.absolute.clear()
            contexts = processor.ai_mod(sequences=sequences, generation_config=generation,
                                        beatmap_path=str(path), verbose=False)
            context = next(context for context in contexts if context["context_type"] == ContextType.MAP)
            results.append(processor.summarize(context, sequences[1]))
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", type=Path, required=True)
    parser.add_argument("--osu", type=Path, action="extend", nargs="+", required=True)
    parser.add_argument("--start", type=int, help="First scored millisecond, inclusive")
    parser.add_argument("--end", type=int, help="Last boundary in milliseconds, exclusive")
    parser.add_argument("--model", choices=["v32", "v32-mini"], default="v32")
    parser.add_argument("--model-path", help="Optional local model directory or Hugging Face model ID")
    parser.add_argument("--keys", type=int, default=4)
    parser.add_argument("--difficulty", type=float, default=3.5, help="Model difficulty in osu! stars")
    parser.add_argument("--device", choices=["cpu", "cuda", "mps", "auto"], default="cpu")
    parser.add_argument("--override", action="append", default=[], metavar="NAME=VALUE",
                        help="Mapperatorinator conditioning or window override")
    cli = parser.parse_args()
    if not cli.audio.is_file() or any(not path.is_file() or path.suffix.lower() != ".osu" for path in cli.osu):
        parser.error("Provide an audio file and existing .osu candidate files.")
    if ((cli.start is not None and cli.start < 0) or (cli.end is not None and cli.end <= (cli.start or 0))):
        parser.error("Require 0 <= start < end for bounded scoring.")

    with redirect_stdout(sys.stderr):
        upstream = upstream_checkout()
        sys.path.insert(0, str(upstream))
        from inference import load_model_with_server, setup_inference_environment
        from osuT5.osuT5.utils import resolve_model_checkpoint_path

        args = inference_args(cli, upstream)
        setup_inference_environment(args.seed)
        checkpoint = args.model_path
        auto_select = args.auto_select_gamemode_model
        if Path(checkpoint).is_dir():
            # Resolve a local gamemode directory first. Passing it back as an already
            # selected checkpoint makes the pinned loader use an empty HF subfolder.
            checkpoint, _ = resolve_model_checkpoint_path(checkpoint, gamemode=3,
                                                          auto_select_gamemode_model=auto_select)
            auto_select = False
        model, tokenizer = load_model_with_server(
            checkpoint, args.train, args.device, use_server=False, precision=args.precision,
            attn_implementation=args.attn_implementation, lora_path=args.lora_path, gamemode=3,
            auto_select_gamemode_model=auto_select,
        )
        results = score_candidates(args, cli.osu, model=model, tokenizer=tokenizer, start=cli.start, end=cli.end)
    for result in results:
        print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
