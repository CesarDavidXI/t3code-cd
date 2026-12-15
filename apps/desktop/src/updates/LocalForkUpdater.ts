// oxlint-disable effecttsgo/node-builtin-import -- Detached Windows launcher must outlive Electron quit, and SHA-256 hashes local diffs synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import type { DesktopUpdateChannel } from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";

class LocalForkUpdaterError extends Schema.TaggedError<LocalForkUpdaterError>()(
  "LocalForkUpdaterError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

const READY_MARKER_FILE = ".local-fork-ready";
const APPLIED_MARKER_FILE = ".local-fork-applied";
const REPO_MARKER_FILE = ".local-fork-repo";
const UPDATE_DIR_PATTERN = /^win-unpacked-update-[a-f0-9]{12}$/i;
const PROGRESS_LINE_PATTERN = /^\[local-fork-progress\]\s+(\d{1,3})$/;
const PRERELEASE_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)-(nightly|preview)\.(\d{8})\.(\d+)$/;
const STABLE_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

const FALLBACK_REPO_CANDIDATES = ["C:\\Dev\\projects\\c3code", "C:\\Dev\\t3code"] as const;

export interface LocalForkReadyMarker {
  readonly commit: string;
  readonly version?: string | undefined;
  readonly fingerprint?: string | undefined;
}

export interface LocalForkDetachedLaunchInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}

export interface LocalForkRuntimeOptions {
  readonly currentPid?: number;
  readonly launchDetached?: (input: LocalForkDetachedLaunchInput) => void;
}

interface InstalledProvenance {
  readonly commit: string;
  readonly dirtyHash: string;
  readonly fingerprint: string;
}

interface PendingLocalOffer {
  readonly version: string;
  readonly commit: string;
  readonly fingerprint: string;
  readonly releaseNotes: string;
  readonly releaseDate: string;
  readonly stagedReadyMarkerPath: string | null;
}

function defaultLaunchDetached(input: LocalForkDetachedLaunchInput): void {
  const child = NodeChildProcess.spawn(input.command, [...input.args], {
    cwd: input.cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

export function parseLocalForkProgressLine(line: string): number | null {
  const match = PROGRESS_LINE_PATTERN.exec(line.trim());
  if (!match) return null;
  const percent = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, percent));
}

export function parseLocalForkReadyMarker(content: string): LocalForkReadyMarker | null {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const commit = lines[0];
  if (!commit || !/^[a-f0-9]{7,40}$/i.test(commit)) return null;
  return {
    commit,
    ...(lines[1] ? { version: lines[1] } : {}),
    ...(lines[2] ? { fingerprint: lines[2] } : {}),
  };
}

export function nextLocalForkBuildVersion(
  baseVersion: string,
  commitDateYmd: string,
  commitsAhead: number,
  targetChannel?: DesktopUpdateChannel,
): string {
  const step = Math.max(1, Number.isFinite(commitsAhead) ? Math.floor(commitsAhead) : 1);
  const normalizedDate = /^\d{8}$/.test(commitDateYmd) ? commitDateYmd : "20260101";
  const desiredChannel = targetChannel ?? desktopUpdateChannelOf(baseVersion);

  const prereleaseMatch = PRERELEASE_VERSION_PATTERN.exec(baseVersion);
  if (prereleaseMatch) {
    const major = Number.parseInt(prereleaseMatch[1]!, 10);
    const minor = Number.parseInt(prereleaseMatch[2]!, 10);
    const patch = Number.parseInt(prereleaseMatch[3]!, 10);
    const prevChannel = prereleaseMatch[4] as "nightly" | "preview";
    const prevDate = prereleaseMatch[5]!;
    const prevSeq = Number.parseInt(prereleaseMatch[6]!, 10);

    if (desiredChannel === "latest") {
      return `${major}.${minor}.${patch}`;
    }
    const nextChannel = "nightly";
    if (nextChannel !== prevChannel) {
      return `${major}.${minor}.${patch + 1}-${nextChannel}.${normalizedDate}.${step}`;
    }
    const nextDate = normalizedDate > prevDate ? normalizedDate : prevDate;
    const nextSeq = nextDate > prevDate ? step : prevSeq + step;
    return `${major}.${minor}.${patch}-${nextChannel}.${nextDate}.${nextSeq}`;
  }

  const stableMatch = STABLE_VERSION_PATTERN.exec(baseVersion);
  if (stableMatch) {
    const major = Number.parseInt(stableMatch[1]!, 10);
    const minor = Number.parseInt(stableMatch[2]!, 10);
    const patch = Number.parseInt(stableMatch[3]!, 10);
    if (desiredChannel === "nightly") {
      return `${major}.${minor}.${patch + 1}-${desiredChannel}.${normalizedDate}.${step}`;
    }
    return `${major}.${minor}.${patch + step}`;
  }

  return desiredChannel === "nightly"
    ? `0.1.1-${desiredChannel}.${normalizedDate}.${step}`
    : `0.1.${step}`;
}

export function formatLocalForkReleaseNotes(
  commitsChronological: ReadonlyArray<string>,
  hasDirtyChanges: boolean,
): string {
  const lines = commitsChronological
    .map((subject) => subject.trim())
    .filter((subject) => subject.length > 0)
    .map((subject) => `- ${subject}`);
  if (hasDirtyChanges) {
    lines.push("- Uncommitted local changes in working tree");
  }
  if (lines.length === 0) {
    lines.push("- Local fork changes ready to apply");
  }
  return lines.join("\n");
}

export function resolveLocalForkInstallRoot(input: {
  readonly configuredRoot: Option.Option<string>;
  readonly resourcesPath: string;
  readonly path: Path.Path;
}): string | null {
  if (Option.isSome(input.configuredRoot)) {
    return input.configuredRoot.value;
  }
  const buildDir = input.path.dirname(input.resourcesPath);
  const nativeDir = input.path.dirname(buildDir);
  if (
    input.path.basename(buildDir).toLowerCase() === "win-unpacked" &&
    input.path.basename(nativeDir).toLowerCase() === "native"
  ) {
    return input.path.dirname(nativeDir);
  }
  return null;
}

const resolveLocalForkRepoRoot = Effect.fn("desktop.localForkUpdater.resolveRepoRoot")(function* (
  configuredRepo: Option.Option<string>,
  installRoot: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const candidates: Array<string> = [];
  if (Option.isSome(configuredRepo)) {
    candidates.push(configuredRepo.value);
  }
  const recordedRepo = yield* fileSystem
    .readFileString(path.join(installRoot, REPO_MARKER_FILE), "utf-8")
    .pipe(
      Effect.map((value) => value.trim()),
      Effect.option,
    );
  if (Option.isSome(recordedRepo) && recordedRepo.value.length > 0) {
    candidates.push(recordedRepo.value);
  }
  candidates.push(...FALLBACK_REPO_CANDIDATES);

  for (const candidate of candidates) {
    const scriptPath = path.join(candidate, "scripts", "local-fork-update.ts");
    if (yield* fileSystem.exists(scriptPath)) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

const resolveExecutable = Effect.fn("desktop.localForkUpdater.resolveExecutable")(function* (
  configured: Option.Option<string>,
  defaultName: string,
  fallbacks: ReadonlyArray<string>,
  fileSystem: FileSystem.FileSystem,
) {
  if (Option.isSome(configured)) {
    return configured.value;
  }
  for (const candidate of fallbacks) {
    if (yield* fileSystem.exists(candidate)) {
      return candidate;
    }
  }
  return defaultName;
});

function parseInstalledProvenance(
  appliedMarkerContent: Option.Option<string>,
  packageJsonContent: Option.Option<string>,
): InstalledProvenance | null {
  if (Option.isSome(appliedMarkerContent)) {
    try {
      const parsed = JSON.parse(appliedMarkerContent.value) as {
        readonly commit?: unknown;
        readonly dirtyHash?: unknown;
        readonly fingerprint?: unknown;
      };
      if (typeof parsed.commit === "string" && parsed.commit.length > 0) {
        const dirtyHash =
          typeof parsed.dirtyHash === "string" && parsed.dirtyHash.length > 0
            ? parsed.dirtyHash
            : "clean";
        const fingerprint =
          typeof parsed.fingerprint === "string" && parsed.fingerprint.length > 0
            ? parsed.fingerprint
            : `${parsed.commit}:${dirtyHash}`;
        return { commit: parsed.commit, dirtyHash, fingerprint };
      }
    } catch {
      // Fall through to app.asar package.json provenance.
    }
  }
  if (Option.isSome(packageJsonContent)) {
    try {
      const parsed = JSON.parse(packageJsonContent.value) as {
        readonly t3codeCommitHash?: unknown;
      };
      if (
        typeof parsed.t3codeCommitHash === "string" &&
        /^[a-f0-9]{7,40}$/i.test(parsed.t3codeCommitHash)
      ) {
        return {
          commit: parsed.t3codeCommitHash,
          dirtyHash: "clean",
          fingerprint: `${parsed.t3codeCommitHash}:clean`,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

const runGit = Effect.fn("desktop.localForkUpdater.runGit")(function* (
  gitBin: string,
  args: ReadonlyArray<string>,
  cwd: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(gitBin, [...args], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        return yield* new LocalForkUpdaterError({
          message: `git ${args.join(" ")} exited with code ${Number(exitCode)}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        });
      }
      return stdout;
    }),
  );
});

export const make = Effect.fn("desktop.localForkUpdater.make")(function* (
  options: LocalForkRuntimeOptions = {},
) {
  const upstream = yield* ElectronUpdater.ElectronUpdater;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
  const config = yield* DesktopConfig.DesktopConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = environment.path;

  if (
    environment.platform !== "win32" ||
    !environment.isPackaged ||
    config.disableAutoUpdate ||
    config.mockUpdates ||
    policy.message !== null ||
    policy.feedUrl !== undefined
  ) {
    return upstream;
  }

  if (yield* fileSystem.exists(environment.appUpdateYmlPath)) {
    return upstream;
  }

  const installRoot = resolveLocalForkInstallRoot({
    configuredRoot: config.localForkRoot,
    resourcesPath: environment.resourcesPath,
    path,
  });
  if (!installRoot) {
    return upstream;
  }
  const nativeRoot = path.join(installRoot, "native");
  const currentBuild = path.join(nativeRoot, "win-unpacked");
  if (!(yield* fileSystem.exists(currentBuild))) {
    return upstream;
  }

  const repoRootOption = yield* resolveLocalForkRepoRoot(
    config.localForkRepo,
    installRoot,
    fileSystem,
    path,
  );
  if (Option.isNone(repoRootOption)) {
    return upstream;
  }
  const repoRoot = repoRootOption.value;
  const gitBin = yield* resolveExecutable(
    Option.none(),
    "git",
    ["C:\\Program Files\\Git\\cmd\\git.exe"],
    fileSystem,
  );
  const nodeBin = yield* resolveExecutable(
    config.localForkNode,
    "node",
    ["C:\\Program Files\\nodejs\\node.exe"],
    fileSystem,
  );

  const listeners = new Map<string, Set<(...args: Array<unknown>) => void>>();
  const emit = (eventName: string, ...args: Array<unknown>): void => {
    const handlers = listeners.get(eventName);
    if (!handlers) return;
    for (const handler of handlers) {
      handler(...args);
    }
  };

  const selectedChannelRef = yield* Ref.make<DesktopUpdateChannel>(
    desktopUpdateChannelOf(environment.appVersion),
  );
  const allowDowngradeRef = yield* Ref.make(false);
  const pendingOfferRef = yield* Ref.make<Option.Option<PendingLocalOffer>>(Option.none());
  const lastOfferedRef = yield* Ref.make<
    Option.Option<{ readonly version: string; readonly fingerprint: string }>
  >(Option.none());
  const launchDetached = options.launchDetached ?? defaultLaunchDetached;
  const currentPid = options.currentPid ?? process.pid;

  const findStagedReadyCandidate = Effect.fn("desktop.localForkUpdater.findStagedReadyCandidate")(
    function* (expectedFingerprint?: string) {
      const entries = yield* fileSystem
        .readDirectory(nativeRoot)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      const matches: Array<{
        readonly candidatePath: string;
        readonly readyMarkerPath: string;
        readonly marker: LocalForkReadyMarker;
      }> = [];
      for (const name of entries) {
        if (!UPDATE_DIR_PATTERN.test(name)) continue;
        const candidatePath = path.join(nativeRoot, name);
        const readyMarkerPath = path.join(candidatePath, READY_MARKER_FILE);
        const content = yield* fileSystem
          .readFileString(readyMarkerPath, "utf-8")
          .pipe(Effect.option);
        if (Option.isNone(content)) continue;
        const marker = parseLocalForkReadyMarker(content.value);
        if (!marker) continue;
        if (expectedFingerprint !== undefined && marker.fingerprint !== expectedFingerprint) {
          continue;
        }
        matches.push({ candidatePath, readyMarkerPath, marker });
      }
      return matches.length === 1 ? Option.some(matches[0]!) : Option.none();
    },
  );

  const resolveOfferVersion = Effect.fn("desktop.localForkUpdater.resolveOfferVersion")(function* (
    fingerprint: string,
    commitDateYmd: string,
    commitsAhead: number,
    channel: DesktopUpdateChannel,
  ) {
    const previous = yield* Ref.get(lastOfferedRef);
    if (
      Option.isSome(previous) &&
      previous.value.fingerprint === fingerprint &&
      desktopUpdateChannelOf(previous.value.version) === channel
    ) {
      return previous.value.version;
    }
    const baseVersion =
      Option.isSome(previous) &&
      compareSemverVersions(previous.value.version, environment.appVersion) > 0
        ? previous.value.version
        : environment.appVersion;
    const version = nextLocalForkBuildVersion(baseVersion, commitDateYmd, commitsAhead, channel);
    yield* Ref.set(lastOfferedRef, Option.some({ version, fingerprint }));
    return version;
  });

  const checkForUpdates = Effect.fn("desktop.localForkUpdater.checkForUpdates")(function* (
    _manualInstall: boolean,
  ) {
    const channel = yield* Ref.get(selectedChannelRef);
    emit("checking-for-update");

    return yield* Effect.gen(function* () {
      const appliedContent = yield* fileSystem
        .readFileString(path.join(currentBuild, APPLIED_MARKER_FILE), "utf-8")
        .pipe(Effect.option);
      const packageJsonContent = yield* fileSystem
        .readFileString(path.join(environment.appPath, "package.json"), "utf-8")
        .pipe(Effect.option);
      const installed = parseInstalledProvenance(appliedContent, packageJsonContent);

      const headCommit = (yield* runGit(
        gitBin,
        ["rev-parse", "--short=12", "HEAD"],
        repoRoot,
        spawner,
      )).trim();
      const commitDateRaw = (yield* runGit(
        gitBin,
        ["show", "-s", "--format=%cd", "--date=format:%Y%m%d|%cI", "HEAD"],
        repoRoot,
        spawner,
      )).trim();
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const [commitDateYmd = "20260101", releaseDate = nowIso] = commitDateRaw.split("|");
      const dirtyDiff = yield* runGit(gitBin, ["diff", "HEAD"], repoRoot, spawner);
      const hasDirtyChanges = dirtyDiff.length > 0;
      const dirtyHash = hasDirtyChanges
        ? NodeCrypto.createHash("sha256").update(dirtyDiff).digest("hex").slice(0, 12)
        : "clean";
      const fingerprint = `${headCommit}:${dirtyHash}`;

      if (installed && installed.fingerprint === fingerprint) {
        yield* Ref.set(pendingOfferRef, Option.none());
        emit("update-not-available", { version: environment.appVersion });
        return;
      }

      let commitsAhead = 1;
      let commitSubjects: ReadonlyArray<string> = [];
      if (installed && installed.commit !== headCommit) {
        const countOutput = yield* runGit(
          gitBin,
          ["rev-list", "--count", `${installed.commit}..HEAD`],
          repoRoot,
          spawner,
        ).pipe(Effect.option);
        if (Option.isSome(countOutput)) {
          const parsedCount = Number.parseInt(countOutput.value.trim(), 10);
          if (Number.isFinite(parsedCount) && parsedCount > 0) {
            commitsAhead = parsedCount;
          }
        }
        const logOutput = yield* runGit(
          gitBin,
          ["log", "--reverse", "--format=%s", "-n", "12", `${installed.commit}..HEAD`],
          repoRoot,
          spawner,
        ).pipe(Effect.option);
        if (Option.isSome(logOutput)) {
          commitSubjects = logOutput.value
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        }
      }
      if (commitSubjects.length === 0 && (!installed || installed.commit !== headCommit)) {
        const headSubject = yield* runGit(
          gitBin,
          ["show", "-s", "--format=%s", "HEAD"],
          repoRoot,
          spawner,
        ).pipe(Effect.option);
        if (Option.isSome(headSubject) && headSubject.value.trim().length > 0) {
          commitSubjects = [headSubject.value.trim()];
        }
      }

      const releaseNotes = formatLocalForkReleaseNotes(commitSubjects, hasDirtyChanges);
      const staged = yield* findStagedReadyCandidate(fingerprint);
      const stagedVersion =
        Option.isSome(staged) &&
        staged.value.marker.version !== undefined &&
        desktopUpdateChannelOf(staged.value.marker.version) === channel &&
        compareSemverVersions(staged.value.marker.version, environment.appVersion) > 0
          ? staged.value.marker.version
          : null;

      const version =
        stagedVersion ??
        (yield* resolveOfferVersion(fingerprint, commitDateYmd, commitsAhead, channel));
      if (stagedVersion !== null) {
        yield* Ref.set(lastOfferedRef, Option.some({ version: stagedVersion, fingerprint }));
      }

      const offer: PendingLocalOffer = {
        version,
        commit: headCommit,
        fingerprint,
        releaseNotes,
        releaseDate,
        stagedReadyMarkerPath:
          stagedVersion !== null && Option.isSome(staged) ? staged.value.readyMarkerPath : null,
      };
      yield* Ref.set(pendingOfferRef, Option.some(offer));

      emit("update-available", {
        version: offer.version,
        releaseNotes: offer.releaseNotes,
        releaseDate: offer.releaseDate,
      });

      if (offer.stagedReadyMarkerPath !== null) {
        // Yield so DesktopUpdates finishes applying update-available before update-downloaded reads state.
        yield* Effect.yieldNow;
        emit("update-downloaded", {
          version: offer.version,
          downloadedFile: offer.stagedReadyMarkerPath,
        });
      }
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
            channel,
            cause,
          }),
      ),
    );
  });

  const downloadUpdate = Effect.fn("desktop.localForkUpdater.downloadUpdate")(function* () {
    const channel = yield* Ref.get(selectedChannelRef);
    const offerOption = yield* Ref.get(pendingOfferRef);
    if (Option.isNone(offerOption)) {
      return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
        channel,
        cause: new Error("No local fork update has been checked yet."),
      });
    }
    const offer = offerOption.value;

    if (
      offer.stagedReadyMarkerPath !== null &&
      (yield* fileSystem
        .exists(offer.stagedReadyMarkerPath)
        .pipe(Effect.orElseSucceed(() => false)))
    ) {
      emit("download-progress", { percent: 100 });
      emit("update-downloaded", {
        version: offer.version,
        downloadedFile: offer.stagedReadyMarkerPath,
      });
      return;
    }

    emit("download-progress", { percent: 2 });

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = path.join(repoRoot, "scripts", "local-fork-update.ts");
        const args = [
          scriptPath,
          "--local-only",
          "--allow-dirty",
          "--skip-smoke",
          "--build-version",
          offer.version,
          "--install-root",
          installRoot,
          "--fingerprint",
          offer.fingerprint,
        ];
        const child = yield* spawner.spawn(
          ChildProcess.make(nodeBin, args, {
            cwd: repoRoot,
            stdout: "pipe",
            stderr: "pipe",
          }),
        );
        const tailLines: Array<string> = [];
        const recordTail = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          tailLines.push(trimmed);
          if (tailLines.length > 12) tailLines.shift();
        };

        const [, , exitCode] = yield* Effect.all(
          [
            child.stdout.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) =>
                Effect.sync(() => {
                  const percent = parseLocalForkProgressLine(line);
                  if (percent !== null) {
                    emit("download-progress", { percent });
                  } else {
                    recordTail(line);
                  }
                }),
              ),
            ),
            child.stderr.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) => Effect.sync(() => recordTail(line))),
            ),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );

        if (Number(exitCode) !== 0) {
          const detail = tailLines.slice(-4).join(" | ");
          return yield* new LocalForkUpdaterError({
            message: `Local fork build failed with exit code ${Number(exitCode)}${detail ? `: ${detail}` : ""}`,
          });
        }

        const staged = yield* findStagedReadyCandidate(offer.fingerprint);
        if (Option.isNone(staged)) {
          return yield* new LocalForkUpdaterError({
            message: "Local fork build finished without producing a ready update directory.",
          });
        }

        const readyMarkerPath = staged.value.readyMarkerPath;
        yield* Ref.set(
          pendingOfferRef,
          Option.some({ ...offer, stagedReadyMarkerPath: readyMarkerPath }),
        );
        emit("download-progress", { percent: 100 });
        emit("update-downloaded", {
          version: offer.version,
          downloadedFile: readyMarkerPath,
        });
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel,
            cause,
          }),
      ),
    );
  });

  const quitAndInstall = Effect.fn("desktop.localForkUpdater.quitAndInstall")(function* ({
    isSilent,
    isForceRunAfter,
  }: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) {
    const channel = yield* Ref.get(selectedChannelRef);
    const makeError = (cause: unknown) =>
      new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
        channel,
        isSilent,
        isForceRunAfter,
        cause,
      });

    const staged = yield* findStagedReadyCandidate().pipe(Effect.mapError(makeError));
    if (Option.isNone(staged)) {
      return yield* makeError(
        new LocalForkUpdaterError({ message: "No staged local fork update is ready to install." }),
      );
    }

    const installedLauncher = path.join(installRoot, "Start C3 Code.ps1");
    const repoLauncher = path.join(repoRoot, "fork", "windows", "launch.ps1");
    const hasInstalledLauncher = yield* fileSystem
      .exists(installedLauncher)
      .pipe(Effect.orElseSucceed(() => false));
    const hasRepoLauncher = hasInstalledLauncher
      ? false
      : yield* fileSystem.exists(repoLauncher).pipe(Effect.orElseSucceed(() => false));
    const launcherPath = hasInstalledLauncher
      ? installedLauncher
      : hasRepoLauncher
        ? repoLauncher
        : null;
    if (launcherPath === null) {
      return yield* makeError(
        new LocalForkUpdaterError({
          message: `Local fork launcher script was not found at ${installedLauncher}.`,
        }),
      );
    }

    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-File",
      launcherPath,
      "-InstallRoot",
      installRoot,
      "-WaitForPid",
      String(currentPid),
      ...(environment.profile ? ["-Profile", environment.profile] : []),
    ];

    yield* Effect.try({
      try: () =>
        launchDetached({
          command: "powershell.exe",
          args,
          cwd: installRoot,
        }),
      catch: makeError,
    });
    yield* electronApp.quit;
  });

  const setFeedURL = Effect.fn("desktop.localForkUpdater.setFeedURL")(() => Effect.void);
  const setAutoDownload = Effect.fn("desktop.localForkUpdater.setAutoDownload")(() => Effect.void);
  const setAutoInstallOnAppQuit = Effect.fn("desktop.localForkUpdater.setAutoInstallOnAppQuit")(
    () => Effect.void,
  );
  const setChannel = Effect.fn("desktop.localForkUpdater.setChannel")((channel: string) =>
    Ref.set(selectedChannelRef, channel === "nightly" ? "nightly" : "latest"),
  );
  const setAllowPrerelease = Effect.fn("desktop.localForkUpdater.setAllowPrerelease")(
    () => Effect.void,
  );
  const setAllowDowngrade = Effect.fn("desktop.localForkUpdater.setAllowDowngrade")(
    (value: boolean) => Ref.set(allowDowngradeRef, value),
  );
  const setFullChangelog = Effect.fn("desktop.localForkUpdater.setFullChangelog")(
    () => Effect.void,
  );
  const setDisableDifferentialDownload = Effect.fn(
    "desktop.localForkUpdater.setDisableDifferentialDownload",
  )(() => Effect.void);

  return ElectronUpdater.ElectronUpdater.of({
    isLocalSource: true,
    setFeedURL,
    setAutoDownload,
    setAutoInstallOnAppQuit,
    setChannel,
    setAllowPrerelease,
    allowDowngrade: Ref.get(allowDowngradeRef),
    setAllowDowngrade,
    setFullChangelog,
    setDisableDifferentialDownload,
    checkForUpdates,
    downloadUpdate: downloadUpdate(),
    prepareInstall: Effect.void,
    quitAndInstall,
    on: Effect.fn("desktop.localForkUpdater.on")(function* (eventName, listener) {
      const untyped = listener as unknown as (...args: Array<unknown>) => void;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          let set = listeners.get(eventName);
          if (!set) {
            set = new Set();
            listeners.set(eventName, set);
          }
          set.add(untyped);
        }),
        () =>
          Effect.sync(() => {
            const set = listeners.get(eventName);
            if (!set) return;
            set.delete(untyped);
            if (set.size === 0) listeners.delete(eventName);
          }),
      );
    }),
  });
});

export const layer = Layer.effect(ElectronUpdater.ElectronUpdater, make());
