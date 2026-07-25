@echo off
setlocal

cd /d "%~dp0"

where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js 24.17.0 or newer is required.
  echo Install it from https://nodejs.org/ and try again.
  goto :failed
)

where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo npm was not found. Reinstall Node.js with npm and try again.
  goto :failed
)

call npm.cmd start
set "BOT_EXIT_CODE=%ERRORLEVEL%"

if "%BOT_EXIT_CODE%"=="0" exit /b 0

echo.
echo The bot stopped with exit code %BOT_EXIT_CODE%.
pause
exit /b %BOT_EXIT_CODE%

:failed
echo.
pause
exit /b 1
