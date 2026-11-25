@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org, then try again.
  pause
  exit /b 1
)
if "%~1"=="" (
  echo Drag a MAX86171_....csv file onto this icon.
  pause
  exit /b 1
)
node "%~dp0scripts\import-sensors.mjs" --inspect-ppg "%~1"
echo.
pause
