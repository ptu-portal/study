@echo off
rem PTU Portal: double-click this file on the new PC. It installs what is missing and starts the portal.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup.ps1"
echo.
pause
