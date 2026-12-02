#!/usr/bin/env bash
# Native Linux desktop packages with the bundled Node.js runtime (no system Node.js needed):
#   release/desktop/maniamap-<version>-linux-x64-desktop.tar.gz   portable folder (bin/maniamap)
#   release/desktop/maniamap_<version>_amd64.deb                  Debian/Ubuntu package (/opt/maniamap,
#                                                                 /usr/bin/maniamap, applications-menu entry)
# each with a .sha256 file. Run `npm run build` first. Signing is a separate step (sign-linux.sh).
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/../lib/linux-only.sh"
cd "$(dirname "$(readlink -f "$0")")/../.."
VERSION="$(node -p 'require("./package.json").version')"
OUT=release/desktop
STAGE="$OUT/stage-linux"
rm -rf "$STAGE"
mkdir -p "$OUT" "$STAGE"
dir="$(node scripts/desktop/stage.mjs linux-x64 "$STAGE" | tail -1)"
name="$(basename "$dir")"

# 1. portable tar.gz
tgz="$OUT/$name-linux-x64-desktop.tar.gz"
tar -C "$STAGE" --owner=0 --group=0 --numeric-owner -czf "$tgz" "$name"

# 2. .deb
root="$STAGE/deb"
mkdir -p "$root/DEBIAN" "$root/opt" "$root/usr/bin" "$root/usr/share/applications" "$root/usr/share/icons/hicolor/scalable/apps" "$root/usr/share/doc/maniamap"
cp -r "$dir" "$root/opt/maniamap"
ln -s /opt/maniamap/bin/maniamap "$root/usr/bin/maniamap"
cp assets/maniamap.svg "$root/usr/share/icons/hicolor/scalable/apps/maniamap.svg"
cp packaging/linux/maniamap.desktop "$root/usr/share/applications/maniamap.desktop"
cp LICENSE "$root/usr/share/doc/maniamap/copyright"
size="$(du -sk "$root" | cut -f1)"
sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/$size/" packaging/linux/control > "$root/DEBIAN/control"
deb="$OUT/maniamap_${VERSION}_amd64.deb"
dpkg-deb --root-owner-group -Zxz --build "$root" "$deb" >/dev/null

( cd "$OUT" && for f in "$(basename "$tgz")" "$(basename "$deb")"; do sha256sum "$f" > "$f.sha256"; done )
rm -rf "$STAGE"
for f in "$tgz" "$deb"; do echo "==> $f ($(du -h "$f" | cut -f1))"; done
