# Install Mapperatorinator (https://github.com/OliBomby/Mapperatorinator, MIT) for maniamap's AI mapper (Windows).
#
#   scripts\setup-mapperatorinator.ps1            install or update
#   scripts\setup-mapperatorinator.ps1 --cpu      force CPU-only PyTorch (small download, slower generation)
#   $env:MAPPERATORINATOR_DIR = 'D:\path'         install somewhere else (maniamap reads the same variable)
#
# Needs: git and ffmpeg (winget install Git.Git Gyan.FFmpeg). uv (Python manager) is downloaded if missing.
# Disk: about 1 GB (CPU) or 5 GB (NVIDIA CUDA) for Python packages, plus 0.9 GB for the mania model.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 started from PowerShell 7 inherits PS7's module path, which breaks
# cmdlets like Get-FileHash and Expand-Archive: use 5.1's own module folders.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'WindowsPowerShell\Modules'), (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $env:SystemRoot 'system32\WindowsPowerShell\v1.0\Modules')) -join ';'
}
. (Join-Path $PSScriptRoot 'lib\ensure-uv.ps1')
$Dir = if ($env:MAPPERATORINATOR_DIR) { $env:MAPPERATORINATOR_DIR } else { Join-Path $env:LOCALAPPDATA 'maniamap\Mapperatorinator' }
$ForceCpu = $args -contains '--cpu' -or $args -contains '-cpu'

try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Host "git is missing: winget install Git.Git"; exit 1 }
  if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Host "note: ffmpeg is missing (needed to read audio): winget install Gyan.FFmpeg" }
  if (-not (Ensure-Uv)) { exit 1 }

  Remove-Item -Force (Join-Path $Dir '.maniamap-setup-complete') -ErrorAction SilentlyContinue
  if (Test-Path (Join-Path $Dir '.git')) {
    Write-Host "==> updating $Dir"
    Invoke-Checked git -C $Dir pull --ff-only
  } else {
    Write-Host "==> cloning Mapperatorinator into $Dir"
    New-Item -ItemType Directory -Force -Path (Split-Path $Dir) | Out-Null
    Invoke-Checked git clone --depth 1 https://github.com/OliBomby/Mapperatorinator.git $Dir
  }

  Write-Host "==> creating a Python 3.10 environment"
  Invoke-Checked uv python install 3.10
  $Py = Join-Path $Dir '.venv\Scripts\python.exe'
  if (-not (Test-Path $Py)) { Invoke-Checked uv venv -p 3.10 (Join-Path $Dir '.venv') }

  $torchIndex = @()
  if ($ForceCpu -or -not (Get-Command nvidia-smi -ErrorAction SilentlyContinue)) {
    Write-Host "==> no NVIDIA GPU found (or --cpu): installing CPU-only PyTorch"
    $torchIndex = @('--index-url', 'https://download.pytorch.org/whl/cpu')
  } else {
    Write-Host "==> NVIDIA GPU found: installing PyTorch with CUDA"
    $torchIndex = @('--index-url', 'https://download.pytorch.org/whl/cu128')
  }
  Invoke-Checked uv pip install --python $Py @torchIndex 'torch==2.10.*' 'torchaudio==2.10.*'

  Write-Host "==> installing Mapperatorinator's requirements (without its desktop GUI)"
  $req = Join-Path $Dir '.maniamap-requirements.txt'
  Get-Content (Join-Path $Dir 'requirements.txt') | Where-Object { $_ -notmatch '^(pywebview|pyqtwebengine)' } | Set-Content -Encoding ascii $req
  Invoke-Checked uv pip install --python $Py -r $req

  Write-Host "==> downloading the osu!mania model (about 0.9 GB)"
  Invoke-Checked $Py -c "from huggingface_hub import snapshot_download; snapshot_download('OliBomby/Mapperatorinator-v32', allow_patterns=['gamemode=3/*', '*.json'])"

  # the marker maniamap checks: the setup ran to the end (an environment alone may be a stopped setup)
  (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') | Set-Content -Encoding ascii (Join-Path $Dir '.maniamap-setup-complete')

  Write-Host ""
  Write-Host "Done. Check with:   maniamap ai-status"
  Write-Host "Generate with:      maniamap ai song.mp3 --keys 7 --stars 4 --tags style/jumpstream"
} catch {
  Write-Host "setup stopped: $($_.Exception.Message)"
  exit 1
}
