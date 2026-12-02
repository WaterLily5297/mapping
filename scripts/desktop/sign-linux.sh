#!/usr/bin/env bash
# Sign the Linux desktop packages with GPG (detached, ASCII-armoured .asc next to each file) and
# verify the signatures. Skips cleanly when no key is configured.
#
#   LINUX_GPG_PRIVATE_KEY   ASCII-armoured private key (gpg --armor --export-secret-keys KEYID)
#   LINUX_GPG_PASSPHRASE    its passphrase (empty if the key has none)
#
#   scripts/desktop/sign-linux.sh release/desktop/*.deb release/desktop/*.tar.gz
# Also writes release/desktop/maniamap-signing-key.asc (the public key) for users to import.
set -euo pipefail
if [ -z "${LINUX_GPG_PRIVATE_KEY:-}" ]; then
  echo "Linux signing skipped: LINUX_GPG_PRIVATE_KEY is not set (packages are checksummed but unsigned)."
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- Linux packages: **unsigned** (no LINUX_GPG_PRIVATE_KEY secret)" >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
export GNUPGHOME="$(mktemp -d)"
trap 'rm -rf "$GNUPGHOME"' EXIT
chmod 700 "$GNUPGHOME"
printf '%s\n' "$LINUX_GPG_PRIVATE_KEY" | gpg --batch --quiet --import
fpr="$(gpg --batch --with-colons --list-secret-keys | awk -F: '/^fpr/ {print $10; exit}')"
[ -n "$fpr" ] || { echo "no secret key found in LINUX_GPG_PRIVATE_KEY"; exit 1; }
out_dir="$(dirname "$1")"
gpg --batch --armor --export "$fpr" > "$out_dir/maniamap-signing-key.asc"
for f in "$@"; do
  gpg --batch --yes --pinentry-mode loopback --passphrase "${LINUX_GPG_PASSPHRASE:-}" \
      --local-user "$fpr" --armor --detach-sign --output "$f.asc" "$f"
  gpg --batch --verify "$f.asc" "$f"
  echo "signed $f"
done
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- Linux packages: **GPG-signed** by \`$fpr\` (detached .asc, verified)" >> "$GITHUB_STEP_SUMMARY"
exit 0
