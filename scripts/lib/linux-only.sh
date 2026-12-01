# Sourced by maniamap's shell scripts: these are the Linux scripts (Windows has its own .ps1 versions).
case "$(uname -s)" in
  Linux) ;;
  MINGW*|MSYS*|CYGWIN*|Windows*) echo "This is the Linux script. On Windows run the .ps1 version (install.cmd / install.ps1 for the app)."; exit 1 ;;
  *) echo "maniamap runs on Linux and Windows (found: $(uname -s))."; exit 1 ;;
esac
if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null || [ -n "${WSL_DISTRO_NAME:-}" ]; then
  echo "Under WSL, install the Windows version of maniamap instead (install.cmd in the Windows release)."; exit 1
fi
