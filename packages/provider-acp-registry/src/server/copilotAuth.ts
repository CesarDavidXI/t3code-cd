import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import type { ServerProviderAuth } from "@t3tools/contracts";
import { probeCopilotQuota } from "@t3tools/provider-copilot/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ResolvedAcpRegistryAgent } from "./AcpRegistrySupport.ts";
import { copilotLauncherArgs, resolveCopilotNativeBinary } from "./copilotAcp.ts";

class CopilotAuthProbeError extends Schema.TaggedError<
  CopilotAuthProbeError,
  { readonly brand: unique symbol }
>()("CopilotAuthProbeError", {
  cause: Schema.Defect(),
}) {}

export function copilotAuthLauncher(
  spawn: ResolvedAcpRegistryAgent["spawn"],
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture = "x64",
): ResolvedAcpRegistryAgent["spawn"] {
  const args = copilotLauncherArgs(spawn.args);
  if (platform === "win32" && /\.cmd$/i.test(spawn.command)) {
    const nativeBinary = resolveCopilotNativeBinary(spawn.command, platform, arch);
    if (nativeBinary !== spawn.command) {
      return { ...spawn, command: nativeBinary, args };
    }
    return {
      ...spawn,
      command: process.env.ComSpec ?? "cmd.exe",
      // Expanding a quoted environment value keeps the configured path out of shell syntax.
      args: ["/d", "/v:off", "/c", "@", "%T3_COPILOT_AUTH_LAUNCHER%", ...args],
      env: { ...spawn.env, T3_COPILOT_AUTH_LAUNCHER: `"${spawn.command}"` },
    };
  }
  return { ...spawn, args };
}

export function probeCopilotAcpAuth(spawn: ResolvedAcpRegistryAgent["spawn"], cwd: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const launch = copilotAuthLauncher(
        spawn,
        yield* HostProcess.Platform,
        yield* HostProcess.Architecture,
      );
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new CopilotClient({
              mode: "coding-agent",
              runtime: RuntimeConnection.forSpawnedStdio({
                path: launch.command,
                args: launch.args,
                env: { ...launch.env },
                workingDirectory: cwd,
              }),
            }),
        ),
        (client) => Effect.promise(() => client.forceStop()),
      );
      const checked = yield* Effect.tryPromise({
        try: () => client.getAuthStatus(),
        catch: (cause) => new CopilotAuthProbeError({ cause }),
      }).pipe(
        // Windows .cmd cold-start of copilot CLI commonly takes 10-12s.
        Effect.timeoutOption("20 seconds"),
        Effect.orElseSucceed(Option.none),
      );
      if (Option.isNone(checked) || !checked.value.isAuthenticated) return undefined;
      const { login, host, authType } = checked.value;
      const account = login?.trim();
      const hostname = host && URL.canParse(host) ? new URL(host).hostname : undefined;
      const auth = {
        status: "authenticated",
        ...(authType ? { type: authType } : {}),
        ...(account ? { account: hostname ? `${account} (${hostname})` : account } : {}),
      } satisfies ServerProviderAuth;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const usageLimits = yield* Effect.promise(() =>
        probeCopilotQuota(checkedAt, () => client.rpc.account.getQuota({})),
      ).pipe(Effect.timeoutOption("8 seconds"), Effect.map(Option.getOrUndefined));
      return { auth, ...(usageLimits === undefined ? {} : { usageLimits }) };
    }),
  );
}
