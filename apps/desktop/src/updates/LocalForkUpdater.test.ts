import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import * as LocalForkUpdater from "./LocalForkUpdater.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

const textStream = (value: string) => Stream.succeed(new TextEncoder().encode(value));

const makeCommandHandle = (stdout: string, exitCode = 0, stderr = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(42),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Stream.empty as never,
    stdout: stdout ? textStream(stdout) : Stream.empty,
    stderr: stderr ? textStream(stderr) : Stream.empty,
    all: stdout || stderr ? textStream(stdout + stderr) : Stream.empty,
    getInputFd: () => Stream.empty as never,
    getOutputFd: () => Stream.empty,
  });

const makeStubUpstream = (): ElectronUpdater.ElectronUpdater["Service"] => ({
  setFeedURL: () => Effect.void,
  setAutoDownload: () => Effect.void,
  setAutoInstallOnAppQuit: () => Effect.void,
  setChannel: () => Effect.void,
  setAllowPrerelease: () => Effect.void,
  allowDowngrade: Effect.succeed(false),
  setAllowDowngrade: () => Effect.void,
  setFullChangelog: () => Effect.void,
  setDisableDifferentialDownload: () => Effect.void,
  checkForUpdates: () => Effect.void,
  downloadUpdate: Effect.void,
  prepareInstall: Effect.void,
  quitAndInstall: () => Effect.void,
  on: () => Effect.void,
});

const makeStubElectronApp = (onQuit: () => void): ElectronApp.ElectronApp["Service"] => ({
  metadata: Effect.succeed({
    appVersion: "0.1.14-nightly.20261127.5345",
    appPath: "",
    isPackaged: true,
    resourcesPath: "",
    runningUnderArm64Translation: false,
  }),
  name: Effect.succeed("C3 Code"),
  systemLocale: Effect.succeed("en-US"),
  preferredSystemLanguages: Effect.succeed(["en-US"]),
  whenReady: Effect.void,
  requestSingleInstanceLock: () => Effect.succeed(true),
  quit: Effect.sync(onQuit),
  exit: () => Effect.void,
  relaunch: () => Effect.void,
  setPath: () => Effect.void,
  setName: () => Effect.void,
  setAboutPanelOptions: () => Effect.void,
  setAppUserModelId: () => Effect.void,
  getAppMetrics: Effect.succeed([]),
  setAsDefaultProtocolClient: () => Effect.succeed(true),
  setDesktopName: () => Effect.void,
  setDockIcon: () => Effect.void,
  appendCommandLineSwitch: () => Effect.void,
  onBeforeQuitForUpdate: () => Effect.void,
  removeCommandLineSwitch: () => Effect.void,
  on: () => Effect.void,
});

describe("LocalForkUpdater helpers", () => {
  it("computes strictly increasing channel-preserving versions", () => {
    const nextFutureDate = LocalForkUpdater.nextLocalForkBuildVersion(
      "0.1.14-nightly.20261127.5345",
      "20260420",
      2,
    );
    assert.equal(nextFutureDate, "0.1.14-nightly.20261127.5347");
    assert.equal(desktopUpdateChannelOf(nextFutureDate), "nightly");
    assert.isAbove(compareSemverVersions(nextFutureDate, "0.1.14-nightly.20261127.5345"), 0);

    const nextNewDay = LocalForkUpdater.nextLocalForkBuildVersion(
      "0.1.14-nightly.20260419.12",
      "20260420",
      3,
    );
    assert.equal(nextNewDay, "0.1.14-nightly.20260420.3");
    assert.isAbove(compareSemverVersions(nextNewDay, "0.1.14-nightly.20260419.12"), 0);

    const nextDirtyOnly = LocalForkUpdater.nextLocalForkBuildVersion(
      "0.1.14-nightly.20260420.3",
      "20260420",
      0,
    );
    assert.equal(nextDirtyOnly, "0.1.14-nightly.20260420.4");

    const nextStable = LocalForkUpdater.nextLocalForkBuildVersion("0.2.4", "20260420", 2);
    assert.equal(nextStable, "0.2.6");
    assert.equal(desktopUpdateChannelOf(nextStable), "latest");
  });

  it("parses progress lines and ready markers", () => {
    assert.equal(LocalForkUpdater.parseLocalForkProgressLine("[local-fork-progress] 25"), 25);
    assert.equal(LocalForkUpdater.parseLocalForkProgressLine("[local-fork-progress] 120"), 100);
    assert.isNull(LocalForkUpdater.parseLocalForkProgressLine("building desktop..."));

    assert.deepEqual(
      LocalForkUpdater.parseLocalForkReadyMarker(
        "abcdef123456\n0.1.14-nightly.20261127.5346\nabcdef123456:clean\n",
      ),
      {
        commit: "abcdef123456",
        version: "0.1.14-nightly.20261127.5346",
        fingerprint: "abcdef123456:clean",
      },
    );
    assert.isNull(LocalForkUpdater.parseLocalForkReadyMarker("not-a-commit"));
  });

  it.effect(
    "infers the install root from native/win-unpacked/resources and formats release notes",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join("C:", "Users", "cesar", "AppData", "Local", "T3CodeLocalFork");
        const resourcesPath = path.join(root, "native", "win-unpacked", "resources");
        const resolved = LocalForkUpdater.resolveLocalForkInstallRoot({
          configuredRoot: Option.none(),
          resourcesPath,
          path,
        });
        assert.equal(resolved, root);

        assert.equal(
          LocalForkUpdater.formatLocalForkReleaseNotes(["feat: first", "fix: second"], true),
          "- feat: first\n- fix: second\n- Uncommitted local changes in working tree",
        );
        assert.equal(
          LocalForkUpdater.formatLocalForkReleaseNotes([], false),
          "- Local fork changes ready to apply",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("LocalForkUpdater runtime", () => {
  it.effect("delegates to upstream ElectronUpdater when app-update.yml exists", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "c3-local-fork-nsis-" });
        const resourcesPath = path.join(root, "native", "win-unpacked", "resources");
        const appPath = path.join(resourcesPath, "app.asar");
        yield* fs.makeDirectory(appPath, { recursive: true });
        yield* fs.writeFileString(path.join(resourcesPath, "app-update.yml"), "provider: github\n");

        const upstream = makeStubUpstream();
        const envLayer = DesktopEnvironment.layer({
          dirname: root,
          homeDirectory: root,
          platform: "win32",
          processArch: "x64",
          appVersion: "0.1.14-nightly.20261127.5345",
          appPath,
          isPackaged: true,
          resourcesPath,
          runningUnderArm64Translation: false,
        });
        const updater = yield* LocalForkUpdater.make().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ElectronUpdater.ElectronUpdater, upstream),
              Layer.succeed(
                ElectronApp.ElectronApp,
                makeStubElectronApp(() => {}),
              ),
              Layer.succeed(
                DesktopUpdatePolicy.DesktopUpdatePolicy,
                DesktopUpdatePolicy.unmanagedUpdatePolicy,
              ),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
              ),
              envLayer.pipe(Layer.provide(DesktopConfig.layerTest({}))),
              DesktopConfig.layerTest({}),
            ),
          ),
        );
        assert.strictEqual(updater, upstream);
        assert.isUndefined(updater.isLocalSource);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("checks local git changes, streams build progress, and launches detached restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "c3-local-fork-test-" });
        const installRoot = path.join(root, "install");
        const repoRoot = path.join(root, "repo");
        const currentBuild = path.join(installRoot, "native", "win-unpacked");
        const resourcesPath = path.join(currentBuild, "resources");
        const appPath = path.join(resourcesPath, "app");

        yield* fs.makeDirectory(appPath, { recursive: true });
        yield* fs.makeDirectory(path.join(repoRoot, "scripts"), { recursive: true });
        yield* fs.writeFileString(
          path.join(appPath, "package.json"),
          JSON.stringify({
            version: "0.1.14-nightly.20261127.5345",
            t3codeCommitHash: "111111111111",
          }),
        );
        yield* fs.writeFileString(path.join(repoRoot, "scripts", "local-fork-update.ts"), "");
        yield* fs.writeFileString(path.join(installRoot, "Start C3 Code.ps1"), "# launcher\n");

        let currentHead = "222222222222";
        const spawnedBuilds: Array<ReadonlyArray<string>> = [];
        const detachedLaunches: Array<LocalForkUpdater.LocalForkDetachedLaunchInput> = [];
        let quitCalls = 0;

        const spawner = ChildProcessSpawner.make((command) => {
          const standard = command as {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
          };
          if (standard.command.toLowerCase().includes("git")) {
            const args = standard.args;
            if (args[0] === "rev-parse")
              return Effect.succeed(makeCommandHandle(`${currentHead}\n`));
            if (args[0] === "show" && args.includes("--date=format:%Y%m%d|%cI")) {
              return Effect.succeed(makeCommandHandle("20260420|2026-04-20T12:00:00Z\n"));
            }
            if (args[0] === "diff") return Effect.succeed(makeCommandHandle(""));
            if (args[0] === "rev-list") return Effect.succeed(makeCommandHandle("1\n"));
            if (args[0] === "log") {
              return Effect.succeed(makeCommandHandle("feat: one-button self update\n"));
            }
            return Effect.succeed(makeCommandHandle(""));
          }

          spawnedBuilds.push(standard.args);
          const versionIdx = standard.args.indexOf("--build-version");
          const fingerprintIdx = standard.args.indexOf("--fingerprint");
          const builtVersion = standard.args[versionIdx + 1]!;
          const builtFingerprint = standard.args[fingerprintIdx + 1]!;
          const candidateDir = path.join(
            installRoot,
            "native",
            `win-unpacked-update-${currentHead}`,
          );
          return fs
            .makeDirectory(candidateDir, { recursive: true })
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  path.join(candidateDir, ".local-fork-ready"),
                  `${currentHead}\n${builtVersion}\n${builtFingerprint}\n`,
                ),
              ),
              Effect.as(makeCommandHandle("[local-fork-progress] 25\n[local-fork-progress] 80\n")),
            );
        });

        const configLayer = DesktopConfig.layerTest({
          T3CODE_LOCAL_FORK_ROOT: installRoot,
          T3CODE_LOCAL_FORK_REPO: repoRoot,
          T3CODE_PROFILE: "work",
        });
        const envLayer = DesktopEnvironment.layer({
          dirname: root,
          homeDirectory: root,
          platform: "win32",
          processArch: "x64",
          appVersion: "0.1.14-nightly.20261127.5345",
          appPath,
          isPackaged: true,
          resourcesPath,
          runningUnderArm64Translation: false,
        }).pipe(Layer.provide(configLayer));

        const updater = yield* LocalForkUpdater.make({
          currentPid: 9876,
          launchDetached: (input) => {
            detachedLaunches.push(input);
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ElectronUpdater.ElectronUpdater, makeStubUpstream()),
              Layer.succeed(
                ElectronApp.ElectronApp,
                makeStubElectronApp(() => {
                  quitCalls += 1;
                }),
              ),
              Layer.succeed(
                DesktopUpdatePolicy.DesktopUpdatePolicy,
                DesktopUpdatePolicy.unmanagedUpdatePolicy,
              ),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              envLayer,
              configLayer,
            ),
          ),
        );

        assert.isTrue(updater.isLocalSource);

        const available: Array<{ version: string; releaseNotes: string }> = [];
        const progress: Array<number> = [];
        const downloaded: Array<{ version: string; downloadedFile?: string }> = [];

        yield* updater.on("update-available", (info: { version: string; releaseNotes: string }) => {
          available.push(info);
        });
        yield* updater.on("download-progress", (info: { percent: number }) => {
          progress.push(info.percent);
        });
        yield* updater.on(
          "update-downloaded",
          (info: { version: string; downloadedFile?: string }) => {
            downloaded.push(info);
          },
        );

        yield* updater.checkForUpdates(false);
        assert.equal(available.length, 1);
        assert.equal(available[0]!.version, "0.1.14-nightly.20261127.5346");
        assert.include(available[0]!.releaseNotes, "feat: one-button self update");
        assert.equal(downloaded.length, 0);

        yield* updater.downloadUpdate;
        assert.equal(spawnedBuilds.length, 1);
        assert.include(progress, 25);
        assert.include(progress, 80);
        assert.include(progress, 100);
        assert.equal(downloaded.length, 1);
        assert.equal(downloaded[0]!.version, "0.1.14-nightly.20261127.5346");

        // Re-checking with the same fingerprint detects the pre-staged candidate immediately.
        yield* updater.checkForUpdates(false);
        assert.equal(downloaded.length, 2);

        // A newer commit bumps past the previous offer so the pill updates for new changes.
        currentHead = "333333333333";
        yield* updater.checkForUpdates(false);
        assert.equal(available.at(-1)!.version, "0.1.14-nightly.20261127.5347");

        yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        assert.equal(quitCalls, 1);
        assert.equal(detachedLaunches.length, 1);
        assert.equal(detachedLaunches[0]!.command, "powershell.exe");
        assert.include(detachedLaunches[0]!.args, "-InstallRoot");
        assert.include(detachedLaunches[0]!.args, installRoot);
        assert.include(detachedLaunches[0]!.args, "-WaitForPid");
        assert.include(detachedLaunches[0]!.args, "9876");
        assert.include(detachedLaunches[0]!.args, "-Profile");
        assert.include(detachedLaunches[0]!.args, "work");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enables DesktopUpdates for local source without app-update.yml and skips auto-download on poll",
    () => {
      const harness = makeHarness({
        platform: "win32",
        isLocalSource: true,
        env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;

          assert.equal((yield* updates.getState).status, "idle");
          assert.isTrue(yield* Ref.get(desktopState.canInstallUpdates));

          // Startup poll runs after 15s and emits update-available without auto-downloading.
          yield* TestClock.adjust("15 seconds");
          yield* flushCallbacks;
          assert.equal(harness.checkCount(), 1);

          harness.emit("update-available", {
            version: "1.2.4",
            releaseNotes: "feat: local commit",
          });
          yield* flushCallbacks;

          const offered = yield* updates.getState;
          assert.equal(offered.status, "available");
          assert.equal(offered.availableVersion, "1.2.4");
          assert.equal(harness.downloadCount(), 0);

          // Pre-staged builds transition straight to downloaded.
          harness.emit("update-downloaded", {
            version: "1.2.4",
            downloadedFile: "C:\\install\\native\\win-unpacked-update-abcdef123456",
          });
          yield* flushCallbacks;
          const downloaded = yield* updates.getState;
          assert.equal(downloaded.status, "downloaded");
          assert.equal(downloaded.downloadedVersion, "1.2.4");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );
});
