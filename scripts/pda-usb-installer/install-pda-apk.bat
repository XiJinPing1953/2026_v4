@echo off
setlocal
chcp 65001 >nul
title Xintuo CRM Android USB Installer

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "PS_SCRIPT=%ROOT_DIR%\tools\install-pda-apk.ps1"

if not exist "%PS_SCRIPT%" (
    echo [ERROR] Missing script: "%PS_SCRIPT%"
    echo Please keep the entire folder intact and do not move this .bat file alone.
    pause
    exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" -RootDir "%ROOT_DIR%" %*
set "EXIT_CODE=%ERRORLEVEL%"

echo.
pause
exit /b %EXIT_CODE%
