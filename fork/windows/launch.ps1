param([switch]$Check, [switch]$ApplyOnly)
$ErrorActionPreference = 'Stop'
$lock = [System.IO.File]::Open((Join-Path $PSScriptRoot '.local-fork-launch.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
$native = Join-Path $PSScriptRoot 'native'
$forkBuild = Join-Path $native 'win-unpacked'
$forkExe = Join-Path $forkBuild 'T3 Code (Nightly).exe'
$legacyBuild = Join-Path $native 'win-unpacked-quota-fix'
$readyFile = '.local-fork-ready'
$t3Profile = Join-Path $env:USERPROFILE '.t3'
$desktopProfile = Join-Path $env:APPDATA 't3code-v2'
$officialDir = Join-Path $env:LOCALAPPDATA 'Programs\t3code'
$processes = @(Get-Process -Name 'T3 Code (Nightly)','T3 Code' -ErrorAction SilentlyContinue)
$officialRunning = [bool]($processes | Where-Object { $_.Path -like "$officialDir\*" })
$forkRunning = [bool]($processes | Where-Object { $_.Path -like "$forkBuild\*" })
$candidates = @(Get-ChildItem -LiteralPath $native -Directory | Where-Object {
  $_.Name -match '^win-unpacked-update-[a-f0-9]{12}$' -and
    (Test-Path -LiteralPath (Join-Path $_.FullName $readyFile) -PathType Leaf)
})
$legacyPending = (Test-Path -LiteralPath (Join-Path $legacyBuild 'T3 Code (Nightly).exe') -PathType Leaf) -and
  -not (Test-Path -LiteralPath (Join-Path $forkBuild $readyFile) -PathType Leaf)
if ($Check) {
  [pscustomobject]@{
    Executable = $forkExe
    NativeBuildPresent = Test-Path -LiteralPath $forkExe -PathType Leaf
    ExistingThreadDatabase = Test-Path -LiteralPath (Join-Path $t3Profile 'userdata\statev2.sqlite') -PathType Leaf
    ExistingDesktopProfile = Test-Path -LiteralPath $desktopProfile -PathType Container
    StockAppRunning = $officialRunning
    ForkAppRunning = $forkRunning
    UpdatePending = $candidates.Count -gt 0 -or $legacyPending
  }
  exit
}
if ($candidates.Count -gt 1) {
  throw 'Multiple fork updates are ready; preserve them and resolve the ambiguity before launching.'
}
if ($officialRunning -or ($forkRunning -and ($candidates.Count -gt 0 -or $legacyPending))) {
  if ($ApplyOnly) { throw 'Quit the running T3 Code before applying an update.' }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show(
    'Quit T3 Code from its Windows tray menu, then open T3 Code Local Fork again. Your existing threads and connections will be kept.',
    'T3 Code Local Fork'
  )
  exit
}
$pending = if ($candidates.Count -eq 1) { $candidates[0].FullName } elseif ($legacyPending) { $legacyBuild } else { $null }
if ($pending) {
  if (-not (Test-Path -LiteralPath (Join-Path $pending 'T3 Code (Nightly).exe') -PathType Leaf)) {
    throw "Ready update is missing its executable: $pending"
  }
  if (-not (Test-Path -LiteralPath $forkExe -PathType Leaf)) {
    throw "Existing fork executable is missing: $forkExe"
  }
  $previous = Join-Path $native ("win-unpacked-previous-" + [guid]::NewGuid().ToString('N'))
  Move-Item -LiteralPath $forkBuild -Destination $previous
  try {
    Move-Item -LiteralPath $pending -Destination $forkBuild
  } catch {
    Move-Item -LiteralPath $previous -Destination $forkBuild
    throw
  }
}
if ($ApplyOnly) { exit }
if (-not (Test-Path -LiteralPath $forkExe -PathType Leaf)) {
  throw "Windows build missing: $forkExe"
}
$env:T3CODE_HOME = $t3Profile
$env:T3CODE_DISABLE_AUTO_UPDATE = 'true'
Remove-Item Env:T3CODE_PORT_OFFSET,Env:VITE_DEV_SERVER_URL -ErrorAction SilentlyContinue
Start-Process -FilePath $forkExe -WorkingDirectory $forkBuild
} finally {
  $lock.Dispose()
}
