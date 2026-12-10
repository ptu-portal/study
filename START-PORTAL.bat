@echo off
rem Starts the PTU Portal website on this PC: http://localhost:8080
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Double-click INSTALL.bat first. & pause & exit /b 1)
start "" http://localhost:8080
node tools\serve.mjs
pause
