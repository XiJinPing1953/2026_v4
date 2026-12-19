@echo off
setlocal
chcp 65001 >nul
title Xintuo CRM - Offline USB Update
pushd "%~dp0" || goto missing
if not exist "tools\update.ps1" goto missing
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File ".\tools\update.ps1"
set "rc=%errorlevel%"
popd
echo.
pause
exit /b %rc%
:missing
echo Extract the complete ZIP to a local folder first.
pause
exit /b 1
