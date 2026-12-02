# Native desktop packages

maniamap's desktop packages carry their own Node.js runtime (an official nodejs.org build, pinned
by version and SHA-256 in `scripts/desktop/node-runtime.json`). Only ffmpeg (audio decoding) and Git
(AI setup) are needed on the machine.

| file | platform | what it is |
|---|---|---|
| `maniamap-<v>-windows-x64-setup.exe` | Windows 10/11 x64 | Inno Setup installer: per user, no admin rights, Start menu entry, `maniamap` on the user PATH, uninstaller |
| `maniamap-<v>-windows-x64-desktop.zip` | Windows 10/11 x64 | portable folder, `bin\maniamap.cmd` |
| `maniamap_<v>_amd64.deb` | Debian / Ubuntu x64 | `/opt/maniamap`, `/usr/bin/maniamap`, applications-menu entry, `Recommends: ffmpeg` |
| `maniamap-<v>-linux-x64-desktop.tar.gz` | Linux x64 (glibc 2.28+) | portable folder, `bin/maniamap` |

Each has a `.sha256`. `maniamap update` in a desktop package only checks for a new version and
points to the new installer, because the installer or the package manager owns the files.

## Layout

```
maniamap-<v>/
  app/                  dist/, assets/, runtime scripts, licences (same as the release packages)
  runtime/node[.exe]    bundled Node.js, with runtime/LICENSE
  bin/maniamap(.cmd)    command-line launcher
  bin/maniamap-desktop  (Linux) menu launcher: editor, log in ~/.local/state/maniamap/app.log
  maniamap-launch.vbs   (Windows) Start menu launcher without a console window
  desktop-package.json  version, target, Node.js version, commit
```

## Building locally

```sh
npm ci && npm run build
scripts/desktop/build-linux.sh                    # Linux: .deb + tar.gz in release/desktop
pwsh scripts/desktop/build-windows.ps1            # Windows: setup.exe + zip (needs Inno Setup 6)
node scripts/desktop/stress.mjs --cmd /usr/bin/maniamap   # memory/runtime stress on an installed build
```

## CI

`.github/workflows/desktop.yml` runs on every push and pull request (from CI) and after a release is
created (from Release, which uploads the files to that release). For each OS it:

1. builds the packages from the pinned runtime;
2. signs them when the secrets below exist (otherwise skips signing, says so in the job summary, and
   runs a self-test of the signing path with a throwaway key or certificate whose output is discarded);
3. proves the portable package runs with no system Node.js (a clean `debian:12-slim` container on
   Linux; Node removed from PATH on Windows);
4. installs the `.deb` / `setup.exe` the way a user would and checks the command, menu entry and PATH;
5. runs `scripts/desktop/stress.mjs`: a 6-minute dense stereo song through `vibe` (7K, and 18K at
   44.1 kHz), `automap --engine rules`, `feel`, `sr`, plus 200 editor requests and a clean quit. Each
   process has its V8 heap capped (`heapMb`) and must stay within the wall-time and peak-RSS budgets
   in `scripts/desktop/stress-budgets.json`;
6. uninstalls and checks nothing is left on PATH or in the menu.

## Code signing secrets

Add these as repository secrets (Settings → Secrets and variables → Actions). Signing runs only when
they are set; without them the packages are built unsigned and the job still passes.

| secret | used for | value |
|---|---|---|
| `WINDOWS_CERT_PFX_BASE64` | Authenticode (setup.exe and its uninstaller) | base64 of the code-signing `.pfx` (certificate + private key): `[Convert]::ToBase64String([IO.File]::ReadAllBytes('cert.pfx'))` or `base64 -w0 cert.pfx` |
| `WINDOWS_CERT_PASSWORD` | Authenticode | the `.pfx` password |
| `WINDOWS_TIMESTAMP_URL` | Authenticode (optional) | RFC 3161 timestamp server; default `http://timestamp.digicert.com` |
| `LINUX_GPG_PRIVATE_KEY` | detached `.asc` signatures for the `.deb` and `.tar.gz` | `gpg --armor --export-secret-keys <KEYID>` |
| `LINUX_GPG_PASSPHRASE` | GPG | the key's passphrase (leave empty if none) |

Notes:
- A Windows certificate whose private key lives only on a hardware token or in a cloud HSM (required
  for most certificates issued since June 2023) cannot be exported as a `.pfx`. That needs a signing
  service step (for example Azure Trusted Signing or the CA's cloud signing tool) in place of the
  `.pfx` path in `scripts/desktop/build-windows.ps1`.
- Linux users verify with `gpg --import maniamap-signing-key.asc && gpg --verify maniamap_<v>_amd64.deb.asc`.
- Secrets are not passed to pull requests from forks, so those build unsigned.
