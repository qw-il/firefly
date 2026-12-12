@echo off
setlocal
title Firefly
cd /d "%~dp0"

rem ---- change the port here if 9000 is taken ----
set PORT=9000
rem ---- to keep data on another drive, uncomment: ----
rem set DATA_DIR=D:\FireflyData
rem ---- largest movie upload allowed, in GB; 0 = no limit (free disk space is still checked) ----
set MAX_UPLOAD_GB=0
rem ---- set TRANSCODE=0 to skip browser-playable copies when ffmpeg is installed ----
set TRANSCODE=1

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed.
  echo  Install the LTS version from https://nodejs.org  then run start.bat again.
  echo.
  echo  Or, in PowerShell:  winget install OpenJS.NodeJS.LTS
  echo.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)

rem open the browser a moment after the server starts
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT%"

rem ---- run the server; if it ever stops unexpectedly, start it again ----
:run
node server.js
set "EXITCODE=%errorlevel%"
rem 0 = stopped on purpose (Ctrl+C), 2 = something to fix first (e.g. the port is taken)
if "%EXITCODE%"=="0" goto stopped
if "%EXITCODE%"=="2" goto stopped
echo.
echo  The server stopped unexpectedly (exit code %EXITCODE%). The details are in crash.log in the data folder.
echo  Starting it again in 5 seconds. Close this window to stop it for good.
timeout /t 5 /nobreak >nul
goto run

:stopped
echo.
echo Server stopped.
pause
