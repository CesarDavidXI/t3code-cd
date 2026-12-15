import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWorkProfileEnvironment } from "@t3tools/shared/otelEnvironment";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveSourceControlHostSecrets } from "./sourceControlHostSecrets.ts";

const hasEnvironmentKey = (
  environment: NodeJS.ProcessEnv | undefined,
  name: string,
  platform: NodeJS.Platform,
) =>
  Object.keys(environment ?? {}).some((key) =>
    platform === "win32" ? key.toUpperCase() === name : key === name,
  );

export const workProfileGlabConfigEnv = (input: {
  readonly command: string;
  readonly configDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly commandEnvironment?: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): NodeJS.ProcessEnv | undefined => {
  if (
    input.command !== "glab" ||
    !isWorkProfileEnvironment(input.environment) ||
    hasEnvironmentKey(input.environment, "GLAB_CONFIG_DIR", input.platform) ||
    hasEnvironmentKey(input.commandEnvironment, "GLAB_CONFIG_DIR", input.platform)
  ) {
    return undefined;
  }
  return { GLAB_CONFIG_DIR: input.configDir };
};

export const layer = Layer.effect(
  SourceControlHost.SourceControlHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const glabConfigDir = path.join(config.stateDir, "glab-cli");
    if (
      workProfileGlabConfigEnv({
        command: "glab",
        configDir: glabConfigDir,
        environment,
        platform,
      }) !== undefined
    ) {
      yield* fileSystem.makeDirectory(glabConfigDir, { recursive: true });
    }

    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const process = yield* VcsProcess.VcsProcess;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const secrets = yield* SecretResolver.SecretResolver;
    return SourceControlHost.SourceControlHost.of({
      settings: {
        get: serverSettings.getSettings,
        getWithSecrets: (kind) =>
          serverSettings.getSettings.pipe(
            Effect.flatMap((settings) =>
              resolveSourceControlHostSecrets(secrets, settings.sourceControlHosts, kind).pipe(
                Effect.map((sourceControlHosts) =>
                  sourceControlHosts === settings.sourceControlHosts
                    ? settings
                    : { ...settings, sourceControlHosts },
                ),
              ),
            ),
          ),
        update: serverSettings.updateSettings,
      },
      process: {
        run: (input) => {
          const glabConfigEnv = workProfileGlabConfigEnv({
            command: input.command,
            configDir: glabConfigDir,
            environment,
            ...(input.env === undefined ? {} : { commandEnvironment: input.env }),
            platform,
          });
          return process.run(
            glabConfigEnv === undefined
              ? input
              : {
                  ...input,
                  env: { ...input.env, ...glabConfigEnv },
                },
          );
        },
      },
      git: {
        execute: git.execute,
        resolveCommit: git.resolveCommit,
        remotes: (cwd) =>
          vcsRegistry.resolve({ cwd }).pipe(Effect.map((handle) => handle.driver.listRemotes(cwd))),
        readConfigValue: git.readConfigValue,
        resolvePrimaryRemoteName: git.resolvePrimaryRemoteName,
        ensureRemote: git.ensureRemote,
        listLocalBranchNames: git.listLocalBranchNames,
        fetchRemoteBranch: git.fetchRemoteBranch,
        fetchRemoteTrackingBranch: git.fetchRemoteTrackingBranch,
        setBranchUpstream: git.setBranchUpstream,
        createBranch: git.createBranch,
        writeConfigValue: git.writeConfigValue,
        switchRef: git.switchRef,
      },
    });
  }),
).pipe(Layer.provide(SecretResolverLayer.layer));
