# Install MuG Diffusion (https://github.com/Keytoyze/Mug-Diffusion) as a maniamap engine (osu!mania 4K), Windows.
#
#   scripts\setup-mug-diffusion.ps1                  install or update
#   scripts\setup-mug-diffusion.ps1 --cpu            force CPU-only PyTorch
#   scripts\setup-mug-diffusion.ps1 --zip FILE.zip   take the weights from an already downloaded bundle
#   $env:MUG_DIFFUSION_DIR = 'D:\path'               install somewhere else (maniamap reads the same variable)
#
# Licence: the code is MIT; the model weights and the charts they create are NON-COMMERCIAL
# (see the MuG Diffusion README). Charts are tagged "AIMode: MuG Diffusion".
# Needs: git, ffmpeg (uv is downloaded if missing). Disk: ~1 GB of Python packages (CPU) + 1.8 GB weights.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 started from PowerShell 7 inherits PS7's module path, which breaks
# cmdlets like Get-FileHash and Expand-Archive: use 5.1's own module folders.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'WindowsPowerShell\Modules'), (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $env:SystemRoot 'system32\WindowsPowerShell\v1.0\Modules')) -join ';'
}
. (Join-Path $PSScriptRoot 'lib\ensure-uv.ps1')
$Dir = if ($env:MUG_DIFFUSION_DIR) { $env:MUG_DIFFUSION_DIR } else { Join-Path $env:LOCALAPPDATA 'maniamap\MugDiffusion' }
$ForceCpu = $false; $Zip = ''
for ($i = 0; $i -lt $args.Count; $i++) {
  switch ($args[$i]) {
    { $_ -in '--cpu', '-cpu' } { $ForceCpu = $true }
    { $_ -in '--zip', '-zip' } { $i++; $Zip = $args[$i] }
    default { Write-Host "unknown option $($args[$i])"; exit 1 }
  }
}

try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Host "git is missing: winget install Git.Git"; exit 1 }
  if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Host "note: ffmpeg is missing (needed to read audio): winget install Gyan.FFmpeg" }
  if (-not (Ensure-Uv)) { exit 1 }

  if (Test-Path (Join-Path $Dir '.git')) {
    Write-Host "==> updating $Dir"
    & git -C $Dir pull --ff-only
  } else {
    Write-Host "==> cloning MuG Diffusion into $Dir"
    New-Item -ItemType Directory -Force -Path (Split-Path $Dir) | Out-Null
    Invoke-Checked git clone --depth 1 https://github.com/Keytoyze/Mug-Diffusion.git $Dir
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
    $torchIndex = @('--index-url', 'https://download.pytorch.org/whl/cu128')
  }
  Invoke-Checked uv pip install --python $Py @torchIndex 'torch==2.10.*'

  Write-Host "==> installing what generation needs (not the web UI)"
  # pytorch-lightning 1.9 keeps the 2023 APIs MuG uses; numpy<2 for its array code
  Invoke-Checked uv pip install --python $Py 'pytorch-lightning==1.9.5' 'setuptools<70' 'numpy<2' einops omegaconf pyyaml tqdm librosa soundfile audioread scipy opt_einsum scikit-learn

  $ckpt = Join-Path $Dir 'models\ckpt'
  New-Item -ItemType Directory -Force -Path $ckpt | Out-Null
  $m = Join-Path $ckpt 'model.ckpt'; $y = Join-Path $ckpt 'model.yaml'
  if ((Test-Path $m) -and (Get-Item $m).Length -gt 0 -and (Test-Path $y) -and (Get-Item $y).Length -gt 0) {
    Write-Host "==> weights already present"
  } else {
    Write-Host "==> fetching the weights (model.ckpt ~1.8 GB, model.yaml) from the official bundle"
    $fetch = Join-Path $PSScriptRoot 'mug\fetch_weights.py'
    if ($Zip) { Invoke-Checked $Py $fetch $ckpt --zip $Zip } else { Invoke-Checked $Py $fetch $ckpt }
  }

  Write-Host ""
  Write-Host "Done. Check with:   maniamap mug-status"
  Write-Host "Generate (4K):      maniamap mug song.mp3 --stars 4 --style jumpstream"
  Write-Host "Licence: MuG Diffusion weights and generated charts are non-commercial."
} catch {
  Write-Host "setup stopped: $($_.Exception.Message)"
  exit 1
}
