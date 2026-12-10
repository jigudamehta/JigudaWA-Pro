@echo off
rem Debug launcher: keeps a console window so you can see Electron errors.
setlocal
set "APP=%~dp0"
set "RUNTIME="
if exist "%APP%runtime-path.txt" (
  for /f "usebackq delims=" %%L in ("%APP%runtime-path.txt") do (
    if not defined RUNTIME set "RUNTIME=%%~L"
  )
)
if not defined RUNTIME set "RUNTIME=%JWA_RUNTIME%"
if not defined RUNTIME set "RUNTIME=%APP%runtime"
if not exist "%RUNTIME%\JigudaWA-runtime\JigudaWA.exe" if exist "%LOCALAPPDATA%\Programs\JigudaWA-Electron\JigudaWA-runtime\JigudaWA.exe" set "RUNTIME=%LOCALAPPDATA%\Programs\JigudaWA-Electron"
set "EXE=%RUNTIME%\JigudaWA-runtime\JigudaWA.exe"

if not exist "%EXE%" set "EXE=%RUNTIME%\node_modules\electron\dist\electron.exe"

if not exist "%EXE%" (
  echo.
  echo  Electron runtime not found.
  echo  Run install-runtime.cmd once, then try again.
  echo.
  pause
  exit /b 1
)

echo  Starting JigudaWA+ ...
echo  App folder : %APP%
echo  Runtime    : %EXE%
echo.

"%EXE%" "%APP%"
echo.
echo  App exited with code %errorlevel%.
pause
