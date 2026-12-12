@echo off
setlocal EnableExtensions
title FocusCode Push

rem Run from the folder this script lives in, no matter where it was launched from.
cd /d "%~dp0"
if errorlevel 1 (
  echo Could not enter "%~dp0".
  pause
  exit /b 1
)

where bun >nul 2>nul
if errorlevel 1 if exist "%USERPROFILE%\.bun\bin\bun.exe" set "PATH=%USERPROFILE%\.bun\bin;%PATH%"
where bun >nul 2>nul
if errorlevel 1 (
  echo Bun is not installed. Install it from https://bun.sh and run this again.
  pause
  exit /b 1
)

if not exist "%~dp0src\package.json" (
  echo The src folder is missing. Run this from the folder that holds it.
  pause
  exit /b 1
)

call bun "%~dp0src\script\push.ts" %*
if errorlevel 1 (
  pause
  exit /b 1
)

rem Double-clicked without arguments: keep the window up so the result is readable.
if "%~1"=="" pause
exit /b 0
