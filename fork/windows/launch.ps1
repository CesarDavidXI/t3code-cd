param(
  [switch]$Check,
  [switch]$ApplyOnly,
  [string]$InstallRoot = $PSScriptRoot,
  [int]$WaitForPid = 0,
  [string]$Profile = ''
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
  $InstallRoot = $PSScriptRoot
}
$native = Join-Path $InstallRoot 'native'
$forkBuild = Join-Path $native 'win-unpacked'
if ($WaitForPid -gt 0) {
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $parentStillRunning = [bool](Get-Process -Id $WaitForPid -ErrorAction SilentlyContinue)
    $forkChildrenRunning = [bool](
      @(Get-Process -Name 'C3 Code','T3 Code (Nightly)','T3 Code','t3-resource-monitor' -ErrorAction SilentlyContinue) |
        Where-Object { $_.Path -like "$forkBuild\*" }
    )
    if (-not $parentStillRunning -and -not $forkChildrenRunning) {
      break
    }
    Start-Sleep -Milliseconds 150
  }
  Start-Sleep -Milliseconds 250
}
$lock = [System.IO.File]::Open((Join-Path $InstallRoot '.local-fork-launch.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
function Resolve-ForkExe([string]$dir) {
  foreach ($name in @('C3 Code.exe', 'T3 Code (Nightly).exe', 'T3 Code.exe')) {
    $candidate = Join-Path $dir $name
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }
  return (Join-Path $dir 'C3 Code.exe')
}
$forkExe = Resolve-ForkExe $forkBuild
$activationMarker = Join-Path $native '.local-fork-activation-pending'
$readyFile = '.local-fork-ready'
$t3Profile = Join-Path $env:USERPROFILE '.t3'
$desktopProfile = Join-Path $env:APPDATA 't3code-v2'
$officialDir = Join-Path $env:LOCALAPPDATA 'Programs\t3code'
$processes = @(Get-Process -Name 'C3 Code','T3 Code (Nightly)','T3 Code' -ErrorAction SilentlyContinue)
$officialRunning = [bool]($processes | Where-Object { $_.Path -like "$officialDir\*" })
$forkRunning = [bool]($processes | Where-Object { $_.Path -like "$forkBuild\*" })
if (Test-Path -LiteralPath $activationMarker -PathType Leaf) {
  if (Test-Path -LiteralPath $forkExe -PathType Leaf) {
    Remove-Item -LiteralPath $activationMarker
  } else {
    if (Test-Path -LiteralPath $forkBuild) {
      throw "Activation recovery found an incomplete current build: $forkBuild"
    }
    if ($processes | Where-Object { $_.Path -like ($native + '\win-unpacked-previous-*\*') }) {
      throw 'Quit the running previous fork build before recovering the interrupted activation.'
    }
    $previousName = [System.IO.File]::ReadAllText($activationMarker).Trim()
    if ($previousName -notmatch '^win-unpacked-previous-[a-f0-9]{32}$') {
      throw 'Activation recovery marker is invalid; preserve the build directories and resolve it manually.'
    }
    $previousBuild = Join-Path $native $previousName
    if (-not (Test-Path -LiteralPath (Resolve-ForkExe $previousBuild) -PathType Leaf)) {
      throw "Activation recovery cannot find the previous executable: $previousBuild"
    }
    Move-Item -LiteralPath $previousBuild -Destination $forkBuild
    Remove-Item -LiteralPath $activationMarker
    $forkExe = Resolve-ForkExe $forkBuild
  }
}
$candidates = @(Get-ChildItem -LiteralPath $native -Directory | Where-Object {
  $_.Name -match '^win-unpacked-update-[a-f0-9]{12}$' -and
    (Test-Path -LiteralPath (Join-Path $_.FullName $readyFile) -PathType Leaf)
})
if ($Check) {
  [pscustomobject]@{
    Executable = $forkExe
    NativeBuildPresent = Test-Path -LiteralPath $forkExe -PathType Leaf
    ExistingThreadDatabase = Test-Path -LiteralPath (Join-Path $t3Profile 'userdata\statev2.sqlite') -PathType Leaf
    ExistingDesktopProfile = Test-Path -LiteralPath $desktopProfile -PathType Container
    StockAppRunning = $officialRunning
    ForkAppRunning = $forkRunning
    UpdatePending = $candidates.Count -gt 0
  }
  exit
}
if ($candidates.Count -gt 1) {
  throw 'Multiple fork updates are ready; preserve them and resolve the ambiguity before launching.'
}
if ($forkRunning -and $candidates.Count -gt 0) {
  if ($ApplyOnly) { throw 'Quit the running C3 Code before applying an update.' }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show(
    'Quit C3 Code from its Windows tray menu, then open C3 Code again. Your existing threads and connections will be kept.',
    'C3 Code'
  )
  exit
}
$pending = if ($candidates.Count -eq 1) { $candidates[0].FullName } else { $null }
if ($pending) {
  if (-not (Test-Path -LiteralPath (Resolve-ForkExe $pending) -PathType Leaf)) {
    throw "Ready update is missing its executable: $pending"
  }
  if (-not (Test-Path -LiteralPath $forkExe -PathType Leaf)) {
    throw "Existing fork executable is missing: $forkExe"
  }
  $previous = Join-Path $native ("win-unpacked-previous-" + [guid]::NewGuid().ToString('N'))
  [System.IO.File]::WriteAllText(
    $activationMarker,
    [System.IO.Path]::GetFileName($previous),
    [System.Text.UTF8Encoding]::new($false)
  )
  Move-Item -LiteralPath $forkBuild -Destination $previous
  try {
    Move-Item -LiteralPath $pending -Destination $forkBuild
  } catch {
    if (-not (Test-Path -LiteralPath $forkBuild) -and (Test-Path -LiteralPath $previous)) {
      Move-Item -LiteralPath $previous -Destination $forkBuild
      Remove-Item -LiteralPath $activationMarker
    }
    throw
  }
  Remove-Item -LiteralPath $activationMarker
  $forkExe = Resolve-ForkExe $forkBuild
  $staleBackups = @(
    Get-ChildItem -LiteralPath $native -Directory |
      Where-Object { $_.Name -match '^win-unpacked-previous-[a-f0-9]{32}$' } |
      Sort-Object -Property LastWriteTimeUtc -Descending |
      Select-Object -Skip 2
  )
  foreach ($stale in $staleBackups) {
    Remove-Item -LiteralPath $stale.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
}
if ($ApplyOnly) { exit }
if (-not (Test-Path -LiteralPath $forkExe -PathType Leaf)) {
  throw "Windows build missing: $forkExe"
}
$env:T3CODE_LOCAL_FORK_ROOT = $InstallRoot
$repoMarker = Join-Path $InstallRoot '.local-fork-repo'
if ([string]::IsNullOrWhiteSpace($env:T3CODE_LOCAL_FORK_REPO) -and (Test-Path -LiteralPath $repoMarker -PathType Leaf)) {
  $recordedRepo = [System.IO.File]::ReadAllText($repoMarker).Trim()
  if (-not [string]::IsNullOrWhiteSpace($recordedRepo) -and (Test-Path -LiteralPath $recordedRepo -PathType Container)) {
    $env:T3CODE_LOCAL_FORK_REPO = $recordedRepo
  }
}
if (-not [string]::IsNullOrWhiteSpace($Profile)) {
  $env:T3CODE_PROFILE = $Profile
}
Remove-Item Env:T3CODE_PORT_OFFSET,Env:VITE_DEV_SERVER_URL -ErrorAction SilentlyContinue
Start-Process -FilePath $forkExe -WorkingDirectory $forkBuild
} finally {
  $lock.Dispose()
}
