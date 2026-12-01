# Dot-sourced by the Windows setup scripts: make `uv` (Python manager, https://github.com/astral-sh/uv)
# available. Uses an installed uv when there is one; otherwise downloads the official standalone
# uv.exe from uv's GitHub releases into maniamap's own folder (no admin rights, nothing else on the
# system changes) and checks it against the published SHA-256.
function Ensure-Uv {
  if (Get-Command uv -ErrorAction SilentlyContinue) { return $true }
  $homeDir = if ($env:MANIAMAP_HOME) { $env:MANIAMAP_HOME } else { Join-Path $env:LOCALAPPDATA 'maniamap' }
  $bin = Join-Path $homeDir 'bin'
  if (Test-Path (Join-Path $bin 'uv.exe')) { $env:Path = "$bin;$env:Path"; return $true }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'aarch64' } else { 'x86_64' }
  $name = "uv-$arch-pc-windows-msvc"
  $url = "https://github.com/astral-sh/uv/releases/latest/download/$name.zip"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("maniamap-uv-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  Write-Host "==> uv (Python manager) is not installed: downloading it into $bin"
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile (Join-Path $tmp 'uv.zip')
    Invoke-WebRequest -UseBasicParsing -Uri "$url.sha256" -OutFile (Join-Path $tmp 'uv.sha256')
  } catch {
    Write-Host "could not download uv. Install it yourself: winget install astral-sh.uv"
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    return $false
  }
  $want = ((Get-Content (Join-Path $tmp 'uv.sha256') -Raw).Trim() -split '\s+')[0].ToLower()
  $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp 'uv.zip')).Hash.ToLower()
  if (-not $want -or $want -ne $got) {
    Write-Host "the uv download did not match its checksum; not installing it"
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    return $false
  }
  Expand-Archive -Path (Join-Path $tmp 'uv.zip') -DestinationPath (Join-Path $tmp 'x') -Force
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  foreach ($exe in 'uv.exe', 'uvx.exe') {
    $f = Get-ChildItem -Path (Join-Path $tmp 'x') -Recurse -Filter $exe | Select-Object -First 1
    if ($f) { Copy-Item $f.FullName (Join-Path $bin $exe) -Force }
  }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  $env:Path = "$bin;$env:Path"
  Write-Host "    $(& uv --version) installed"
  return $true
}

# run a program; stop the script with its exit code when it fails
# (a plain function on purpose: arguments like -C or --python are passed through as they are)
function Invoke-Checked {
  $exe = $args[0]
  $rest = @($args | Select-Object -Skip 1)
  & $exe @rest
  if ($LASTEXITCODE -ne 0) { throw "$exe $($rest -join ' ') failed (exit $LASTEXITCODE)" }
}
