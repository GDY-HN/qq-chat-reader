@echo off
rem QQ Chat Reader launcher (ASCII only: chcp + multibyte lines break cmd parser)
chcp 65001 >nul
title QQ Chat Reader
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto NONODE

node server.js --open 2> "%TEMP%\qq-chat-reader-error.log"
set NODEEXIT=%errorlevel%
if not "%NODEEXIT%"=="0" goto NODEFAIL

echo.
echo   Server stopped. You can close this window now.
echo.
pause
exit /b 0

:NODEFAIL
echo.
echo   =========================================================
echo    Start FAILED (exit code %NODEEXIT%). Error details:
echo   =========================================================
echo.
type "%TEMP%\qq-chat-reader-error.log"
echo.
echo   Send the message above to Hana to fix it.
echo.
pause
exit /b 1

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
