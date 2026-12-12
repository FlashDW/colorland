@echo off
rem The whole script is one block so Windows reads it fully before "git pull" can replace this file.
(
  title Colorland ^(phone^)
  cd /d "%~dp0"
  echo Getting the latest version...
  git pull
  call npm install --no-audit --no-fund
  where cloudflared >nul 2>nul
  if errorlevel 1 if not exist "C:\Program Files (x86)\cloudflared\cloudflared.exe" if not exist "C:\Program Files\cloudflared\cloudflared.exe" if not exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe" (
    echo Installing the Cloudflare tunnel tool - one time only...
    winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
  )
  call npm run phone
  if errorlevel 1 (
    echo.
    echo Something went wrong. The details are opening in Notepad.
    start "" notepad colorland-log.txt
  )
  echo.
  pause
  exit /b
)
