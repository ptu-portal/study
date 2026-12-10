# Windows setup for the PTU Portal. Started by INSTALL.bat. Installs Node.js if it is missing, then runs tools\setup.mjs.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') }
function Node-Ok { try { $v = (& node -v) 2>$null; return ([int]($v -replace '^v(\d+)\..*','$1')) -ge 20 } catch { return $false } }

Write-Host 'PTU Portal setup' -ForegroundColor Green
if (-not (Node-Ok)) {
  Write-Host 'Node.js 20 or newer is needed. Installing it now (Windows asks for permission once)...'
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements
    Refresh-Path
  }
  if (-not (Node-Ok)) {
    Write-Host 'Could not install Node.js automatically.' -ForegroundColor Yellow
    Write-Host 'Opening the download page. Install the LTS version (all default options), then double-click INSTALL.bat again.'
    Start-Process 'https://nodejs.org/en/download'
    exit 1
  }
}
& node tools\setup.mjs
