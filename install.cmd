@echo off
rem Double-click to install maniamap (runs install.ps1 for this user; no administrator rights needed).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
