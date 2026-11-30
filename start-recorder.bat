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
:askcode
set "CODE="
set /p CODE=Study code from the researcher console, for example ST-1A2B3C4D:
if not defined CODE goto askcode
if "%CODE:~2,1%"=="" (
  echo That is too short for a study code. Type the code exactly as the researcher console shows it.
  goto askcode
)
set "GAZE="
set /p GAZE=Is the eye tracker in use? [Y/n]:
set "ECG="
set /p ECG=Is the ECG chest strap in use? [Y/n]:
set "GAZEARG="
if /i "%GAZE:~0,1%"=="n" set "GAZEARG=--no-gaze"
set "DEVICE=Movesense"
if exist "%~dp0ecg-device.txt" set /p DEVICE=<"%~dp0ecg-device.txt"
set "RATE=256"
if exist "%~dp0ecg-rate.txt" set /p RATE=<"%~dp0ecg-rate.txt"
set "OUT=%USERPROFILE%\st-sensor-data"
echo.
echo Recordings go to %OUT%
echo.
if /i "%ECG:~0,1%"=="n" (
  node "%~dp0lab\recorder.mjs" --study-code "%CODE%" %GAZEARG% --out "%OUT%"
) else (
  echo ECG strap: %DEVICE% at %RATE% samples per second
  node "%~dp0lab\recorder.mjs" --study-code "%CODE%" %GAZEARG% --ecg "%DEVICE%" --ecg-rate %RATE% --out "%OUT%"
)
echo.
pause
