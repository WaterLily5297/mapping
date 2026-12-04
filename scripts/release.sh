#!/usr/bin/env bash
# Build the release package: a prebuilt maniamap that needs only Node.js 20+ to install.
#   scripts/release.sh            -> release/maniamap-<version>-linux.tar.gz and
#                                    release/maniamap-<version>-windows.zip (+ .sha256 each)
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib/linux-only.sh"
cd "$(dirname "$(readlink -f "$0")")/.."
VERSION="$(node -p 'require("./package.json").version')"
NAME="maniamap-$VERSION"
OUT="release/$NAME"
echo "==> building maniamap $VERSION"
npm run build --silent
rm -rf "$OUT" "release/$NAME-linux.tar.gz" "release/$NAME-windows.zip"
mkdir -p "$OUT/scripts"
cp -r dist assets install.sh LICENSE THIRD_PARTY_NOTICES.md README.md CHANGELOG.md package.json "$OUT/"
# runtime scripts only (engine setup, LoRA training, MuG runner); not the benchmarks or tests
cp -r scripts/lib scripts/lora scripts/mug scripts/sep scripts/rerank scripts/setup-mapperatorinator.sh scripts/setup-mug-diffusion.sh scripts/setup-separation.sh "$OUT/scripts/"
find "$OUT" -name '__pycache__' -prune -exec rm -rf {} +
tar -C release -czf "release/$NAME-linux.tar.gz" "$NAME"
( cd release && sha256sum "$NAME-linux.tar.gz" > "$NAME-linux.tar.gz.sha256" )
rm -rf "$OUT"
echo "==> release/$NAME-linux.tar.gz ($(du -h "release/$NAME-linux.tar.gz" | cut -f1))"

# Windows: the same prebuilt app with the PowerShell installer and setup scripts
mkdir -p "$OUT/scripts/lib"
cp -r dist assets install.ps1 install.cmd LICENSE THIRD_PARTY_NOTICES.md README.md CHANGELOG.md package.json "$OUT/"
cp -r scripts/lora scripts/mug scripts/sep scripts/rerank scripts/setup-mapperatorinator.ps1 scripts/setup-mug-diffusion.ps1 scripts/setup-separation.ps1 "$OUT/scripts/"
cp scripts/lib/ensure-uv.ps1 "$OUT/scripts/lib/"
find "$OUT" -name '__pycache__' -prune -exec rm -rf {} +
node scripts/lib/make-zip.mjs "$OUT" "release/$NAME-windows.zip"
( cd release && sha256sum "$NAME-windows.zip" > "$NAME-windows.zip.sha256" )
rm -rf "$OUT"
echo "==> release/$NAME-windows.zip ($(du -h "release/$NAME-windows.zip" | cut -f1))"
