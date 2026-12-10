' JigudaWA+ Pro - silent launcher
' Double-click this file (or the desktop shortcut) to start the app.
Option Explicit
Dim sh, fso, appDir, runtime, legacy, exePath, runtimeFile, ts, line
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

appDir  = fso.GetParentFolderName(WScript.ScriptFullName)

' Prefer a runtime-path.txt written by "Use local runtime.cmd" (local disk),
' then JWA_RUNTIME, then the runtime folder inside this app folder.
runtime = ""
runtimeFile = appDir & "\runtime-path.txt"
If fso.FileExists(runtimeFile) Then
  Set ts = fso.OpenTextFile(runtimeFile, 1)
  If Not ts.AtEndOfStream Then line = Trim(ts.ReadLine)
  ts.Close
  If line <> "" Then
    If Left(line, 1) = """" And Right(line, 1) = """" And Len(line) > 1 Then line = Mid(line, 2, Len(line) - 2)
    runtime = sh.ExpandEnvironmentStrings(line)
  End If
End If
If runtime = "" Then runtime = sh.ExpandEnvironmentStrings("%JWA_RUNTIME%")
If runtime = "%JWA_RUNTIME%" Then runtime = ""
If runtime = "" Then runtime = appDir & "\runtime"

' If that path is missing, fall back to the folder copy.
If Not fso.FolderExists(runtime) Then runtime = appDir & "\runtime"

' Older installs kept the runtime on C:. Use it only if nothing else exists.
If Not fso.FolderExists(runtime) Then
  legacy = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\JigudaWA-Electron"
  If fso.FolderExists(legacy) Then runtime = legacy
End If

' Preferred: renamed Electron runtime -> every process is JigudaWA.exe
exePath = runtime & "\JigudaWA-runtime\JigudaWA.exe"
If Not fso.FileExists(exePath) Then
  ' Fallback: plain Electron (process name electron.exe)
  exePath = runtime & "\node_modules\electron\dist\electron.exe"
End If

If Not fso.FileExists(exePath) Then
  MsgBox "The app runtime is not installed on this laptop yet." & vbCrLf & vbCrLf & _
         "Double-click 'install-runtime.cmd' in this folder once." & vbCrLf & _
         "It keeps your data in this folder and installs the runtime on a local disk." & vbCrLf & vbCrLf & _
         "Looked for:" & vbCrLf & runtime & "\JigudaWA-runtime\JigudaWA.exe", 16, "JigudaWA+ Pro"
  WScript.Quit 1
End If

' Window style 1 (normal). Style 0 would also hide the Electron window itself.
sh.CurrentDirectory = appDir
sh.Run """" & exePath & """ """ & appDir & """", 1, False
