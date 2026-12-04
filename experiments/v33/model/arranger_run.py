"""Run the arranger over a whole chart: audio windows -> V32 encoder -> columns under LN state."""
from __future__ import annotations

import sys
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "lib"))

from arranger import Arranger, EmptyLegal, arrange_window  # noqa: E402
from arranger_data import WINDOW_MS, ChartNotes, build_window, chart_notes, collate, windows  # noqa: E402
from skeleton import ArrangementState, StateConfig, reconstruct, replace_hitobjects  # noqa: E402

SAMPLE_RATE = 16000


class StateCursor:
    """Feeds the skeleton's events to ArrangementState in order; heads wait for a decision."""

    def __init__(self, cn: ChartNotes, config: StateConfig | None = None):
        self.state = ArrangementState(cn.skeleton, config or StateConfig())
        self.events = cn.skeleton.events()
        self.pos = 0

    def _advance_to(self, note_id: int):
        while self.pos < len(self.events):
            ev = self.events[self.pos]
            if ev.kind == "head":
                if ev.note_id != note_id:
                    raise RuntimeError(f"head {ev.note_id} must be decided before {note_id}")
                return ev
            self.state.apply(ev)
            self.pos += 1
        raise RuntimeError(f"note {note_id} not found")

    def legal(self, note_id: int) -> list[int]:
        self._advance_to(note_id)
        return self.state.legal_head_columns(note_id)

    def commit(self, note_id: int, column: int):
        ev = self._advance_to(note_id)
        self.state.apply(ev, column)
        self.pos += 1


def window_samples(samples: torch.Tensor, start_ms: float) -> torch.Tensor:
    """V32's raw-audio window (zero padded) starting at start_ms."""
    n = int(round(WINDOW_MS * SAMPLE_RATE / 1000))
    s = int(round(start_ms * SAMPLE_RATE / 1000))
    out = torch.zeros(n, dtype=samples.dtype)
    lo, hi = max(s, 0), min(s + n, samples.shape[0])
    if hi > lo:
        out[lo - s: hi - s] = samples[lo:hi]
    return out


def encode_audio(v32, frames: torch.Tensor) -> torch.Tensor:
    """V32's own encoder (mel + conditioning + transformer) on (B, n_samples) raw audio."""
    out = v32.get_encoder()(frames.to(v32.device))
    return out[0] if isinstance(out, tuple) else out.last_hidden_state


@torch.no_grad()
def arrange_chart(arranger: Arranger, v32, text: str, samples: torch.Tensor, temperature: float = 0.0,
                  seed: int = 0, device: str = "cpu") -> dict:
    """Arrange every head of the chart's skeleton. Returns assignment, failures and the .osu text."""
    cn = chart_notes(text, with_targets=False)
    cursor = StateCursor(cn)
    columns: dict[int, int] = {}
    failures = []
    gen = torch.Generator().manual_seed(seed)
    arranger.eval()
    for w in windows(cn):
        item = build_window(cn, w, columns)
        if not item["snap"]:
            continue
        batch = {k: (v.to(device) if torch.is_tensor(v) else v) for k, v in collate([item]).items()}
        audio = encode_audio(v32, window_samples(samples, w["start_ms"])[None]).to(device)
        idx = item["note_index"]

        class Legal:
            def __call__(self, j):
                return cursor.legal(idx[j])

            def commit(self, j, col):
                cursor.commit(idx[j], col)
                columns[idx[j]] = col
        try:
            arrange_window(arranger, batch, audio.to(next(arranger.parameters()).dtype), Legal(), temperature, gen)
        except EmptyLegal as e:
            j = e.args[0]
            failures.append({"kind": "empty_legal_set", "note": idx[j], "time": cn.time[idx[j]]})
            break
    complete = len(columns) == len(cn.time) and not failures
    result = {"assignment": columns, "failures": failures, "complete": complete, "notes": len(cn.time)}
    if complete:
        result["osu"] = replace_hitobjects(text, reconstruct(cn.skeleton, columns), cn.keys)
    return result


def load_v32(mai: str | Path, base: str, device: str = "cpu", precision: str = "fp32", tiny: bool = False,
             tiny_metadata_dir: str | None = None):
    """Load V32 through upstream's own loader (the same path as training/inference).

    ``tiny`` (tests only) builds a random 1-layer model; its tokenizer needs a split folder
    with metadata.parquet (``tiny_metadata_dir``)."""
    sys.path.insert(0, str(HERE.parent / "run"))
    from train_v33 import compose_train_config, install_tiny_model, q, setup_upstream
    from omegaconf import OmegaConf
    mai = Path(mai).resolve()
    setup_upstream(mai)
    if tiny:
        install_tiny_model()
    import osuT5.utils as U
    from pinned_base import checkpoint_dir
    cfg = compose_train_config(mai, [f"pretrained_path={q(checkpoint_dir(base))}", "pretrained_gamemode=3", "data.gamemodes=[3]",
                                     "logging.mode=disabled", "compile=false",
                                     *([f"data.train_dataset_path={q(tiny_metadata_dir)}", "data.train_dataset_start=0",
                                       "data.train_dataset_end=1", "data.test_dataset_end=0"] if tiny_metadata_dir else [])])
    args = OmegaConf.to_object(cfg)
    model, tokenizer = U.load_model(args.pretrained_path, args, device=torch.device(device), precision=precision,
                                    attn_implementation="sdpa", eval_mode=True, gamemode=3)
    return model, tokenizer


def load_audio(path: str | Path) -> torch.Tensor:
    """Mono float audio at 16 kHz through upstream's loader (needs setup_upstream first)."""
    from osuT5.dataset.data_utils import load_audio_file
    return torch.from_numpy(load_audio_file(str(path), SAMPLE_RATE)).float()
