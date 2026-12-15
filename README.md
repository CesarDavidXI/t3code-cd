<p align="center">
  <img src="./fork/assets/c3-blueprint-1024.png" width="84" height="84" alt="C3 Code logo" />
</p>

<h1 align="center">C3 Code</h1>

<p align="center">
  An unofficial, independent fork of <a href="https://github.com/pingdotgg/t3code">T3 Code</a> built for isolated Personal &amp; Work workflows, zero work telemetry, automatic provider failover, and an opt-in Dynamic Island HUD.
</p>

<p align="center">
  <a href="https://github.com/CesarDavidXI/t3code-cd/releases"><strong>Releases</strong></a> ·
  <a href="#what-c3-code-adds">Features</a> ·
  <a href="#install--build">Install &amp; Build</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/pingdotgg/t3code">Upstream T3 Code</a>
</p>

> **Unofficial Fork Notice:** C3 Code is an independent fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). It is **not** affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [License &amp; Trademarks](#license--trademarks).

## What C3 Code adds

C3 Code builds on T3 Code's multi-agent control plane (Claude Code, Codex, Copilot, OpenCode, Cursor, Gemini CLI, Grok, Kiro, and any [ACP](./docs/user/providers-acp.md) agent) with features tailored for daily Personal + Work engineering on Windows and Linux:

- **Isolated Personal &amp; Work profiles.** Run `--profile personal` and `--profile work` side by side with completely separate databases, settings, credentials, and backend ports. Switch or launch the other profile from **Settings → Appearance** or the **Command Palette**.
- **Strict Work-profile privacy.** Telemetry, analytics, OTLP export, and feedback reporting are hard-disabled in the Work profile, alongside isolated `glab` and `opencode` environment handling.
- **Auto-Hotswap failover.** Automatically detects provider quota exhaustion or outages and fails over to a healthy fallback provider with cooldown tracking.
- **Opt-in Dynamic Island HUD.** A Vibe Island-inspired flush top-center notch showing live agent sessions across Personal and Work profiles, pinned permission/question cards with click-to-jump, and a compact quota footer. **Disabled by default** — enable it anytime in **Settings → Appearance** or via **Command Palette → Toggle Dynamic Island**.
- **Windows-first packaging &amp; CLI reliability.** Native Copilot `.exe` unwrapping (avoiding `.cmd` shim breakage), a one-command local Windows updater (`fork\windows\update.ps1`), and automated Windows NSIS releases.

## Install &amp; Build

### Windows installer (recommended)

Download the latest `C3-Code-*-x64.exe` installer from [Releases](https://github.com/CesarDavidXI/t3code-cd/releases).

### Local Windows fork updater (from source)

```powershell
git clone https://github.com/CesarDavidXI/t3code-cd.git
cd t3code-cd
.\fork\windows\update.ps1
```

This builds the desktop, server, and web artifacts, validates the packaged Windows payload, runs the desktop smoke test, and stages the updated `win-unpacked` build locally.

### Running Personal vs. Work profiles

```powershell
# Personal profile (default)
& "C3 Code.exe" --profile personal

# Isolated Work profile (no telemetry, separate userdata & port)
& "C3 Code.exe" --profile work
```

### Development

See the [development runbook](./docs/operations/00_development.md#first-checkout) for prerequisites (`vp`, Node.js, Rust) and running `vp run dev`.

## Versioning

C3 Code uses its own independent SemVer series (starting at `0.0.1`) rather than upstream T3 Code's version numbers, so fork releases remain clearly distinct from upstream.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Outside agents over MCP](./docs/user/outside-agents.md)
- [Architecture overview](./docs/internals/01_architecture.md)

## License &amp; Trademarks

- Source code is licensed under the [MIT License](./LICENSE), preserving upstream copyright and license terms from [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
- **C3 Code** uses its own name, wordmark, and application icons. The MIT license does not grant any rights to T3 Tools, Inc.'s trademarks or branding (see [TRADEMARK.md](./TRADEMARK.md)).
