@echo off
rem The whole script is one block so Windows reads it fully before "git pull" can replace this file.
(
  title paper.irl ^(computer^)
  cd /d "%~dp0"
  echo Getting the latest version...
  git pull
  call npm install --no-audit --no-fund
  call npm run play
  if errorlevel 1 (
    echo.
    echo Something went wrong. The details are opening in Notepad.
    start "" notepad paperirl-computer-log.txt
  )
  echo.
  pause
  exit /b
)
