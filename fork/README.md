# C3 Code (Local Fork)

C3 Code is a local fork of T3 Code with distinct blueprint-blue branding and an in-app **Personal / Work** profile switcher.

## Why It Exists

- **Distinct visual identity:** Uses the blueprint blue icon, `C3 Code` app/product name, and `com.t3tools.c3code` AppUserModelId so it is unmistakably distinct from stock T3 Code and installs under `%LOCALAPPDATA%\Programs\C3 Code` (or `%LOCALAPPDATA%\T3CodeLocalFork`).
- **Shared T3 directory names for Personal:** Keeps `~/.t3` and `%APPDATA%\t3code-v2` for the default **Personal** profile so existing personal workspaces work out of the box and Linked Environments stay compatible with stock T3 Code.
- **Isolated Work profile:** Switching to **Work** opens or focuses a concurrent window on `~/.t3-work` and `%APPDATA%\t3code-work` (skipping stock `Local State` safeStorage copy) without restarting or interrupting running agents in Personal, keeping work workspaces and Linked Environments isolated.
- **Zero telemetry / feedback on Work:** When running the **Work** profile (`T3CODE_PROFILE=work`), all outbound product analytics (`ingest.t3.codes`), OpenTelemetry exports (traces/metrics/logs), T3 Connect relay tracing, and agent feedback (`t3_feedback` tools, feedback cards, and Labs feedback settings) are hard-disabled across desktop, server, WSL backend, and web — even if environment variables or settings files try to enable them.

## Profiles & Paths

| Profile                         | State Dir             | Electron `userData` (Windows) | AppUserModelId            | Display Name     |
| ------------------------------- | --------------------- | ----------------------------- | ------------------------- | ---------------- |
| **Personal** (default)          | `~/.t3/userdata`      | `%APPDATA%\t3code-v2`         | `com.t3tools.c3code`      | `C3 Code`        |
| **Work**                        | `~/.t3-work/userdata` | `%APPDATA%\t3code-work`       | `com.t3tools.c3code.work` | `C3 Code (Work)` |
| **Dev** (`VITE_DEV_SERVER_URL`) | `~/.t3/dev`           | `%APPDATA%\t3code-dev`        | `com.t3tools.t3code.dev`  | `C3 Code`        |

- **Active profile marker:** `%APPDATA%\t3code-active-profile` (deleted for Personal, contains `work` for Work). It sits beside profile folders because Electron locks `userData` before app services start.
- **Env override:** `T3CODE_PROFILE=work` forces a profile for a launch. In-app switching writes `t3code-active-profile` and spawns a detached peer instance with `T3CODE_PROFILE=<target>` (if that profile is already running, Electron's per-`userData` single-instance lock focuses its window immediately without restarting).
- **In-app switchers:**
  - Sidebar footer (`SidebarProfileSwitcher`) + `Work` badge in the sidebar header when active.
  - **Settings → Appearance → Profile**.
  - **Command Palette:** `Switch to Work profile` / `Switch to Personal profile`.

## Multi-machine setup

- **Personal:** Use the three T3 Connect slots for cd-srv, G14, and the Siemens laptop.
- **Work:** On cd-srv, G14, and the Siemens laptop, use the Work profile and Tailscale HTTPS; do not link Work to T3 Connect. Enable only `acpRegistry_github_copilot` for Work, with that profile's own Copilot sign-in. cd-srv Work is reachable at `https://cd-srv.tail3ed388.ts.net:8451`.
- **G14 and Siemens setup:** Install a profile-aware C3 Code build, select Work, and link each machine's Work environment to cd-srv Work using the HTTPS address above while connected to Tailscale. Keep each machine's Personal profile linked only to Personal environments.
- **Optional workers:** Containerized Work Copilot ACP workers on cd-srv and G14 are follow-up work; keep their credentials and state in the Work profile.
- **Windows installer:** After Auto-Hotswap is merged, build and install the Windows NSIS package with `vp run dist:desktop:win:x64` on the Siemens laptop.

## Work Profile GitLab Setup

The Work server keeps `glab` credentials in its profile state directory: `%USERPROFILE%\.t3-work\userdata\glab-cli` on the Windows Work laptop and `~/.t3-work/userdata/glab-cli` on `cd-srv (Work)`. Personal keeps using the normal `glab` config. To authenticate the corporate or self-hosted GitLab host, run this once on each machine, replacing `<gitlab-host>` with its hostname:

Windows PowerShell:

```powershell
$env:GLAB_CONFIG_DIR = "$HOME\.t3-work\userdata\glab-cli"
glab auth login --hostname <gitlab-host>
Remove-Item Env:GLAB_CONFIG_DIR
```

cd-srv (Work):

```sh
GLAB_CONFIG_DIR="$HOME/.t3-work/userdata/glab-cli" glab auth login --hostname <gitlab-host>
```

GitLab MRs and issues use the credentials local to each Work machine, so authenticate both the laptop and cd-srv. The Auto-Hotswap design below transfers thread/checkpoint state, not GitLab credentials; a Work peer uses its own isolated `glab` login when it continues the thread.

## Auto-Hotswap design

PeerLinks verifies the environment and profile behind a route before handing out a credential. Legacy descriptors are usable by Personal. Work requires an explicit Work descriptor and a Tailscale HTTPS origin. The existing thread heartbeat is scoped to a reader and measures reachability. Orchestration recovery settles local runs after a provider process disappears. An automatic continuation needs its own execution-ownership boundary.

Use cd-srv as the authority for explicitly enrolled threads. Store a per-thread owner and generation in the standby's profile database and grant one source a renewable execution lease. The source must stop its provider and children before the lease can be reassigned and check ownership before dispatch and startup recovery. Use host-level fencing where a provider or its tools can outlive the local supervisor. Missed heartbeats trigger a liveness check after a grace period. The standby can promote only after the source is fenced. This matters during a partition or long suspend, when the source may still have a live provider process.

While the source owns the thread, transfer a bounded conversation snapshot and the Git objects for a hidden checkpoint ref to an explicitly mapped project. Write the snapshot pointer after the objects reach the standby. Transfer only changed snapshots and store them in the receiving profile's data home. Use the destination's own provider credentials and permission ceiling. For promotion, restore into a dedicated worktree and submit the continuation with a deterministic command ID derived from the source run and generation.

On reconnection, the source reconciles with the authority before recovering its local run. The standby keeps ownership until a deliberate handback reaches a safe boundary. Handback transfers the final snapshot, settles the standby run, and advances the generation before the source can resume. A resumed turn must account for external actions that could have completed after the last snapshot.

## Upstream PR Separation

Fork-only identity is isolated from generic profile-switching logic so feature work can be submitted as bounded PRs to `upstream/main` (`pingdotgg/t3code`):

- **Upstreamable (brand-agnostic) profile switching:**
  - `packages/contracts/src/ipc.ts` — `DesktopProfileId`, `DesktopProfileSwitchResult`, `DesktopAppBranding.profile`, `DesktopBridge.switchProfile`.
  - `apps/desktop/src/app/DesktopProfile.ts`, `DesktopUserData.ts`, `DesktopConfig.ts`, `DesktopStatePaths.ts`, `DesktopPreReadyPlatform.ts`.
  - `apps/desktop/src/ipc/channels.ts`, `DesktopIpcHandlers.ts`, `methods/profile.ts`, `apps/desktop/src/preload.ts`.
  - `apps/web/src/desktopProfile.ts`, `branding.ts`, `SidebarStageBackdrop.tsx`, `components/sidebar/SidebarChrome.tsx`, `components/sidebar/SidebarProfileSwitcher.tsx`, `components/settings/AppearanceSettingsPanel.tsx`, `components/CommandPalette.tsx`, and `apps/web/src/i18n/translations/*`.
- **Fork-only (keep out of upstream PRs):**
  - `apps/desktop/src/app/ForkBranding.ts` (and the 3 constants imported into `DesktopEnvironment.ts`).
  - `apps/desktop/package.json` (`productName`), `apps/desktop/resources/installer.nsh`.
  - `scripts/build-desktop-artifact.ts`, `scripts/local-fork-update.ts`, `scripts/verify-windows-desktop-artifact.ts`.
  - `.github/workflows/release-fork-windows.yml` and `fork/`.

## Local Windows Devspace

- **Repository checkout:** `C:\Dev\projects\c3code` (with `origin` → `CesarDavidXI/t3code-cd` and `upstream` → `pingdotgg/t3code`).
- **Local fork install root:** `%LOCALAPPDATA%\T3CodeLocalFork`
  - `native\win-unpacked\` — active unpacked Windows build (`C3 Code.exe`).
  - `Start C3 Code.ps1` / `Update C3 Code.ps1` — synced from `fork/windows/launch.ps1` and `fork/windows/update.ps1`.
  - `build-tools\` — Corepack-shimmed `pnpm` for local packaging.
- **Updating locally:** Run `fork/windows/update.ps1` (or `Update C3 Code.ps1`), then quit C3 Code from the tray and relaunch via `Start C3 Code.ps1` to swap in the staged build atomically.
