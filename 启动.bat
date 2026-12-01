@echo off
chcp 65001 >nul
title QQ Chat Reader
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto NONODE

node server.js --open

echo.
echo   Server stopped. You can close this window now.
echo.
pause
exit /b 0

:NONODE
echo.
echo   =========================================================
echo    Node.js was not found on this computer.
echo.
echo    Install it from:  https://nodejs.org
echo    Choose the LTS version, install with default options,
echo    then run this file again.
echo   =========================================================
echo.
pause
exit /b 1
