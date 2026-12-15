# Building the Windows installer

Short guide for building this fork as an installable Windows app. Full details and
prerequisites are in [docs/operations/00_development.md](docs/operations/00_development.md).

## Prerequisites (build machine)

- Node.js (the repo pins 26.x, and 24.x also worked) with `corepack` enabled.
- `pnpm` on `PATH`. The build calls `pnpm` directly. If you only have corepack, put a
  `pnpm.cmd` with `@corepack pnpm %*` on `PATH`.
- Visual Studio Build Tools with MSVC and the Windows 10/11 SDK, plus Rust with the
  `x86_64-pc-windows-msvc` target and Python 3. A preflight check reports anything missing.

## Build

From the repo root in PowerShell:

```powershell
corepack pnpm install --frozen-lockfile
$env:T3CODE_DESKTOP_WINDOWS_PAYLOAD_FILE_LIMIT = "128"
node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64
# same as: vp run dist:desktop:win:x64
```

A full build takes about 5–10 minutes. Add `--skip-build` to reuse the existing `dist`
output, or `--keep-stage` to keep the unpacked app under `%TEMP%\t3code-desktop-win-stage-*`.

`T3CODE_DESKTOP_WINDOWS_PAYLOAD_FILE_LIMIT` raises the packaged file-count guard, which
defaults to 80. The server compile cache alone adds about 38 files, so the default limit
fails the build. The current payload is about 111 files.

## Output

The installer is written to `release\` (gitignored):

- `release\T3-Code-<version>-x64.exe`: the NSIS installer, about 314 MB
- `release\T3-Code-<version>-x64.exe.blockmap`, `release\builder-debug.yml`: build metadata, not needed for installing

## Install on another PC

1. Copy `T3-Code-<version>-x64.exe` to the PC and run it. It installs per-user with no admin
   rights needed.
2. The build is unsigned, so SmartScreen will warn. Click **More info → Run anyway**.
3. For GitHub Copilot, sign in once with the GitHub CLI (`gh auth login`) or the Copilot CLI
   on that PC. Then turn on **GitHub Copilot** in Settings (provider list). It's off by
   default.

## Testing next to another T3 Code install

The app is single-instance. If another T3 Code build is already running, the new one exits.
To test side by side, start it with a separate profile:

```powershell
$env:APPDATA = "$env:TEMP\t3-test\appdata"; $env:T3CODE_HOME = "$env:TEMP\t3-test\home"
& "<path>\T3 Code (Beta).exe"
```

On first launch the app adds `<T3CODE_HOME>\bin` to the user `PATH`. Remove that entry when
you delete a test profile.
