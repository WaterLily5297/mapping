"""Column-focused training objectives for Mapperatorinator LoRA experiments.

The decoder inputs and labels supplied by Mapperatorinator are already shifted
and aligned. This module never shifts or edits either tensor. A column token is
an event target, not a note: LN heads, releases and sustain events can each have
a column token. Training these targets changes model parameters and can change
other generated events; it does not enforce fixed timing, density or durations.

The ``arrangement`` recipe combines independently normalized column and other
event cross-entropies. Its default auxiliary weight is an experimental setting,
not an empirically established optimum. No upstream module is patched here.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping
from numbers import Integral, Real
from typing import Any

import torch
from torch import Tensor, nn
from torch.nn import functional as F


IGNORE_INDEX = -100
_DECODER_PREFIX = "transformer.model.decoder"
_DECODER_ATTENTION = re.compile(
    r"transformer\.model\.decoder\.layers\.[0-9]+\.(?:self_attn|cross_attn)\.(?:Wq|Wkv|Wqkv|Wo)"
)


def _validate_range(column_range: tuple[int, int], vocab_size: int | None = None) -> tuple[int, int]:
    if not isinstance(column_range, (tuple, list)) or len(column_range) != 2:
        raise ValueError("column_range must contain a start and an exclusive end")
    start, end = column_range
    if any(isinstance(value, bool) or not isinstance(value, Integral) for value in (start, end)):
        raise ValueError("token range bounds must be integers")
    start, end = int(start), int(end)
    if start < 0 or end <= start:
        raise ValueError("token range must be nonempty with 0 <= start < end")
    if vocab_size is not None and end > vocab_size:
        raise ValueError("token range extends beyond the output vocabulary")
    return start, end


def _validate_objective(objective: str, auxiliary_weight: float, label_smoothing: float) -> None:
    if objective not in {"columns", "arrangement"}:
        raise ValueError("objective must be 'columns' or 'arrangement'")
    for name, value in (("auxiliary_weight", auxiliary_weight), ("label_smoothing", label_smoothing)):
        if isinstance(value, bool) or not isinstance(value, Real) or not math.isfinite(value):
            raise ValueError(f"{name} must be a finite number")
    if auxiliary_weight < 0:
        raise ValueError("auxiliary_weight must be nonnegative")
    if not 0 <= label_smoothing <= 1:
        raise ValueError("label_smoothing must be between 0 and 1")


def get_token_range(tokenizer: Any, event_type: Any) -> tuple[int, int]:
    """Read and validate an output-event range; ``event_end`` is exclusive.

    Pass the installed upstream ``EventType.MANIA_COLUMN`` enum member instead
    of assuming token IDs, which can differ between checkpoints.
    """
    try:
        bounds = (tokenizer.event_start[event_type], tokenizer.event_end[event_type])
    except (AttributeError, KeyError, TypeError) as exc:
        raise ValueError(f"tokenizer has no output token range for {event_type!r}") from exc
    vocab_size = getattr(tokenizer, "vocab_size_out", None)
    if vocab_size is not None:
        if isinstance(vocab_size, bool) or not isinstance(vocab_size, Integral) or vocab_size <= 0:
            raise ValueError("tokenizer.vocab_size_out must be a positive integer")
        vocab_size = int(vocab_size)
    return _validate_range(bounds, vocab_size)


def decoder_target_modules(model: nn.Module) -> list[str]:
    """Find existing decoder attention Linear modules before PEFT injection.

    Full module names prevent short projection names from also selecting the
    audio encoder. Fail on an unsupported backbone instead of silently training
    a different set of parameters. PEFT's trainable-parameter audit should still
    run after injection; this function only discovers targets.
    """
    targets = [
        name
        for name, module in model.named_modules()
        if _DECODER_ATTENTION.fullmatch(name)
        and isinstance(module, nn.Linear)
    ]
    if not targets:
        raise ValueError(f"no supported decoder attention Linear targets under {_DECODER_PREFIX}")
    return sorted(targets)


def compute_arrangement_loss(
    logits: Tensor,
    labels: Tensor,
    *,
    column_range: tuple[int, int],
    objective: str = "arrangement",
    auxiliary_weight: float = 1.0,
    label_smoothing: float = 0.0,
    sample_weights: Tensor | None = None,
) -> tuple[Tensor, dict[str, Tensor]]:
    """Score already aligned ``[batch, time, vocabulary]`` logits and labels.

    Both column and other-event CE use the full output vocabulary. ``columns``
    uses only the column mean; ``arrangement`` adds ``auxiliary_weight`` times
    the other-event mean. Ignored labels (-100) contribute to neither mean.

    Optional nonnegative finite ``[batch]`` sample weights scale numerators;
    denominators remain counts of nonignored target tokens, matching upstream
    weighting semantics. All-zero effective supervision raises rather than
    allowing a zero-loss optimizer step. Columns-only batches without any
    column targets also raise. Arrangement batches without columns can train
    their other targets when the auxiliary weight is positive.

    Computation uses float32. Detached sums and integer counts are returned for
    token-weighted aggregation across development batches; do not average batch
    means when a corpus-level CE is required. Zero-count component means are
    reported as zero and must be interpreted together with their counts.
    """
    _validate_objective(objective, auxiliary_weight, label_smoothing)
    if not isinstance(logits, Tensor) or logits.ndim != 3 or not logits.is_floating_point():
        raise ValueError("logits must be a floating-point [batch, time, vocabulary] tensor")
    if not isinstance(labels, Tensor) or labels.ndim != 2 or labels.dtype != torch.long:
        raise ValueError("labels must be an int64 [batch, time] tensor")
    if labels.shape != logits.shape[:2] or labels.device != logits.device:
        raise ValueError("labels and logits must have matching batch/time shapes and devices")
    if logits.shape[-1] < 1:
        raise ValueError("logits must have a nonempty output vocabulary")
    start, end = _validate_range(column_range, logits.shape[-1])

    valid = labels.ne(IGNORE_INDEX)
    if ((labels.lt(0) | labels.ge(logits.shape[-1])) & valid).any().item():
        raise ValueError("labels contain a target outside the output vocabulary")
    columns = valid & labels.ge(start) & labels.lt(end)
    others = valid & ~columns
    column_count, other_count, full_count = columns.sum(), others.sum(), valid.sum()
    if full_count.item() == 0:
        raise ValueError("batch has no valid target labels")
    if objective == "columns" and column_count.item() == 0:
        raise ValueError("columns objective batch has no column targets")

    active = columns | (others if objective == "arrangement" and auxiliary_weight > 0 else False)
    if not active.any().item():
        raise ValueError("batch has no active targets for the configured objective")

    weights = None
    if sample_weights is not None:
        if not isinstance(sample_weights, Tensor) or sample_weights.ndim != 1 or sample_weights.shape[0] != labels.shape[0]:
            raise ValueError("sample_weights must be a [batch] tensor")
        weights = sample_weights.detach().to(device=logits.device, dtype=torch.float32)
        if not torch.isfinite(weights).all().item() or weights.lt(0).any().item():
            raise ValueError("sample_weights must be finite and nonnegative")
        if (weights * active.sum(dim=1)).sum().item() <= 0:
            raise ValueError("active targets have zero total sample weight")

    per_token = F.cross_entropy(
        logits.float().transpose(1, 2),
        labels,
        reduction="none",
        ignore_index=IGNORE_INDEX,
        label_smoothing=float(label_smoothing),
    )
    if weights is not None:
        per_token = per_token * weights.unsqueeze(1)

    column_sum = (per_token * columns).sum()
    other_sum = (per_token * others).sum()
    full_sum = column_sum + other_sum
    if not torch.isfinite(full_sum).item():
        raise ValueError("non-finite cross-entropy; check model logits and sample weights")
    column_ce = column_sum / column_count.clamp_min(1)
    other_ce = other_sum / other_count.clamp_min(1)
    full_ce = full_sum / full_count
    loss = column_ce if objective == "columns" else column_ce + float(auxiliary_weight) * other_ce
    if not torch.isfinite(loss).item():
        raise ValueError("non-finite objective loss")

    stats = {
        "loss": loss,
        "column_ce": column_ce,
        "other_ce": other_ce,
        "full_ce": full_ce,
        "column_sum": column_sum,
        "column_count": column_count,
        "other_sum": other_sum,
        "other_count": other_count,
        "full_sum": full_sum,
        "full_count": full_count,
    }
    return loss, {name: value.detach() for name, value in stats.items()}


def make_training_forward(
    *,
    column_range: tuple[int, int],
    objective: str = "arrangement",
    auxiliary_weight: float = 1.0,
    label_smoothing: float = 0.0,
) -> Callable[[nn.Module, Mapping[str, Any]], tuple[Tensor, dict[str, Tensor]]]:
    """Build the upstream ``train_utils.forward(model, batch)`` replacement.

    The caller installs this function. Upstream ``forward_eval`` and its
    original labels/column accuracy remain untouched. The model receives the
    original decoder inputs, without labels, to avoid computing the old loss
    or dividing by zero inside the upstream model on an empty target mask.
    """
    column_range = _validate_range(column_range)
    _validate_objective(objective, auxiliary_weight, label_smoothing)

    def forward(model: nn.Module, batch: Mapping[str, Any]) -> tuple[Tensor, dict[str, Tensor]]:
        if "labels" not in batch or "decoder_input_ids" not in batch:
            raise ValueError("training batch must contain labels and decoder_input_ids")
        model_inputs = {name: value for name, value in batch.items() if name not in {"labels", "sample_weights"}}
        outputs = model(**model_inputs)
        logits = getattr(outputs, "logits", None)
        if logits is None and isinstance(outputs, Mapping):
            logits = outputs.get("logits")
        return compute_arrangement_loss(
            logits,
            batch["labels"],
            column_range=column_range,
            objective=objective,
            auxiliary_weight=auxiliary_weight,
            label_smoothing=label_smoothing,
            sample_weights=batch.get("sample_weights"),
        )

    return forward
