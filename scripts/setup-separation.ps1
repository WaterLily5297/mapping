# Install voice and background separation (Demucs, https://github.com/facebookresearch/demucs) for
# maniamap's Editor > Sources, Windows. Everything runs on this computer.
#
#   scripts\setup-separation.ps1            install or update
#   scripts\setup-separation.ps1 --cpu      force CPU-only PyTorch
#   $env:MANIAMAP_SEPARATION_DIR = 'D:\path'   install somewhere else (maniamap reads the same variable)
#
# Licence: Demucs is MIT (Meta, Alexandre Defossez); the htdemucs_ft weights are published by its
# authors on Hugging Face (adefossez/HTDemucs-ft) with the code, with no separate licence of their own.
# Needs: ffmpeg (uv is downloaded if missing). Disk: ~1 GB of Python packages (CPU; more with CUDA)
# + 320 MB of weights (htdemucs_ft, safetensors, from the authors' Hugging Face repo).
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 started from PowerShell 7 inherits PS7's module path, which breaks
# cmdlets like Get-FileHash and Expand-Archive: use 5.1's own module folders.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'WindowsPowerShell\Modules'), (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $env:SystemRoot 'system32\WindowsPowerShell\v1.0\Modules')) -join ';'
}
. (Join-Path $PSScriptRoot 'lib\ensure-uv.ps1')
$Dir = if ($env:MANIAMAP_SEPARATION_DIR) { $env:MANIAMAP_SEPARATION_DIR } else { Join-Path $env:LOCALAPPDATA 'maniamap\Separation' }
$ForceCpu = $false
for ($i = 0; $i -lt $args.Count; $i++) {
  switch ($args[$i]) {
    { $_ -in '--cpu', '-cpu' } { $ForceCpu = $true }
    default { Write-Host "unknown option $($args[$i])"; exit 1 }
  }
}

try {
  if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Host "note: ffmpeg is missing (needed to read mp3/ogg songs): winget install Gyan.FFmpeg" }
  if (-not (Ensure-Uv)) { exit 1 }

  Write-Host "==> creating a Python 3.10 environment in $Dir"
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  Invoke-Checked uv python install 3.10
  $Py = Join-Path $Dir '.venv\Scripts\python.exe'
  if (-not (Test-Path $Py)) { Invoke-Checked uv venv -p 3.10 (Join-Path $Dir '.venv') }

  $torchIndex = @()
  if ($ForceCpu -or -not (Get-Command nvidia-smi -ErrorAction SilentlyContinue)) {
    Write-Host "==> no NVIDIA GPU found (or --cpu): installing CPU-only PyTorch (separation takes about half the song's length)"
    $torchIndex = @('--index-url', 'https://download.pytorch.org/whl/cpu')
  } else {
    $torchIndex = @('--index-url', 'https://download.pytorch.org/whl/cu128')
  }
  Invoke-Checked uv pip install --python $Py @torchIndex 'torch==2.10.*' 'torchaudio==2.10.*'

  Write-Host "==> installing Demucs"
  Invoke-Checked uv pip install --python $Py 'demucs==4.1.*' soundfile numpy

  Write-Host "==> fetching the model (htdemucs_ft, ~320 MB)"
  Invoke-Checked $Py (Join-Path $PSScriptRoot 'sep\separate.py') --fetch

  Write-Host ""
  Write-Host "Done. Check with:   maniamap separation-status"
  Write-Host "Separate a song:    maniamap separate song.mp3 --out stems\"
  Write-Host "In the editor:      Editor > Sources > Separate voice and background"
} catch {
  Write-Host "setup stopped: $($_.Exception.Message)"
  exit 1
}
