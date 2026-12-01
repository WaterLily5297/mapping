#!/usr/bin/env bash
# Install voice and background separation (Demucs, https://github.com/facebookresearch/demucs) for
# maniamap's Editor > Sources. Everything runs on this computer.
#
#   scripts/setup-separation.sh            install or update
#   scripts/setup-separation.sh --cpu      force CPU-only PyTorch
#   MANIAMAP_SEPARATION_DIR=/path scripts/...   install somewhere else (maniamap reads the same variable)
#
# Licence: Demucs is MIT (Meta, Alexandre Defossez); the htdemucs_ft weights are published by its
# authors on Hugging Face (adefossez/HTDemucs-ft) with the code, with no separate licence of their own.
# Needs: ffmpeg (uv is downloaded if missing). Disk: ~1 GB of Python packages (CPU; more with CUDA)
# + 320 MB of weights (htdemucs_ft, safetensors, from the authors' Hugging Face repo).
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib/linux-only.sh"
DIR="${MANIAMAP_SEPARATION_DIR:-$HOME/.local/share/maniamap/Separation}"
HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
FORCE_CPU=0
while [ $# -gt 0 ]; do
  case "$1" in
    --cpu) FORCE_CPU=1 ;;
    *) echo "unknown option $1"; exit 1 ;;
  esac
  shift
done

need() { command -v "$1" >/dev/null 2>&1; }
need ffmpeg || echo "note: ffmpeg is missing (needed to read mp3/ogg songs): sudo apt install ffmpeg"
. "$(dirname "$(readlink -f "$0")")/lib/ensure-uv.sh"
ensure_uv || exit 1

echo "==> creating a Python 3.10 environment in $DIR"
mkdir -p "$DIR"
uv python install 3.10
[ -x "$DIR/.venv/bin/python" ] || uv venv -p 3.10 "$DIR/.venv"
PY="$DIR/.venv/bin/python"

TORCH_INDEX=()
if [ "$FORCE_CPU" = 1 ] || ! need nvidia-smi; then
  echo "==> no NVIDIA GPU found (or --cpu): installing CPU-only PyTorch (separation takes about half the song's length)"
  TORCH_INDEX=(--index-url https://download.pytorch.org/whl/cpu)
fi
uv pip install --python "$PY" "${TORCH_INDEX[@]}" "torch==2.10.*" "torchaudio==2.10.*"

echo "==> installing Demucs"
uv pip install --python "$PY" "demucs==4.1.*" soundfile numpy

echo "==> fetching the model (htdemucs_ft, ~320 MB)"
"$PY" "$HERE/sep/separate.py" --fetch

echo
echo "Done. Check with:   maniamap separation-status"
echo "Separate a song:    maniamap separate song.mp3 --out stems/"
echo "In the editor:      Editor > Sources > Separate voice and background"
