@echo off
setlocal DisableDelayedExpansion
rem Optional setup. No notebook files are read or changed.
set "INSTALLER=%~dp0app\codex\install.ps1"
if not exist "%INSTALLER%" (
  echo The Codex setup files are missing. Extract the complete Z Note ZIP first.
  pause
  exit /b 1
)
rem This applies only to this PowerShell process; no machine policy is changed.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%INSTALLER%"
set "RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %RESULT%
