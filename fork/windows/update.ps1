$ErrorActionPreference = 'Stop'
$repoRoot = if (Test-Path -LiteralPath 'C:\Dev\projects\c3code' -PathType Container) {
  'C:\Dev\projects\c3code'
} else {
  'C:\Dev\t3code'
}
$updater = Join-Path $repoRoot 'scripts\local-fork-update.ts'
if (-not (Test-Path -LiteralPath $updater -PathType Leaf)) {
  throw "Local fork updater not found: $updater"
}
$installRoot = Join-Path $env:LOCALAPPDATA 'T3CodeLocalFork'
$buildTools = Join-Path $installRoot 'build-tools'
$null = New-Item -ItemType Directory -Path $buildTools -Force
$env:PATH = "$buildTools;$env:PATH"
& corepack enable --install-directory $buildTools pnpm
if ($LASTEXITCODE -ne 0) {
  throw "Corepack could not prepare the pinned pnpm command (exit code $LASTEXITCODE)."
}
$lock = [System.IO.File]::Open(
  (Join-Path $installRoot '.local-fork-launch.lock'),
  'OpenOrCreate',
  'ReadWrite',
  'None'
)
try {
  & node $updater
  if ($LASTEXITCODE -ne 0) {
    throw "Local fork updater failed with exit code $LASTEXITCODE."
  }
} finally {
  $lock.Dispose()
}
