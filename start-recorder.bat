@echo off
setlocal
cd /d "%~dp0"
title Second Thoughts recorder
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org, then try again.
  pause
  exit /b 1
)
echo Second Thoughts lab recorder
echo.
set "CODE="
set /p CODE=Study code from the researcher console, for example ST-1A2B3C4D:
set "RATE="
set /p RATE=PPG Actual Frame Rate shown in the MAXREFDES280 app, for example 25:
set "GAZE="
set /p GAZE=Is the eye tracker in use? [Y/n]:
set "RATEARG="
if not "%RATE%"=="" set "RATEARG=--ppg-rate %RATE%"
set "GAZEARG="
if /i "%GAZE%"=="n" set "GAZEARG=--no-gaze"
set "OUT=%USERPROFILE%\st-sensor-data"
echo.
echo Recordings go to %OUT%
echo.
node "%~dp0lab\recorder.mjs" --study-code "%CODE%" %RATEARG% %GAZEARG% --out "%OUT%"
echo.
pause
