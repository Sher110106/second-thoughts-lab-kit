@echo off
setlocal
cd /d "%~dp0"
title ECG strap check
set "PY="
where py >nul 2>nul
if not errorlevel 1 set "PY=py -3"
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 set "PY=python"
)
if not defined PY (
  echo Python is not installed. Install Python 3 from https://www.python.org/downloads/
  echo and tick "Add python.exe to PATH" in the installer. Then run this again.
  pause
  exit /b 1
)
%PY% -c "import bleak" >nul 2>nul
if errorlevel 1 (
  echo Installing the Bluetooth package bleak ...
  %PY% -m pip install bleak
  if errorlevel 1 (
    echo Could not install bleak. Check the internet connection and try again.
    pause
    exit /b 1
  )
)
echo.
echo Put the strap on first, with wet pads. Scanning for 8 seconds ...
%PY% "%~dp0lab\movesense_ecg.py" --scan
echo.
set "ADDR="
set "SAVED="
if exist "%~dp0ecg-device.txt" (
  set /p SAVED=<"%~dp0ecg-device.txt"
)
if defined SAVED echo Saved sensor: %SAVED%
echo To always use one sensor, type its address from the list (the part after "signal").
set /p ADDR=Or press Enter to keep the current choice, or type any to use any Movesense:
if /i "%ADDR%"=="any" (
  if exist "%~dp0ecg-device.txt" del "%~dp0ecg-device.txt"
  echo Using any Movesense.
) else if not "%ADDR%"=="" (
  >"%~dp0ecg-device.txt" echo %ADDR%
  echo Saved in ecg-device.txt
)
set "DEVICE=Movesense"
if exist "%~dp0ecg-device.txt" set /p DEVICE=<"%~dp0ecg-device.txt"
set "RATE=256"
if exist "%~dp0ecg-rate.txt" set /p RATE=<"%~dp0ecg-rate.txt"
echo.
echo Reading the ECG from %DEVICE% at %RATE% samples per second for 20 seconds ...
%PY% "%~dp0lab\movesense_ecg.py" --device "%DEVICE%" --rate %RATE% --test 20
echo.
echo Good: about %RATE% ECG samples/s each second, in mV, and a range that changes with each beat.
pause
