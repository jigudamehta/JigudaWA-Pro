@echo off
setlocal EnableExtensions
rem ==========================================================================
rem  JigudaWA+ Pro : move the heavy runtime to a local disk
rem
rem  Use this when the app is inside Google Drive and the other laptop stays on
rem  the "helper is starting" screen. It keeps data, media and WhatsApp
rem  sessions in this app folder and puts only the ~690 MB runtime on a normal
rem  local disk (D:, E:, G: ...). It writes runtime-path.txt so the launchers
rem  find it automatically.
rem
rem  Optional:  set JWA_RUNTIME=D:\some\folder  before running to choose the path.
rem ==========================================================================

set "APPDIR=%~dp0"
if "%APPDIR:~-1%"=="\" set "APPDIR=%APPDIR:~0,-1%"

echo.
echo  ==========================================================
echo   JigudaWA+ Pro : use a local runtime
echo  ==========================================================
echo   App folder (data stays here) : "%APPDIR%"
if defined JWA_RUNTIME (
  echo   Runtime target               : "%JWA_RUNTIME%"
) else (
  echo   Runtime target               : first writable local disk ^(D:, E:, G: ...^)
)
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%APPDIR%\install-runtime.ps1" -Local %*
set "RC=%errorlevel%"

echo.
if not "%RC%"=="0" (
  echo  Failed. See install-log.txt in this folder.
  echo.
  pause
  exit /b %RC%
)

echo  Done. The launchers now use the local runtime.
echo  Start the app with "Start JigudaWA+ Pro.vbs".
echo.
pause
exit /b 0
