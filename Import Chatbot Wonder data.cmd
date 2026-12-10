@echo off
setlocal
rem One-click import of templates + auto-replies from the old Chatbot Wonder app.
rem Optional: pass a different source folder, e.g.
rem   "Import Chatbot Wonder data.cmd" --from "D:\backup\Chatbot Wonder"
set "APP=%~dp0"
if "%APP:~-1%"=="\" set "APP=%APP:~0,-1%"
set "HELPER=%APP%\runtime\jiguda-helper.exe"
if not exist "%HELPER%" set "HELPER=%APP%\jiguda-helper.exe"
if not exist "%HELPER%" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo.
    echo  jiguda-helper.exe / node was not found.
    echo  Run install-runtime.cmd once, then try again.
    echo.
    pause
    exit /b 1
  )
  set "HELPER=node"
)

echo Importing templates and auto-replies from Chatbot Wonder ...
echo Source: %APPDATA%\Chatbot Wonder  (override with --from "folder")
echo.
"%HELPER%" "%APP%\import-chatbot-wonder.js" %*
echo.
pause
