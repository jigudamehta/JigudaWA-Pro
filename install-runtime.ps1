# JigudaWA+ Pro : runtime installer
# ---------------------------------------------------------------------------
# Everything is installed into ONE folder inside the app folder:
#     <this folder>\runtime
# Override with:  set JWA_RUNTIME=D:\some\folder   before running.
#
# The installer is self-contained on a fresh laptop:
#   * finds a usable node/npm, or downloads a portable Node into runtime\node
#   * installs Electron into runtime\node_modules\electron
#   * creates runtime\JigudaWA-runtime\JigudaWA.exe (renamed Electron)
#   * installs the backend packages (Baileys 7.0.2, pino, node-ical, qrcode, xlsx)
#   * copies node.exe to runtime\jiguda-helper.exe (renamed backend process)
#
# It writes install-log.txt next to this script, so a failure on another PC can
# be read without guessing.
# ---------------------------------------------------------------------------

param(
  [switch]$Local
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$App = Split-Path -Parent $PSCommandPath
$LogFile = Join-Path $App 'install-log.txt'

function Read-RuntimePathFile {
  $f = Join-Path $App 'runtime-path.txt'
  if (Test-Path -LiteralPath $f) {
    $line = Get-Content -LiteralPath $f -TotalCount 1 -ErrorAction SilentlyContinue
    if ($line) { return ([string]$line).Trim().Trim([char]0xFEFF).Trim('"') }
  }
  return ''
}

function Test-DirWritable($root) {
  try {
    $probe = Join-Path $root ('.jwa-write-' + [guid]::NewGuid().ToString('N'))
    Set-Content -LiteralPath $probe -Value 'x' -ErrorAction Stop
    Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
    return $true
  } catch { return $false }
}

# Choose a normal local disk for the heavy runtime. Data/media stay in this
# (Drive) folder; only the ~690 MB runtime moves off Drive.
function Get-LocalRuntimeTarget {
  if ($env:JWA_RUNTIME) { return $env:JWA_RUNTIME }
  $roots = @()
  foreach ($letter in @('D','E','G','H','I','J','K')) {
    $root = $letter + ':\'
    if (Test-Path -LiteralPath $root) { $roots += $root }
  }
  if ($env:LOCALAPPDATA) { $roots += ($env:LOCALAPPDATA + '\JigudaWA-Runtime') }
  foreach ($root in $roots) {
    if (-not $root) { continue }
    if ($root -match '(?i)\\My Drive(\\|$)') { continue }
    if ($root -eq ($env:SystemDrive + '\') -and $root -match '(?i)^C:') { continue }  # keep C: as last resort only
    if (-not (Test-DirWritable $root)) { continue }
    if ($root -match '^[A-Za-z]:\\$') { return (Join-Path $root 'JigudaWA-Runtime') }
    return $root
  }
  return (Join-Path $env:LOCALAPPDATA 'JigudaWA-Runtime')
}

# Google Drive mounts are FAT32. They are fine for data, but terrible for a
# 690 MB runtime (thousands of small files, streamed on demand, broken npm
# writes on FAT32). When the app folder sits on such a volume, install the
# runtime on the first normal local disk automatically - otherwise the app can
# stay on "helper is starting" forever.
function Test-SyncedAppVolume {
  try {
    $root = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($App))
    $dev = $root.TrimEnd('\')
    $d = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $dev + "'") -ErrorAction SilentlyContinue
    if ($d -and $d.FileSystem -match '^FAT') { return $true }
  } catch { }
  return [bool]($App -match '(?i)\\My Drive(\\|$)')
}

function Test-PathRoot($p) {
  try { return (Test-Path -LiteralPath ([System.IO.Path]::GetPathRoot($p))) } catch { return $false }
}

$pathFileRuntime = Read-RuntimePathFile
# runtime-path.txt travels with Google Drive, so another laptop may receive a
# path that does not exist there (e.g. D:\JigudaWA-Runtime without a D: drive).
if ($pathFileRuntime -and -not (Test-PathRoot $pathFileRuntime)) {
  Write-Host ""
  Write-Host ("== runtime-path.txt points to a drive missing on this laptop: " + $pathFileRuntime)
  Write-Host "   choosing a local disk for this laptop instead."
  Remove-Item -LiteralPath (Join-Path $App 'runtime-path.txt') -Force -ErrorAction SilentlyContinue
  $pathFileRuntime = ''
}

$Runtime = if ($env:JWA_RUNTIME) { $env:JWA_RUNTIME } elseif ($pathFileRuntime) { $pathFileRuntime } else { Join-Path $App 'runtime' }

$autoLocal = $false
if (-not $Local -and -not $env:JWA_RUNTIME -and -not $pathFileRuntime -and (Test-SyncedAppVolume)) {
  $Local = $true
  $autoLocal = $true
  Write-Host ""
  Write-Host "== this app folder is on a synced/FAT32 drive (Google Drive)."
  Write-Host "   The runtime will go to a normal local disk instead of the Drive folder."
}

if ($Local) {
  $target = Get-LocalRuntimeTarget
  if (-not $target) { throw 'Could not find a writable local disk.' }
  $target = [System.IO.Path]::GetFullPath($target)
  $appRuntime = [System.IO.Path]::GetFullPath((Join-Path $App 'runtime'))
  if ($target.TrimEnd('\') -ieq $appRuntime.TrimEnd('\')) { throw 'The local runtime target is still inside the app folder.' }
  $Runtime = $target
  New-Item -ItemType Directory -Force -Path $Runtime | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $App 'runtime-path.txt'), $Runtime + "`r`n")

  $source = Join-Path $App 'runtime'
  $hasHelper = Test-Path -LiteralPath (Join-Path $Runtime 'jiguda-helper.exe')
  $hasBaileys = Test-Path -LiteralPath (Join-Path $Runtime 'node_modules\@whiskeysockets\baileys\package.json')
  if ((-not $hasHelper -or -not $hasBaileys) -and (Test-Path -LiteralPath $source)) {
    # A half-finished local runtime would keep the broken files, so clear it
    # first (only when this was auto/explicitly chosen, never a user folder).
    $localItem = Get-ChildItem -LiteralPath $Runtime -Force -ErrorAction SilentlyContinue
    if ($localItem) {
      Write-Host ""
      Write-Host ("== clearing incomplete runtime at " + $Runtime)
      Get-ChildItem -LiteralPath $Runtime -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host ""
    Write-Host ("== copying runtime from the app folder to " + $Runtime)
    Write-Host "   (this forces Google Drive to download every file once)"
    & robocopy.exe $source $Runtime /E /COPY:DAT /R:2 /W:2 /MT:16 /NFL /NDL /NP | Out-Host
    $rc = $LASTEXITCODE
    Write-Host ("   robocopy exit " + $rc + " (0-7 = success)")
  }
}

New-Item -ItemType Directory -Force -Path $Runtime | Out-Null
try { Start-Transcript -Path $LogFile -Append | Out-Null } catch { }

function Step($m) { Write-Host ""; Write-Host ("== " + $m) }
function Ok($m)   { Write-Host ("   " + $m) }
function Die($m)  { Write-Host ("   ERROR: " + $m) -ForegroundColor Red; throw $m }

$is64 = ($env:PROCESSOR_ARCHITECTURE -ne 'x86')
$electronVer = '33.4.11'
$nodeVer = 'v24.15.0'

Write-Host "JigudaWA+ Pro : runtime setup"
Write-Host "App folder : $App"
Write-Host "Runtime    : $Runtime"

# ---------------- node ----------------

function Find-NodePair {
  $cands = @()
  if ($env:ProgramFiles)          { $cands += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  if (${env:ProgramFiles(x86)})   { $cands += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
  if ($env:LOCALAPPDATA)          { $cands += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
  $cands += (Join-Path $App '..\node.exe')
  $cands += (Join-Path $Runtime 'node\node.exe')
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  foreach ($c in $cands) {
    if (-not $c) { continue }
    if (-not (Test-Path -LiteralPath $c)) { continue }
    $dir = Split-Path -Parent $c
    $npm = Join-Path $dir 'npm.cmd'
    if (Test-Path -LiteralPath $npm) { return @{ node = $c; npm = $npm } }
  }
  return $null
}

Step "1/5  Node / npm"
$pair = Find-NodePair
if ($pair) {
  Ok ("using " + $pair.node)
} else {
  Ok "no complete node+npm found - downloading portable Node $nodeVer"
  $arch = if ($is64) { 'x64' } else { 'x86' }
  $zip = Join-Path $env:TEMP ("node-$nodeVer-win-$arch.zip")
  $url = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-win-$arch.zip"
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  $tmp = Join-Path $Runtime 'node-tmp'
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  $inner = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not $inner) { Die "could not extract Node" }
  $dest = Join-Path $Runtime 'node'
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  Move-Item -LiteralPath $inner.FullName -Destination $dest
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  $pair = @{ node = (Join-Path $dest 'node.exe'); npm = (Join-Path $dest 'npm.cmd') }
  if (-not (Test-Path $pair.node)) { Die "Node download/extract failed" }
  Ok ("installed " + $pair.node)
}

$node = $pair.node
$npm  = $pair.npm

Step "2/5  Renamed backend helper"
$helper = Join-Path $Runtime 'jiguda-helper.exe'
if (Test-Path $helper) {
  Ok "jiguda-helper.exe already present"
} else {
  Copy-Item -LiteralPath $node -Destination $helper -Force
  Ok "created jiguda-helper.exe from node.exe"
}

# ---------------- electron ----------------

function Install-ElectronDist($distDir) {
  $dst = Join-Path $Runtime 'JigudaWA-runtime'
  if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
  Copy-Item -LiteralPath $distDir -Destination $dst -Recurse -Force
  $exe = Join-Path $dst 'electron.exe'
  if (Test-Path $exe) { Rename-Item -LiteralPath $exe -NewName 'JigudaWA.exe' }
  $check = Join-Path $dst 'JigudaWA.exe'
  if (-not (Test-Path $check)) { Die "could not create JigudaWA.exe" }
}

Step "3/5  Electron runtime"
$renamed = Join-Path $Runtime 'JigudaWA-runtime\JigudaWA.exe'
$electronDist = Join-Path $Runtime 'node_modules\electron\dist'
$electronParts = @(
  (Join-Path $Runtime 'JigudaWA-runtime\JigudaWA.exe'),
  (Join-Path $Runtime 'JigudaWA-runtime\resources.pak'),
  (Join-Path $Runtime 'JigudaWA-runtime\icudtl.dat'),
  (Join-Path $Runtime 'JigudaWA-runtime\ffmpeg.dll')
)
$electronOk = $true
foreach ($f in $electronParts) { if (-not (Test-Path -LiteralPath $f)) { $electronOk = $false } }
if ($electronOk) {
  Ok "JigudaWA.exe runtime already present"
} elseif (Test-Path (Join-Path $electronDist 'electron.exe')) {
  Ok "creating/repairing JigudaWA.exe from the installed Electron"
  Install-ElectronDist $electronDist
} else {
  Ok "installing Electron $electronVer (needs internet)"
  Push-Location $Runtime
  try {
    & $npm install "electron@$electronVer" --no-audit --no-fund --cache (Join-Path $Runtime 'npm-cache')
  } finally { Pop-Location }
  if (Test-Path (Join-Path $electronDist 'electron.exe')) {
    Install-ElectronDist $electronDist
  } else {
    Ok "npm could not install Electron - downloading the official zip"
    $arch = if ($is64) { 'win32-x64' } else { 'win32-ia32' }
    $zip = Join-Path $env:TEMP ("electron-v$electronVer-$arch.zip")
    $url = "https://github.com/electron/electron/releases/download/v$electronVer/electron-v$electronVer-$arch.zip"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    $tmp = Join-Path $Runtime 'electron-tmp'
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    Install-ElectronDist $tmp
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
  Ok "created JigudaWA.exe"
}

# ---------------- backend ----------------

Step "4/5  Backend packages"
$baileys = Join-Path $Runtime 'node_modules\@whiskeysockets\baileys\package.json'

# A runtime that arrived by Google Drive sync can be incomplete: the folder
# exists but individual packages are missing. Check every required package,
# not just Baileys, so a half-synced copy is repaired instead of trusted.
$requiredPkgs = @(
  '@whiskeysockets\baileys',
  'pino',
  'node-ical',
  'qrcode',
  'xlsx'
)
function Get-MissingBackend {
  $out = @()
  foreach ($pkg in $requiredPkgs) {
    $p = Join-Path $Runtime ('node_modules\' + $pkg + '\package.json')
    if (-not (Test-Path -LiteralPath $p)) { $out += $pkg }
  }
  return $out
}

$missingBackend = Get-MissingBackend
if ($missingBackend.Count -eq 0) {
  $ver = (Get-Content -LiteralPath $baileys -Raw | ConvertFrom-Json).version
  Ok "Baileys $ver and all backend packages already installed"
} else {
  Ok ("missing: " + ($missingBackend -join ', ') + " - installing")
  Push-Location $Runtime
  try {
    & $npm install '@whiskeysockets/baileys@7.0.2' 'pino@^9.5.0' 'node-ical@^0.27.6' 'qrcode@^1.5.4' 'xlsx@^0.18.5' --no-audit --no-fund --cache (Join-Path $Runtime 'npm-cache')
    if ($LASTEXITCODE -ne 0) { Die "npm install failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
  $missingBackend = Get-MissingBackend
  if ($missingBackend.Count -ne 0) { Die ("backend packages still missing: " + ($missingBackend -join ', ')) }
  Ok "backend packages installed"
}

# Files can exist yet be incomplete after a partial Google Drive sync. Really
# load every backend module so a missing transitive file is caught here, not
# as a silent "helper is starting" screen later.
$requireScript = 'require("@whiskeysockets/baileys");require("pino");require("node-ical");require("qrcode");require("xlsx");console.log("backend ok")'
$checkFile = Join-Path $Runtime 'check-backend.js'
[System.IO.File]::WriteAllText($checkFile, $requireScript)
$env:NODE_PATH = Join-Path $Runtime 'node_modules'
& $node $checkFile | Out-Host
if ($LASTEXITCODE -ne 0) {
  Ok "backend module check failed - repairing packages"
  Push-Location $Runtime
  try {
    & $npm install '@whiskeysockets/baileys@7.0.2' 'pino@^9.5.0' 'node-ical@^0.27.6' 'qrcode@^1.5.4' 'xlsx@^0.18.5' --no-audit --no-fund --cache (Join-Path $Runtime 'npm-cache')
  } finally { Pop-Location }
  & $node $checkFile | Out-Host
  if ($LASTEXITCODE -ne 0) { Die "backend packages cannot be loaded (exit $LASTEXITCODE)" }
}
Remove-Item -LiteralPath $checkFile -Force -ErrorAction SilentlyContinue
Ok "backend packages load correctly"

Step "5/5  Final check"
$missing = @()
if (-not (Test-Path $helper)) { $missing += 'jiguda-helper.exe' }
if (-not (Test-Path $renamed) -and -not (Test-Path (Join-Path $electronDist 'electron.exe'))) { $missing += 'JigudaWA.exe' }
if ((Get-MissingBackend).Count -ne 0) { $missing += 'backend packages' }
if ($missing.Count) { Die ("still missing: " + ($missing -join ', ')) }

@(
  "JigudaWA+ Pro runtime",
  "installed: $(Get-Date -Format o)",
  "runtime: $Runtime",
  "node: $node",
  "electron: $electronVer",
  "baileys: 7.0.2"
) | Set-Content -LiteralPath (Join-Path $Runtime 'runtime-ok.txt') -Encoding UTF8

Write-Host ""
Write-Host "Done. Everything is inside:" -ForegroundColor Green
Write-Host "  $Runtime"
Write-Host ""
try { Stop-Transcript | Out-Null } catch { }
exit 0
