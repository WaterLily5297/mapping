#!/usr/bin/env python3
"""
Voice and background separation for maniamap (Editor > Sources), with Demucs (MIT licence,
https://github.com/facebookresearch/demucs). Runs on this computer; nothing is uploaded.

    .venv/bin/python separate.py SONG --out DIR [--parts voice|all|instruments] [--model htdemucs_ft] [--device auto|cpu|cuda] [--shifts 1]
    .venv/bin/python separate.py --fetch [--parts instruments]     download the model once (setup does this)

The model files are kept in the install folder (DIR/models, next to .venv), not in a shared cache.

--parts voice (default): only the fine-tuned vocal model of the bag runs (a quarter of the work).
  DIR/vocals.flac      the human voice
  DIR/background.flac  everything else: the mix minus the vocals, so vocals + background add up to
                       the song exactly (same length, same sample rate, same channels)
--parts all: every model runs, and drums.flac, bass.flac and other.flac are written too
  (background.flac is still the mix minus the vocals).
--parts instruments: the 6-part model (htdemucs_6s) runs and writes drums, bass, guitar, piano,
  vocals and other (synthesizers and the rest) for instrument tracking; background.flac too.
  Its model (~55 MB) is fetched on first use when it is not here yet.

Prints "SEP-PROGRESS <0..1>" while it works, "SEP-OUTPUT <path>" for each file written, and
"SEP-INFO <json>" (model, device, seconds) at the end. Reads any format ffmpeg reads.
"""
import argparse
import json
import os
import subprocess
import sys
import time

# the model files live in the install folder: <install>/.venv is sys.prefix, so <install>/models
MODELS = os.path.join(os.path.dirname(os.path.abspath(sys.prefix)), "models")
os.environ.setdefault("HF_HUB_CACHE", MODELS)
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
def _cached(repo: str) -> bool:
    d = os.path.join(MODELS, "models--" + repo.replace("/", "--"), "snapshots")
    return os.path.isdir(d) and len(os.listdir(d)) > 0
_want = "adefossez/HTDemucs-6s" if "instruments" in sys.argv else "adefossez/HTDemucs-ft"
if "--fetch" not in sys.argv and os.path.exists(os.path.join(MODELS, "READY")) and _cached(_want):
    # the model is here: separate without contacting anyone
    os.environ["HF_HUB_OFFLINE"] = "1"

import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model, BagOfModels
from demucs.pretrained import get_model


def log(*a):
    print(*a, flush=True)


def read_audio(path: str, sr: int, channels: int) -> np.ndarray:
    """(channels, samples) float32 at sr; soundfile for wav/flac/ogg, ffmpeg for the rest."""
    try:
        x, rate = sf.read(path, dtype="float32", always_2d=True)
        if rate == sr:
            x = x.T
            return np.repeat(x, channels, axis=0)[:channels] if x.shape[0] < channels else x[:channels]
    except Exception:
        pass
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", str(channels), "-ar", str(sr), "-"],
                         check=True, stdout=subprocess.PIPE).stdout
    return np.frombuffer(raw, dtype="<f4").reshape(-1, channels).T.copy()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", nargs="?")
    ap.add_argument("--out")
    ap.add_argument("--fetch", action="store_true", help="download the model and exit")
    ap.add_argument("--parts", choices=["voice", "all", "instruments"], default="voice")
    ap.add_argument("--model", default="htdemucs_ft")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--shifts", type=int, default=1)
    a = ap.parse_args()
    t0 = time.time()
    device = ("cuda" if torch.cuda.is_available() else "cpu") if a.device == "auto" else a.device
    if a.parts == "instruments":
        a.model = "htdemucs_6s"
    model = get_model(a.model)
    model.eval()
    if a.fetch:
        os.makedirs(MODELS, exist_ok=True)
        with open(os.path.join(MODELS, "READY"), "w") as f:
            f.write(a.model + "\n")
        log(f"SEP-READY {a.model} in {MODELS}")
        return
    if not a.audio or not a.out:
        ap.error("give the song and --out DIR (or --fetch)")
    sources = list(model.sources)
    vi = sources.index("vocals")
    if a.parts == "voice" and isinstance(model, BagOfModels):
        # the bag's model weighted most for vocals (htdemucs_ft: one fine-tuned model per part)
        weights = model.weights if model.weights is not None else [[1.0] * len(sources)] * len(model.models)
        best = max(range(len(model.models)), key=lambda i: weights[i][vi])
        run = model.models[best]
    else:
        run = model
    mix = read_audio(a.audio, model.samplerate, model.audio_channels)
    wav = torch.from_numpy(mix)
    # Demucs works on a normalised signal; the result is scaled back
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    x = ((wav - mean) / std)[None]

    class Progress:
        """apply_model reports through tqdm when progress=True; turn its updates into SEP-PROGRESS lines"""
        def __init__(self, it, **kw):
            self.it = list(it)
        def __iter__(self):
            n = max(1, len(self.it))
            for i, v in enumerate(self.it):
                log(f"SEP-PROGRESS {i / n:.3f}")
                yield v
            log("SEP-PROGRESS 1.000")

    import demucs.apply as dapply
    dapply.tqdm.tqdm = Progress  # demucs calls tqdm.tqdm(futures, ...) for its progress
    with torch.no_grad():
        out = apply_model(run, x.to(device), shifts=a.shifts, split=True, overlap=0.25, progress=True, device=device)[0]
    out = out.cpu() * std + mean
    run_sources = list(run.sources)
    vocals = out[run_sources.index("vocals")]
    background = wav - vocals  # exactly the rest of the song
    os.makedirs(a.out, exist_ok=True)

    def write(name: str, t: torch.Tensor) -> None:
        p = os.path.join(a.out, f"{name}.flac")
        sf.write(p, np.clip(t.numpy().T, -1, 1), model.samplerate, subtype="PCM_16")
        log(f"SEP-OUTPUT {p}")

    write("vocals", vocals)
    write("background", background)
    if a.parts in ("all", "instruments"):
        for name in ("drums", "bass", "guitar", "piano", "other"):
            if name in run_sources:
                write(name, out[run_sources.index(name)])
    log("SEP-INFO " + json.dumps({"model": a.model, "parts": a.parts, "device": device, "seconds": round(time.time() - t0, 1),
                                  "samplerate": model.samplerate, "duration": round(wav.shape[1] / model.samplerate, 2)}))


if __name__ == "__main__":
    main()
