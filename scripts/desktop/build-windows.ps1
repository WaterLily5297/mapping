# Native Windows desktop packages with the bundled Node.js runtime (no system Node.js needed):
#   release\desktop\maniamap-<version>-windows-x64-setup.exe     Inno Setup installer (per user, no admin)
#   release\desktop\maniamap-<version>-windows-x64-desktop.zip   portable folder (bin\maniamap.cmd)
# each with a .sha256 file. Run `npm run build` first. Needs Inno Setup 6 (installed with
# Chocolatey when missing).
#
# Code signing (Authenticode) runs only when a certificate is configured, and is skipped otherwise:
#   WINDOWS_CERT_PFX_BASE64   the code-signing certificate with its private key, as base64 of the .pfx
#   WINDOWS_CERT_PASSWORD     the .pfx password
#   WINDOWS_TIMESTAMP_URL     optional RFC 3161 timestamp server (default http://timestamp.digicert.com;
#                             'none' signs without a timestamp, for self-tests only)
# The installer and its uninstaller are signed; the signature is verified after signing.
# -SelfSignedTest (with -OutDir elsewhere) exercises the same signing path with a throwaway
# self-signed certificate: the signer is checked, the chain is not (the output must not be shipped).
param([switch]$SelfSignedTest, [string]$OutDir = 'release\desktop')
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..\..')
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$out = (Resolve-Path $OutDir).Path
$stage = Join-Path $out 'stage-windows'
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $out, $stage | Out-Null

$dir = (& node scripts/desktop/stage.mjs win-x64 $stage | Select-Object -Last 1)
if ($LASTEXITCODE -ne 0) { throw "staging failed ($LASTEXITCODE)" }
$name = Split-Path $dir -Leaf

# --- signing (optional) ------------------------------------------------------------------------
$sign = $null
if ($env:WINDOWS_CERT_PFX_BASE64) {
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $signtool) { throw 'signtool.exe not found (Windows SDK)' }
  $pfx = Join-Path ($env:RUNNER_TEMP ?? $env:TEMP) 'maniamap-codesign.pfx'
  [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_CERT_PFX_BASE64))
  $ts = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
  $tsArgs = if ($ts -eq 'none') { '' } else { " /tr $ts /td sha256" }
  $sign = @{ tool = $signtool.FullName; pfx = $pfx; tsArgs = $tsArgs }
  Write-Host "code signing with $($signtool.FullName)$(if ($ts -eq 'none') { ' (no timestamp)' })"
} else {
  Write-Host 'Windows signing skipped: WINDOWS_CERT_PFX_BASE64 is not set (packages are checksummed but unsigned).'
}

# --- portable zip ------------------------------------------------------------------------------
$zip = Join-Path $out "$name-windows-x64-desktop.zip"
& node scripts/lib/make-zip.mjs $dir $zip
if ($LASTEXITCODE -ne 0) { throw 'zip failed' }

# --- installer ---------------------------------------------------------------------------------
$iscc = @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
  choco install innosetup -y --no-progress | Out-Null
  $iscc = @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $iscc) { throw 'Inno Setup 6 (ISCC.exe) not found' }
}
$isccArgs = @("/DAppVersion=$version", "/DStageDir=$dir", "/DOutDir=$out", '/Q')
if ($sign) {
  # Inno replaces $q with a quote and $f with the quoted file to sign (setup and uninstaller)
  $cmd = '$q' + $sign.tool + '$q sign /f $q' + $sign.pfx + '$q /p $q' + $env:WINDOWS_CERT_PASSWORD + '$q /fd sha256' + $sign.tsArgs + ' /d maniamap $f'
  $isccArgs += '/DSIGN', "/Smaniamapsign=$cmd"
}
& $iscc @isccArgs 'packaging\windows\maniamap.iss'
if ($LASTEXITCODE -ne 0) { throw "ISCC failed ($LASTEXITCODE)" }
$setup = Join-Path $out "$name-windows-x64-setup.exe"
if (-not (Test-Path $setup)) { throw "$setup was not built" }

if ($sign) {
  $sig = Get-AuthenticodeSignature $setup
  if (-not $sig.SignerCertificate) { throw 'the installer has no Authenticode signature' }
  $want = (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($sign.pfx, $env:WINDOWS_CERT_PASSWORD)).Thumbprint
  if ($sig.SignerCertificate.Thumbprint -ne $want) { throw "signed by $($sig.SignerCertificate.Thumbprint), expected $want" }
  if (-not $SelfSignedTest) {
    & $sign.tool verify /pa /v $setup
    if ($LASTEXITCODE -ne 0) { throw 'signtool verify failed' }
  }
  Write-Host "signed: $($sig.SignerCertificate.Subject) ($($sig.Status))"
  Remove-Item -Force $sign.pfx
  if ($env:GITHUB_STEP_SUMMARY -and -not $SelfSignedTest) { "- Windows installer: **Authenticode-signed** by ``$($sig.SignerCertificate.Subject)`` ($($sig.Status))" | Add-Content $env:GITHUB_STEP_SUMMARY }
} elseif ($env:GITHUB_STEP_SUMMARY) {
  '- Windows installer: **unsigned** (no WINDOWS_CERT_PFX_BASE64 secret)' | Add-Content $env:GITHUB_STEP_SUMMARY
}

foreach ($f in @($setup, $zip)) {
  $h = (Get-FileHash -Algorithm SHA256 $f).Hash.ToLower()
  "$h  $(Split-Path $f -Leaf)" | Set-Content -Encoding ascii -NoNewline "$f.sha256"
  Write-Host "==> $f ($([math]::Round((Get-Item $f).Length / 1MB, 1)) MB)"
}
Remove-Item -Recurse -Force $stage
