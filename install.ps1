# maniamap installer for Windows 10/11 (per-user install, no administrator rights needed).
#   .\install.ps1               build (or use the prebuilt release), add the `maniamap` command and a Start menu entry
#   .\install.ps1 -Uninstall    remove the command and the Start menu entry
# Double-clicking install.cmd runs this with the right PowerShell options.
param([switch]$Uninstall, [switch]$NoTests)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 started from PowerShell 7 inherits PS7's module path, which breaks
# cmdlets like Get-FileHash and Expand-Archive: use 5.1's own module folders.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'WindowsPowerShell\Modules'), (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $env:SystemRoot 'system32\WindowsPowerShell\v1.0\Modules')) -join ';'
}
Set-Location $PSScriptRoot
$App = $PSScriptRoot
$Home_ = Join-Path $env:LOCALAPPDATA 'maniamap'
$Bin = Join-Path $Home_ 'bin'
$Log = Join-Path $Home_ 'logs\app.log'
$Menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'maniamap.lnk'

function Remove-FromUserPath([string]$dir) {
  $p = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $p) { return }
  $keep = ($p -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ne $dir.TrimEnd('\')) }
  [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')
}

if ($Uninstall) {
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $Bin 'maniamap.cmd'), (Join-Path $Bin 'maniamap-launch.vbs'), $Menu
  Remove-FromUserPath $Bin
  Write-Host "Removed the maniamap command and the Start menu entry. Delete this folder to remove maniamap completely."
  Write-Host "(AI engines and settings stay in $Home_ and $env:APPDATA\maniamap; delete those folders to remove them too.)"
  exit 0
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host "Node.js is not installed. Install it with:  winget install OpenJS.NodeJS.LTS   (then open a new terminal)"; exit 1 }
$major = [int](((& node -v) -replace '^v', '') -split '\.')[0]
if ($major -lt 20) { Write-Host "maniamap needs Node.js 20 or newer (found $(& node -v)): winget install OpenJS.NodeJS.LTS"; exit 1 }
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Host "note: ffmpeg not found. The editor works without it, but the command-line auto-mapper, 'rate' and the AI need it:"
  Write-Host "      winget install Gyan.FFmpeg"
}

$prebuilt = (Test-Path 'dist\cli.mjs') -and (Test-Path 'dist\web\index.html') -and -not (Test-Path 'src')
if ($prebuilt) {
  Write-Host "==> prebuilt maniamap $((Get-Content package.json -Raw | ConvertFrom-Json).version)"
} else {
  Write-Host "==> installing dependencies"
  & npm.cmd ci --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Write-Host "==> building"
  & npm.cmd run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if (-not $NoTests) {
    Write-Host "==> running tests"
    & npm.cmd test --silent; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
}

New-Item -ItemType Directory -Force -Path $Bin, (Split-Path $Log) | Out-Null
$cli = Join-Path $App 'dist\cli.mjs'
$nodeExe = $node.Source
# the command: maniamap.cmd on PATH
Set-Content -Encoding ascii -Path (Join-Path $Bin 'maniamap.cmd') -Value "@echo off`r`n`"$nodeExe`" `"$cli`" %*`r`n"
# the Start menu entry: no console window; the app opens in the browser and has a Quit button
$vbs = Join-Path $Bin 'maniamap-launch.vbs'
$q = '""'
Set-Content -Encoding ascii -Path $vbs -Value @"
' maniamap launcher: starts the local editor server without a console window
Set sh = CreateObject("WScript.Shell")
sh.Run "$q$nodeExe$q $q$cli$q editor --log $q$Log$q", 0, False
"@
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut($Menu)
$lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$lnk.Arguments = "`"$vbs`""
$lnk.WorkingDirectory = $App
$lnk.IconLocation = (Join-Path $App 'assets\maniamap.ico') + ',0'
$lnk.Description = 'Generate and edit osu!mania maps (1K-18K)'
$lnk.Save()

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') | Where-Object { $_.TrimEnd('\') -eq $Bin.TrimEnd('\') })) {
  [Environment]::SetEnvironmentVariable('Path', (@($userPath, $Bin) | Where-Object { $_ }) -join ';', 'User')
  $added = $true
}
if (-not (($env:Path -split ';') -contains $Bin)) { $env:Path = "$env:Path;$Bin" }

Write-Host ""
Write-Host "Installed."
Write-Host "  maniamap                 in the Start menu, or: maniamap editor"
Write-Host "  AI mapper (best maps):   the app offers to set it up, or: maniamap setup ai   (~2 GB)"
Write-Host "  check everything:        maniamap doctor"
Write-Host "  all command-line tools:  maniamap help"
if ($added) { Write-Host "  note: $Bin was added to your PATH; open a new terminal to use the maniamap command." }
