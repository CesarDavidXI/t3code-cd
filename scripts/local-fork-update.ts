#!/usr/bin/env node

import * as Asar from "@electron/asar";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command } from "effect/cli";

import { loadRepoEnv, type T3CodePublicConfig } from "./lib/public-config.ts";
import {
  resourceMonitorExecutableName,
  resolveResourceMonitorRustTargets,
  validateWindowsPackagedPayload,
} from "./build-desktop-artifact.ts";

const COMPARED_CONFIG_KEYS = [
  "clerkPublishableKey",
  "clerkJwtTemplate",
  "clerkCliOAuthClientId",
  "relayUrl",
  "relayClientOtlpTracesUrl",
  "relayClientOtlpTracesDataset",
  "relayClientOtlpTracesToken",
] as const satisfies ReadonlyArray<keyof T3CodePublicConfig>;
const SERVER_CONFIG_KEYS = [
  "clerkPublishableKey",
  "clerkCliOAuthClientId",
  "relayUrl",
  "relayClientOtlpTracesUrl",
  "relayClientOtlpTracesDataset",
  "relayClientOtlpTracesToken",
] as const satisfies ReadonlyArray<keyof T3CodePublicConfig>;

type PackagedConnectConfig = T3CodePublicConfig & {
  readonly hostedAppUrl: string | undefined;
};

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

class LocalForkUpdateError extends Schema.TaggedError<LocalForkUpdateError>()(
  "LocalForkUpdateError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export function validateForkUpdatePreflight(input: {
  readonly branch: string;
  readonly hasTrackedChanges: boolean;
  readonly resourceMonitorChanged: boolean;
  readonly resourceMonitorBinaryMatchesInstalled: boolean;
}): string | undefined {
  if (input.branch !== "main") return "The local fork updater only runs on main.";
  if (input.hasTrackedChanges) return "Commit or stash tracked changes before updating.";
  if (input.resourceMonitorChanged) {
    return "native/resource-monitor changed since the running app was built; refusing to reuse its Windows binary.";
  }
  if (!input.resourceMonitorBinaryMatchesInstalled) {
    return "The cached resource-monitor binary differs from the running app; refusing to reuse it.";
  }
  return undefined;
}

export function resourceMonitorBinariesMatch(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export function parsePackagedBuildMetadata(source: string): {
  readonly version: string;
  readonly commitHash: string;
} {
  const manifest = JSON.parse(source) as {
    readonly version?: unknown;
    readonly t3codeCommitHash?: unknown;
  };
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new LocalForkUpdateError({ reason: "Packaged app is missing its version." });
  }
  if (
    typeof manifest.t3codeCommitHash !== "string" ||
    !/^[a-f0-9]{7,40}$/i.test(manifest.t3codeCommitHash)
  ) {
    throw new LocalForkUpdateError({ reason: "Packaged app is missing its source commit." });
  }
  return { version: manifest.version, commitHash: manifest.t3codeCommitHash };
}

export function serverBundleMatchesPublicConfig(
  config: PackagedConnectConfig,
  source: string,
): boolean {
  return SERVER_CONFIG_KEYS.every((key) => {
    const value = config[key];
    return value === undefined || source.includes(value);
  });
}

export function shouldInstallDependencies(changedPaths: string, installPending: boolean): boolean {
  return (
    installPending ||
    changedPaths
      .split(/\r?\n/)
      .some((file) => /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(file))
  );
}

export function shouldSkipUpstreamMerge(mergeBaseExitCode: number): boolean {
  return mergeBaseExitCode === 1;
}

export function createForkUpdateBuildArguments(buildVersion: string, outputDir: string): string[] {
  return [
    "--platform",
    "win",
    "--target",
    "dir",
    "--arch",
    "x64",
    "--build-version",
    buildVersion,
    "--output-dir",
    outputDir,
  ];
}

function extractBalancedObject(source: string, start: number, label: string): string {
  let depth = 0;
  let quote: string | undefined;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor]!;
    if (quote) {
      if (character === "\\") cursor += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") quote = character;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return source.slice(start, cursor + 1);
  }
  throw new LocalForkUpdateError({ reason: `Packaged public config ${label} is incomplete.` });
}

function readConfigLiteral(object: string, key: string): string | undefined {
  const field = new RegExp(`(?:^|[,{])\\s*${key}\\s*:`).exec(object);
  if (!field)
    throw new LocalForkUpdateError({ reason: `Packaged public config is missing ${key}.` });
  const duplicate = new RegExp(`(?:^|[,{])\\s*${key}\\s*:`, "g");
  if ([...object.matchAll(duplicate)].length !== 1) {
    throw new LocalForkUpdateError({
      reason: `Packaged public config contains duplicate ${key} fields.`,
    });
  }

  let cursor = field.index + field[0].length;
  const expression = /^\s*[A-Za-z_$][\w$]*\(\s*/.exec(object.slice(cursor));
  if (!expression) {
    throw new LocalForkUpdateError({
      reason: `Packaged public config has an unsupported ${key} value.`,
    });
  }
  cursor += expression[0].length;
  const quote = object[cursor];
  if (quote !== '"' && quote !== "'" && quote !== "`") {
    throw new LocalForkUpdateError({
      reason: `Packaged public config has a non-literal ${key} value.`,
    });
  }

  cursor += 1;
  let value = "";
  let closed = false;
  for (; cursor < object.length; cursor += 1) {
    const character = object[cursor]!;
    if (character === quote) {
      closed = true;
      break;
    }
    if (character === "\\") {
      const escaped = object[cursor + 1];
      if (escaped !== quote && escaped !== "\\") {
        throw new LocalForkUpdateError({
          reason: `Packaged public config has an unsupported escape in ${key}.`,
        });
      }
      value += escaped;
      cursor += 1;
    } else {
      value += character;
    }
  }
  if (!closed || !/^\s*\)/.test(object.slice(cursor + 1))) {
    throw new LocalForkUpdateError({
      reason: `Packaged public config has an incomplete ${key} value.`,
    });
  }
  return value || undefined;
}

function findConfigObjectField(object: string, key: string): string {
  const field = new RegExp(`(?:^|[,{])\\s*${key}\\s*:\\s*\\{`).exec(object);
  if (!field)
    throw new LocalForkUpdateError({ reason: `Packaged public config is missing ${key}.` });
  const duplicate = new RegExp(`(?:^|[,{])\\s*${key}\\s*:`, "g");
  if ([...object.matchAll(duplicate)].length !== 1) {
    throw new LocalForkUpdateError({
      reason: `Packaged public config contains duplicate ${key} fields.`,
    });
  }
  const start = field.index + field[0].lastIndexOf("{");
  return extractBalancedObject(object, start, key);
}

export function parseBundledPublicConfig(source: string): PackagedConnectConfig {
  const firstField = /\bclerkPublishableKey\s*:/.exec(source);
  if (!firstField) {
    throw new LocalForkUpdateError({
      reason: "Packaged public config is missing clerkPublishableKey.",
    });
  }
  const start = source.lastIndexOf("{", firstField.index);
  if (start < 0) {
    throw new LocalForkUpdateError({ reason: "Packaged public config object was not found." });
  }
  const object = extractBalancedObject(source, start, "object");
  const tracing = findConfigObjectField(object, "relayTracing");
  const hasCliOAuthClientId = /(?:^|[,{])\s*clerkCliOAuthClientId\s*:/.test(object);
  return {
    clerkPublishableKey: readConfigLiteral(object, "clerkPublishableKey"),
    clerkJwtTemplate: readConfigLiteral(object, "clerkJwtTemplate"),
    clerkCliOAuthClientId: hasCliOAuthClientId
      ? readConfigLiteral(object, "clerkCliOAuthClientId")
      : parseLegacyBundledCliOAuthClientId(source),
    relayUrl: readConfigLiteral(object, "relayUrl"),
    mobileOtlpTracesUrl: undefined,
    mobileOtlpTracesDataset: undefined,
    mobileOtlpTracesToken: undefined,
    relayClientOtlpTracesUrl: readConfigLiteral(tracing, "tracesUrl"),
    relayClientOtlpTracesDataset: readConfigLiteral(tracing, "tracesDataset"),
    relayClientOtlpTracesToken: readConfigLiteral(tracing, "tracesToken"),
    hostedAppUrl: readBundledHostedAppUrl(source),
  };
}

function readBundledHostedAppUrl(source: string): string | undefined {
  const values = [
    ...source.matchAll(/(?:["']?VITE_HOSTED_APP_URL["']?)\s*:\s*("(?:\\.|[^"\\])*")/g),
  ].map((match) => JSON.parse(match[1]!) as string);
  const distinct = new Set(values);
  if (distinct.size > 1) {
    throw new LocalForkUpdateError({
      reason: "Packaged web assets contain conflicting hosted app URLs.",
    });
  }
  return values[0]?.trim() || undefined;
}

function parseLegacyBundledCliOAuthClientId(source: string): string | undefined {
  const call = /authorizationEndpoint:[^,]+,clientId:([A-Za-z_$][\w$]*)/.exec(source);
  if (!call) {
    throw new LocalForkUpdateError({
      reason: "Packaged public config is missing the legacy Connect CLI OAuth setting.",
    });
  }
  const functionStart = source.lastIndexOf("function ", call.index);
  const caller = source.slice(functionStart < 0 ? 0 : functionStart, call.index);
  const assignment = [
    ...caller.matchAll(new RegExp(`(?:^|[^\\w$])${call[1]}=([A-Za-z_$][\\w$]*)\\(\\)`, "g")),
  ].at(-1);
  if (!assignment) {
    throw new LocalForkUpdateError({
      reason: "Packaged public config has an unsupported legacy Connect CLI OAuth setting.",
    });
  }
  const providerFunction = assignment[1]!;
  const definition = new RegExp(
    `function\\s+${providerFunction}\\s*\\(\\s*\\)\\s*\\{\\s*return\\s+[A-Za-z_$][\\w$]*\\s*\\(\\s*`,
  ).exec(source);
  if (!definition) {
    throw new LocalForkUpdateError({
      reason: "Packaged public config has an unsupported legacy Connect CLI OAuth value.",
    });
  }

  let cursor = definition.index + definition[0].length;
  const quote = source[cursor];
  if (quote !== '"' && quote !== "'" && quote !== "`") {
    throw new LocalForkUpdateError({
      reason: "Packaged public config has a non-literal legacy Connect CLI OAuth value.",
    });
  }
  cursor += 1;
  let value = "";
  let closed = false;
  for (; cursor < source.length; cursor += 1) {
    const character = source[cursor]!;
    if (character === quote) {
      closed = true;
      break;
    }
    if (character === "\\") {
      const escaped = source[cursor + 1];
      if (escaped !== quote && escaped !== "\\") {
        throw new LocalForkUpdateError({
          reason: "Packaged public config has an unsupported legacy Connect CLI OAuth escape.",
        });
      }
      value += escaped;
      cursor += 1;
    } else if (quote === "`" && character === "$" && source[cursor + 1] === "{") {
      throw new LocalForkUpdateError({
        reason: "Packaged public config has a dynamic legacy Connect CLI OAuth value.",
      });
    } else {
      value += character;
    }
  }
  if (!closed || !/^\s*\)\s*\}/.test(source.slice(cursor + 1))) {
    throw new LocalForkUpdateError({
      reason: "Packaged public config has an incomplete legacy Connect CLI OAuth value.",
    });
  }
  return value.trim() || undefined;
}

function readAsarPublicConfig(asarPath: string): PackagedConnectConfig {
  const entries = Asar.listPackage(asarPath, { isPack: false });
  const clientJsAssets = entries.filter((entry) =>
    /^[/\\]?apps[/\\]server[/\\]dist[/\\]client[/\\]assets[/\\][^/\\]+\.js$/.test(entry),
  );
  const mainAssets = clientJsAssets.filter((entry) => /[/\\]main-[^/\\]+\.js$/.test(entry));
  if (mainAssets.length !== 1) {
    throw new LocalForkUpdateError({
      reason: `Expected one packaged main asset; found ${mainAssets.length}.`,
    });
  }
  const mainPath = mainAssets[0]!.replaceAll("/", "\\").replace(/^\\+/, "");
  const main = Asar.extractFile(asarPath, mainPath).toString("utf8");
  const configChunks: string[] = [];
  for (const entry of clientJsAssets) {
    if (entry === mainAssets[0]) continue;
    const content = Asar.extractFile(
      asarPath,
      entry.replaceAll("/", "\\").replace(/^\\+/, ""),
    ).toString("utf8");
    if (content.includes("relayTracing")) {
      configChunks.push(content);
    }
  }
  return parseBundledPublicConfig(`${configChunks.join("\n")}\n${main}`);
}

function readAsarServerBundle(asarPath: string): string {
  const entries = Asar.listPackage(asarPath, { isPack: false });
  const serverModules = entries.filter((entry) =>
    /^[/\\]?apps[/\\]server[/\\]dist[/\\].*\.mjs$/.test(entry),
  );
  if (serverModules.length === 0) {
    throw new LocalForkUpdateError({ reason: "Packaged server bundle is missing." });
  }
  return serverModules
    .map((entry) =>
      Asar.extractFile(asarPath, entry.replaceAll("/", "\\").replace(/^\\+/, "")).toString("utf8"),
    )
    .join("\n");
}

function publicConfigsMatch(left: PackagedConnectConfig, right: PackagedConnectConfig): boolean {
  return (
    COMPARED_CONFIG_KEYS.every((key) => left[key] === right[key]) &&
    left.hostedAppUrl === right.hostedAppUrl
  );
}

function envForPublicConfig(config: PackagedConnectConfig): Record<string, string | undefined> {
  return {
    T3CODE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
    T3CODE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
    T3CODE_RELAY_URL: config.relayUrl,
    T3CODE_MOBILE_OTLP_TRACES_URL: config.mobileOtlpTracesUrl,
    T3CODE_MOBILE_OTLP_TRACES_DATASET: config.mobileOtlpTracesDataset,
    T3CODE_MOBILE_OTLP_TRACES_TOKEN: config.mobileOtlpTracesToken,
    T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: config.relayClientOtlpTracesUrl,
    T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: config.relayClientOtlpTracesDataset,
    T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: config.relayClientOtlpTracesToken,
    T3CODE_HOSTED_APP_URL: config.hostedAppUrl ?? "",
    VITE_HOSTED_APP_URL: config.hostedAppUrl ?? "",
  };
}

class LocalForkUpdateCommandError extends Schema.TaggedError<LocalForkUpdateCommandError>()(
  "LocalForkUpdateCommandError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `Local fork updater command '${this.command}' exited with code ${this.exitCode}.`;
  }
}

const runCommand = Effect.fn("localForkUpdate.runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env?: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isCmd = command.endsWith(".cmd");
  const child = yield* spawner.spawn(
    ChildProcess.make(
      isCmd ? "cmd.exe" : command,
      isCmd ? ["/d", "/s", "/c", command, ...args] : [...args],
      {
        cwd,
        ...(env ? { env, extendEnv: true } : {}),
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new LocalForkUpdateCommandError({
      command: `${command} ${args.join(" ")}`,
      exitCode,
    });
  }
});

const readCommand = Effect.fn("localForkUpdate.readCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make(command, [...args], { cwd }));
});

function packageBuildMetadata(appAsarPath: string): {
  readonly version: string;
  readonly commitHash: string;
} {
  return parsePackagedBuildMetadata(Asar.extractFile(appAsarPath, "package.json").toString("utf8"));
}

export const updateLocalFork = Effect.fn("localForkUpdate.updateLocalFork")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32")
    return yield* new LocalForkUpdateError({
      reason: "The local fork updater currently supports Windows only.",
    });

  const localAppData = yield* Config.String("LOCALAPPDATA");
  const installRoot = path.join(localAppData, "T3CodeLocalFork");
  const nativeRoot = path.join(installRoot, "native");
  const currentBuild = path.join(nativeRoot, "win-unpacked");
  const currentAppAsar = path.join(currentBuild, "resources", "app.asar");
  const currentServerAsar = path.join(currentBuild, "resources", "server.asar");
  const currentExecutableCandidates = [
    path.join(currentBuild, "C3 Code.exe"),
    path.join(currentBuild, "T3 Code (Nightly).exe"),
    path.join(currentBuild, "T3 Code.exe"),
  ];
  let currentExecutableExists = false;
  for (const candidate of currentExecutableCandidates) {
    if (yield* fs.exists(candidate)) {
      currentExecutableExists = true;
      break;
    }
  }
  if (!currentExecutableExists) {
    return yield* new LocalForkUpdateError({
      reason: `Current fork build is missing: ${currentExecutableCandidates[0]}`,
    });
  }
  const pending = (yield* fs.readDirectory(nativeRoot)).filter((name) =>
    /^win-unpacked-update-[a-f0-9]{12}$/.test(name),
  );
  if (pending.length > 0) {
    return yield* new LocalForkUpdateError({
      reason:
        "A staged update already exists. Relaunch the fork to activate it before updating again.",
    });
  }

  const branch = (yield* readCommand("git", ["branch", "--show-current"], repoRoot)).trim();
  const status = yield* readCommand(
    "git",
    ["status", "--porcelain", "--untracked-files=no"],
    repoRoot,
  );
  const currentBuildMetadata = packageBuildMetadata(currentAppAsar);
  const installedBuildCommit = (yield* readCommand(
    "git",
    ["rev-parse", "--verify", `${currentBuildMetadata.commitHash}^{commit}`],
    repoRoot,
  )).trim();
  const resourceMonitorTarget = resolveResourceMonitorRustTargets("win", "x64")[0]!;
  const resourceMonitorName = resourceMonitorExecutableName("win");
  const installedResourceMonitor = path.join(
    currentBuild,
    "resources",
    "resource-monitor",
    resourceMonitorName,
  );
  const cachedResourceMonitor = path.join(
    repoRoot,
    "native",
    "resource-monitor",
    "target",
    resourceMonitorTarget,
    "release",
    resourceMonitorName,
  );
  if (!(yield* fs.exists(installedResourceMonitor)) || !(yield* fs.exists(cachedResourceMonitor))) {
    return yield* new LocalForkUpdateError({
      reason: "The installed or cached Windows resource-monitor binary is missing.",
    });
  }
  const resourceMonitorBinaryMatchesInstalled = resourceMonitorBinariesMatch(
    yield* fs.readFile(installedResourceMonitor),
    yield* fs.readFile(cachedResourceMonitor),
  );
  const initialPreflightError = validateForkUpdatePreflight({
    branch,
    hasTrackedChanges: status.trim().length > 0,
    resourceMonitorChanged: false,
    resourceMonitorBinaryMatchesInstalled,
  });
  if (initialPreflightError) {
    return yield* new LocalForkUpdateError({ reason: initialPreflightError });
  }
  const head = (yield* readCommand("git", ["rev-parse", "--verify", "HEAD"], repoRoot)).trim();
  yield* runCommand("git", ["fetch", "upstream", "main:refs/remotes/upstream/main"], repoRoot);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mergeBaseExitCode = Number(
    yield* spawner.exitCode(
      ChildProcess.make("git", ["merge-base", "HEAD", "upstream/main"], {
        cwd: repoRoot,
        stdout: "ignore",
        stderr: "inherit",
      }),
    ),
  );
  const skipUpstreamMerge = shouldSkipUpstreamMerge(mergeBaseExitCode);
  if (skipUpstreamMerge) {
    yield* Console.log("No merge base with upstream/main; building from local main.");
  } else if (mergeBaseExitCode !== 0) {
    return yield* new LocalForkUpdateCommandError({
      command: "git merge-base HEAD upstream/main",
      exitCode: mergeBaseExitCode,
    });
  }
  const resourceMonitorChangedSinceInstalledBuild =
    (yield* readCommand(
      "git",
      ["diff", "--name-only", installedBuildCommit, "HEAD", "--", "native/resource-monitor"],
      repoRoot,
    )).trim().length > 0 ||
    (!skipUpstreamMerge &&
      (yield* readCommand(
        "git",
        [
          "diff",
          "--name-only",
          installedBuildCommit,
          "upstream/main",
          "--",
          "native/resource-monitor",
        ],
        repoRoot,
      )).trim().length > 0);
  const updatePreflightError = validateForkUpdatePreflight({
    branch,
    hasTrackedChanges: status.trim().length > 0,
    resourceMonitorChanged: resourceMonitorChangedSinceInstalledBuild,
    resourceMonitorBinaryMatchesInstalled,
  });
  if (updatePreflightError) {
    return yield* new LocalForkUpdateError({ reason: updatePreflightError });
  }

  const publicConfig = readAsarPublicConfig(currentServerAsar);
  if (!serverBundleMatchesPublicConfig(publicConfig, readAsarServerBundle(currentServerAsar))) {
    return yield* new LocalForkUpdateError({
      reason: "Installed server Connect settings differ from its packaged web configuration.",
    });
  }
  const dependencyManifestPaths = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
  const incomingDependencyChanges = skipUpstreamMerge
    ? ""
    : (yield* readCommand(
        "git",
        ["diff", "--name-only", head, "upstream/main", "--", ...dependencyManifestPaths],
        repoRoot,
      )).trim();
  const dependencyInstallMarker = path.join(nativeRoot, ".local-fork-dependencies-install-pending");
  let dependencyInstallPending = yield* fs.exists(dependencyInstallMarker);
  if (dependencyInstallPending) {
    const marker = yield* fs.readFileString(dependencyInstallMarker);
    if (marker !== "pending\n") {
      return yield* new LocalForkUpdateError({
        reason: `Unrecognized dependency-install marker; preserve it for inspection: ${dependencyInstallMarker}`,
      });
    }
  } else if (shouldInstallDependencies(incomingDependencyChanges, false)) {
    yield* fs.writeFileString(dependencyInstallMarker, "pending\n");
    dependencyInstallPending = true;
  }

  const oldHead = head;
  if (!skipUpstreamMerge) {
    const merge = yield* Effect.exit(
      runCommand("git", ["merge", "--no-edit", "--no-overwrite-ignore", "upstream/main"], repoRoot),
    );
    if (merge._tag === "Failure") {
      yield* runCommand("git", ["merge", "--abort"], repoRoot);
      return yield* new LocalForkUpdateError({
        reason: "Upstream merge failed; the attempted merge was aborted.",
      });
    }
  }

  const changedPaths = (yield* readCommand(
    "git",
    ["diff", "--name-only", oldHead, "HEAD", "--", ...dependencyManifestPaths],
    repoRoot,
  )).trim();
  const dependenciesChanged = shouldInstallDependencies(changedPaths, dependencyInstallPending);
  if (dependenciesChanged && !dependencyInstallPending) {
    yield* fs.writeFileString(dependencyInstallMarker, "pending\n");
    dependencyInstallPending = true;
  }
  const pathEnv = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const buildTools = path.join(localAppData, "T3CodeLocalFork", "build-tools");
  const env = {
    ...loadRepoEnv({ baseEnv: envForPublicConfig(publicConfig) }),
    PATH: [path.join(repoRoot, "node_modules", ".bin"), buildTools, pathEnv]
      .filter(Boolean)
      .join(";"),
  };
  const node = yield* HostProcess.ExecutablePath;
  if (dependenciesChanged) {
    yield* runCommand("vp.cmd", ["install", "--frozen-lockfile"], repoRoot, env);
    yield* fs.remove(dependencyInstallMarker);
  }
  yield* runCommand(
    "vp.cmd",
    ["run", "check:changed", oldHead, "--concurrency", "1"],
    repoRoot,
    env,
  );
  if (!skipUpstreamMerge) {
    yield* runCommand(
      "vp.cmd",
      ["run", "check:changed", "upstream/main", "--concurrency", "1"],
      repoRoot,
      env,
    );
  }

  const commit = (yield* readCommand("git", ["rev-parse", "--short=12", "HEAD"], repoRoot)).trim();
  const candidateName = `win-unpacked-update-${commit}`;
  const candidatePath = path.join(nativeRoot, candidateName);
  if (yield* fs.exists(candidatePath)) {
    return yield* new LocalForkUpdateError({
      reason: `Refusing to overwrite staged update ${candidatePath}.`,
    });
  }
  const work = yield* fs.makeTempDirectoryScoped({
    directory: nativeRoot,
    prefix: ".local-fork-update-",
  });
  const artifactsDir = path.join(work, "artifacts");
  yield* runCommand(
    node,
    [
      path.join(repoRoot, "scripts", "build-desktop-artifact.ts"),
      ...createForkUpdateBuildArguments(currentBuildMetadata.version, artifactsDir),
    ],
    repoRoot,
    {
      ...env,
      T3CODE_DESKTOP_DEV_BRANDING: "true",
      T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "true",
      T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true",
    },
  );

  const packagedBuild = path.join(artifactsDir, "win-unpacked");
  const packagedExecutable = path.join(packagedBuild, "C3 Code.exe");
  const packagedServerAsar = path.join(packagedBuild, "resources", "server.asar");
  const packagedAppAsar = path.join(packagedBuild, "resources", "app.asar");
  if (!(yield* fs.exists(packagedExecutable))) {
    return yield* new LocalForkUpdateError({
      reason: `Packager did not produce ${packagedExecutable}.`,
    });
  }
  const nextMetadata = packageBuildMetadata(packagedAppAsar);
  if (nextMetadata.commitHash !== commit) {
    return yield* new LocalForkUpdateError({
      reason: "Packaged app source commit differs from the merged repository commit.",
    });
  }
  yield* validateWindowsPackagedPayload({
    stageDistDir: artifactsDir,
    appExecutableName: "C3 Code.exe",
    targetArch: "x64",
    appVersion: nextMetadata.version,
    verbose: false,
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "false" } }),
      ),
    ),
  );
  if (!publicConfigsMatch(publicConfig, readAsarPublicConfig(packagedServerAsar))) {
    return yield* new LocalForkUpdateError({
      reason: "Packaged Connect configuration differs from the installed fork.",
    });
  }
  if (!serverBundleMatchesPublicConfig(publicConfig, readAsarServerBundle(packagedServerAsar))) {
    return yield* new LocalForkUpdateError({
      reason: "Packaged server Connect settings differ from the installed fork.",
    });
  }
  yield* runCommand(
    node,
    [
      path.join(repoRoot, "scripts", "smoke-desktop-app.ts"),
      "--executable",
      packagedExecutable,
      "--artifacts-dir",
      path.join(work, "smoke-artifacts"),
    ],
    repoRoot,
    env,
  );

  const readyMarker = path.join(packagedBuild, ".local-fork-ready");
  yield* fs.writeFileString(readyMarker, `${commit}\n`);
  yield* fs.rename(packagedBuild, candidatePath);
  yield* Console.log(
    `Staged verified fork update ${commit}; quit and reopen the fork to activate it.`,
  );
});

const command = Command.make("local-fork-update", {}, updateLocalFork).pipe(
  Command.withDescription("Merge upstream main and stage a verified local Windows fork update."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    Effect.scoped,
    NodeRuntime.runMain,
  );
}
