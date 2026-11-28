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
import { validateWindowsPackagedPayload } from "./build-desktop-artifact.ts";

const COMPARED_CONFIG_KEYS = [
  "clerkPublishableKey",
  "clerkJwtTemplate",
  "clerkCliOAuthClientId",
  "relayUrl",
  "relayClientOtlpTracesUrl",
  "relayClientOtlpTracesDataset",
  "relayClientOtlpTracesToken",
] as const satisfies ReadonlyArray<keyof T3CodePublicConfig>;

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
}): string | undefined {
  if (input.branch !== "main") return "The local fork updater only runs on main.";
  if (input.hasTrackedChanges) return "Commit or stash tracked changes before updating.";
  if (input.resourceMonitorChanged) {
    return "Upstream changed native/resource-monitor; refusing to reuse the existing Windows binary.";
  }
  return undefined;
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

export function parseBundledPublicConfig(source: string): T3CodePublicConfig {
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
  };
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

function readAsarPublicConfig(asarPath: string): T3CodePublicConfig {
  const entries = Asar.listPackage(asarPath, { isPack: false });
  const configAssets = entries.filter((entry) =>
    /^[/\\]?apps[/\\]server[/\\]dist[/\\]client[/\\]assets[/\\]publicConfig-[^/\\]+\.js$/.test(
      entry,
    ),
  );
  const mainAssets = entries.filter((entry) =>
    /^[/\\]?apps[/\\]server[/\\]dist[/\\]client[/\\]assets[/\\]main-[^/\\]+\.js$/.test(entry),
  );
  if (configAssets.length !== 1 || mainAssets.length !== 1) {
    throw new LocalForkUpdateError({
      reason: `Expected one packaged Connect config and main asset; found ${configAssets.length} and ${mainAssets.length}.`,
    });
  }
  const configPath = configAssets[0]!.replaceAll("/", "\\").replace(/^\\+/, "");
  const mainPath = mainAssets[0]!.replaceAll("/", "\\").replace(/^\\+/, "");
  const config = Asar.extractFile(asarPath, configPath).toString("utf8");
  const main = Asar.extractFile(asarPath, mainPath).toString("utf8");
  return parseBundledPublicConfig(`${config}\n${main}`);
}

function publicConfigsMatch(left: T3CodePublicConfig, right: T3CodePublicConfig): boolean {
  return COMPARED_CONFIG_KEYS.every((key) => left[key] === right[key]);
}

function envForPublicConfig(config: T3CodePublicConfig): Record<string, string | undefined> {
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
  const child = yield* spawner.spawn(
    ChildProcess.make(command, [...args], {
      cwd,
      ...(env ? { env, extendEnv: true } : {}),
      ...(command.endsWith(".cmd") ? { shell: true } : {}),
      stdout: "inherit",
      stderr: "inherit",
    }),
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

function packageVersion(appAsarPath: string): string {
  const manifest = JSON.parse(Asar.extractFile(appAsarPath, "package.json").toString("utf8")) as {
    readonly version?: unknown;
  };
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new LocalForkUpdateError({ reason: "Packaged app is missing its version." });
  }
  return manifest.version;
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
  const currentServerAsar = path.join(currentBuild, "resources", "server.asar");
  const currentExecutable = path.join(currentBuild, "T3 Code (Nightly).exe");
  if (!(yield* fs.exists(currentExecutable))) {
    return yield* new LocalForkUpdateError({
      reason: `Current fork build is missing: ${currentExecutable}`,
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
  const initialPreflightError = validateForkUpdatePreflight({
    branch,
    hasTrackedChanges: status.trim().length > 0,
    resourceMonitorChanged: false,
  });
  if (initialPreflightError) {
    return yield* new LocalForkUpdateError({ reason: initialPreflightError });
  }
  const head = (yield* readCommand("git", ["rev-parse", "--verify", "HEAD"], repoRoot)).trim();
  yield* runCommand("git", ["fetch", "upstream", "main:refs/remotes/upstream/main"], repoRoot);
  const resourceMonitorChanged =
    (yield* readCommand(
      "git",
      ["diff", "--name-only", head, "upstream/main", "--", "native/resource-monitor"],
      repoRoot,
    )).trim().length > 0;
  const updatePreflightError = validateForkUpdatePreflight({
    branch,
    hasTrackedChanges: status.trim().length > 0,
    resourceMonitorChanged,
  });
  if (updatePreflightError) {
    return yield* new LocalForkUpdateError({ reason: updatePreflightError });
  }

  const publicConfig = readAsarPublicConfig(currentServerAsar);
  const oldHead = head;
  const merge = yield* Effect.exit(
    runCommand("git", ["merge", "--no-edit", "upstream/main"], repoRoot),
  );
  if (merge._tag === "Failure") {
    yield* runCommand("git", ["merge", "--abort"], repoRoot);
    return yield* new LocalForkUpdateError({
      reason: "Upstream merge failed; the attempted merge was aborted.",
    });
  }

  const changedPaths = (yield* readCommand(
    "git",
    [
      "diff",
      "--name-only",
      oldHead,
      "HEAD",
      "--",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ],
    repoRoot,
  )).trim();
  const dependenciesChanged = changedPaths
    .split(/\r?\n/)
    .some((file) => /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(file));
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
  }
  yield* runCommand(
    "vp.cmd",
    ["run", "check:changed", "upstream/main", "--concurrency", "1"],
    repoRoot,
    env,
  );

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
      "--platform",
      "win",
      "--target",
      "dir",
      "--arch",
      "x64",
      "--output-dir",
      artifactsDir,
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
  const packagedExecutable = path.join(packagedBuild, "T3 Code (Nightly).exe");
  const packagedServerAsar = path.join(packagedBuild, "resources", "server.asar");
  const packagedAppAsar = path.join(packagedBuild, "resources", "app.asar");
  if (!(yield* fs.exists(packagedExecutable))) {
    return yield* new LocalForkUpdateError({
      reason: `Packager did not produce ${packagedExecutable}.`,
    });
  }
  const nextVersion = packageVersion(packagedAppAsar);
  yield* validateWindowsPackagedPayload({
    stageDistDir: artifactsDir,
    appExecutableName: "T3 Code (Nightly).exe",
    targetArch: "x64",
    appVersion: nextVersion,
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
