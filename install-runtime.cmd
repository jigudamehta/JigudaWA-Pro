@echo off
setlocal EnableExtensions
rem ==========================================================================
rem  JigudaWA+ Pro  : one-time runtime setup
rem  Installs everything into ONE folder next to this script:  .\runtime
rem  Nothing is written to C: unless you explicitly set JWA_RUNTIME.
rem ==========================================================================

set "APPDIR=%~dp0"
if "%APPDIR:~-1%"=="\" set "APPDIR=%APPDIR:~0,-1%"

echo.
echo  ==========================================================
echo   JigudaWA+ Pro : runtime setup
echo  ==========================================================
echo   App folder : "%APPDIR%"
if defined JWA_RUNTIME (
  echo   Runtime    : "%JWA_RUNTIME%"
) else (
  echo   Runtime    : a local disk ^(D:\JigudaWA-Runtime if available^)
  echo                data and WhatsApp sessions stay in the app folder.
)
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%APPDIR%\install-runtime.ps1" %*
set "RC=%errorlevel%"

echo.
if not "%RC%"=="0" (
  echo  Install failed. See install-log.txt in this folder.
  echo.
  pause
  exit /b %RC%
)

echo  Done. Start the app with:
echo    "Start JigudaWA+ Pro.vbs"
echo.
pause
exit /b 0
