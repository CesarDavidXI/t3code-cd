import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import type { ServerProviderAuth } from "@t3tools/contracts";
import { probeCopilotQuota } from "@t3tools/provider-copilot/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ResolvedAcpRegistryAgent } from "./AcpRegistrySupport.ts";
import { copilotLauncherArgs } from "./copilotAcp.ts";

class CopilotAuthProbeError extends Schema.TaggedError<
  CopilotAuthProbeError,
  { readonly brand: unique symbol }
>()("CopilotAuthProbeError", {
  cause: Schema.Defect(),
}) {}

export function copilotAuthLauncher(
  spawn: ResolvedAcpRegistryAgent["spawn"],
  platform: NodeJS.Platform,
): ResolvedAcpRegistryAgent["spawn"] {
  const args = copilotLauncherArgs(spawn.args);
  if (platform === "win32" && /\.cmd$/i.test(spawn.command)) {
    return {
      ...spawn,
      command: process.env.ComSpec ?? "cmd.exe",
      // Expanding a quoted environment value keeps the configured path out of shell syntax.
      args: ["/d", "/v:off", "/c", "@", "%T3_COPILOT_AUTH_LAUNCHER%"],
      env: { ...spawn.env, T3_COPILOT_AUTH_LAUNCHER: `"${spawn.command}"` },
    };
  }
  return { ...spawn, args };
}

export function probeCopilotAcpAuth(spawn: ResolvedAcpRegistryAgent["spawn"], cwd: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const launch = copilotAuthLauncher(spawn, yield* HostProcess.Platform);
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
      }).pipe(Effect.timeoutOption("5 seconds"), Effect.orElseSucceed(Option.none));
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
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.getOrUndefined));
      return { auth, ...(usageLimits === undefined ? {} : { usageLimits }) };
    }),
  );
}
