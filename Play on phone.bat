@echo off
title Colorland (phone)
cd /d "%~dp0"
echo Getting the latest version...
git pull
call npm install --no-audit --no-fund
where cloudflared >nul 2>nul
if errorlevel 1 if not exist "C:\Program Files (x86)\cloudflared\cloudflared.exe" (
  echo Installing the Cloudflare tunnel tool - one time only...
  winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
)
call npm run phone
pause
