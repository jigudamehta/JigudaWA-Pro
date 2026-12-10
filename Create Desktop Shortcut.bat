@echo off
setlocal
rem Creates a Desktop shortcut to the JigudaWA+ launcher.
set "APPDIR=%~dp0"
if "%APPDIR:~-1%"=="\" set "APPDIR=%APPDIR:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$d=[Environment]::GetFolderPath('Desktop');" ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'JigudaWA+.lnk'));" ^
  "$s.TargetPath='wscript.exe';" ^
  "$s.Arguments='\"\"' + (Join-Path '%APPDIR%' 'Start JigudaWA+.vbs') + '\"\"';" ^
  "$s.WorkingDirectory='%APPDIR%';" ^
  "$s.WindowStyle=7;" ^
  "$s.Description='JigudaWA+ Pro - WhatsApp campaigns, auto-reply and reminders';" ^
  "$s.IconLocation=(Join-Path '%APPDIR%' 'jigudawa.ico');" ^
  "$s.Save()"

if errorlevel 1 (echo  Could not create the shortcut.) else (echo  Desktop shortcut created.)
pause
