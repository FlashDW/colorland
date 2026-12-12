@echo off
title Colorland (computer)
cd /d "%~dp0"
echo Getting the latest version...
git pull
call npm install --no-audit --no-fund
start "" cmd /c "timeout /t 8 >nul & start http://localhost:5173"
call npm run dev
pause
