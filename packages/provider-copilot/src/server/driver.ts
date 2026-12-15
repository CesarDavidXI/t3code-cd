import type { Model } from "@microsoft/copilot-sdk";
import { CopilotClient } from "@microsoft/copilot-sdk";
import {
  TextGenerationError,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { publishUsageLimits } from "@t3tools/provider-core/server/quotaSnapshot";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { CopilotSettings } from "../settings.ts";
import { COPILOT_PROVIDER, makeCopilotAdapter, mapCopilotModels } from "./adapter.ts";
import { resolveUnpackedCopilotRuntime } from "./runtimePath.ts";
import { copilotUsageReader, probeCopilotQuota, type CopilotUsageReaderEnv } from "./usage.ts";

type CopilotCatalogClient = {
  readonly getAuthStatus: () => Promise<{
    readonly isAuthenticated: boolean;
    readonly authType?: string | undefined;
    readonly login?: string | undefined;
    readonly host?: string | undefined;
  }>;
  readonly listModels: () => Promise<ReadonlyArray<Pick<Model, "id" | "name" | "provider">>>;
};

type CopilotCatalogResult =
  | {
      readonly status: "ready";
      readonly auth: ServerProviderAuth;
      readonly models: ReadonlyArray<ServerProviderModel>;
    }
  | {
      readonly status: "error";
      readonly auth: ServerProviderAuth;
      readonly models: ReadonlyArray<ServerProviderModel>;
      readonly message: string;
    };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const probeCopilotCatalog = async (
  client: CopilotCatalogClient,
): Promise<CopilotCatalogResult> => {
  let authStatus: Awaited<ReturnType<CopilotCatalogClient["getAuthStatus"]>>;
  try {
    authStatus = await client.getAuthStatus();
  } catch (error) {
    return {
      status: "error",
      auth: { status: "unknown", type: "gh-cli" },
      models: [],
      message: `Copilot CLI status could not be checked: ${errorMessage(error)}`,
    };
  }

  if (!authStatus.isAuthenticated) {
    return {
      status: "error",
      auth: { status: "unauthenticated", type: authStatus.authType ?? "gh-cli" },
      models: [],
      message:
        "Sign in to GitHub Copilot on the T3 hosting environment with the Copilot CLI, then refresh provider status.",
    };
  }

  const login = authStatus.login?.trim();
  const host = authStatus.host;
  const hostname = host && URL.canParse(host) ? new URL(host).hostname : undefined;
  const auth: ServerProviderAuth = {
    status: "authenticated",
    type: authStatus.authType ?? "gh-cli",
    ...(login ? { account: hostname ? `${login} (${hostname})` : login } : {}),
  };
  try {
    return {
      status: "ready",
      auth,
      models: mapCopilotModels(await client.listModels()),
    };
  } catch (error) {
    return {
      status: "error",
      auth,
      models: [],
      message: `Copilot model catalog could not be loaded: ${errorMessage(error)}`,
    };
  }
};

const decodeCopilotSettings = Schema.decodeSync(CopilotSettings);

export type CopilotDriverEnv = ProviderHost.ProviderHost | IdAllocator.IdAllocatorV2;

const unsupportedTextGeneration = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "GitHub Copilot sessions do not provide this text-generation action.",
    }),
  );

const copilotTextGeneration: ProviderTextGeneration = {
  generateTranscriptionPostProcessing: () =>
    unsupportedTextGeneration("transcription post-processing"),
  generateCommitMessage: () => unsupportedTextGeneration("commit message"),
  generatePrContent: () => unsupportedTextGeneration("pull request content"),
  generateBranchName: () => unsupportedTextGeneration("branch name"),
  generateThreadTitle: () => unsupportedTextGeneration("thread title"),
  generateReviewGuide: () => unsupportedTextGeneration("pull request review guide"),
};

const initialCopilotSnapshot = (input: {
  readonly instanceId: ServerProvider["instanceId"];
  readonly enabled: boolean;
  readonly checkedAt: string;
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: COPILOT_PROVIDER,
  usageProviderKind: "copilot",
  displayName: "GitHub Copilot",
  enabled: input.enabled,
  installed: true,
  version: null,
  status: input.enabled ? "warning" : "disabled",
  auth: { status: "unknown", type: "gh-cli" },
  checkedAt: input.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  setup: { canAuthenticate: false, canInstall: false },
  supportsConversationRollback: false,
  supportsTextGeneration: false,
  supportedRuntimeModes: ["approval-required"],
});

export const CopilotDriver: ProviderDriver<
  CopilotSettings,
  CopilotDriverEnv,
  CopilotUsageReaderEnv
> = {
  driverKind: COPILOT_PROVIDER,
  metadata: { displayName: "GitHub Copilot", supportsMultipleInstances: true },
  configSchema: CopilotSettings,
  defaultConfig: () => decodeCopilotSettings({}),
  usage: copilotUsageReader,
  create: Effect.fn("CopilotDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config,
  }) {
    const effectiveConfig = { ...config, enabled };
    const hostEnv = yield* HostProcess.Environment;
    if (!hostEnv.COPILOT_CLI_PATH) {
      const runtime = resolveUnpackedCopilotRuntime({
        platform: yield* HostProcess.Platform,
        arch: yield* HostProcess.Architecture,
      });
      // The SDK's in-process transport reads the runtime location from the host env.
      if (runtime) hostEnv.COPILOT_CLI_PATH = runtime;
    }
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new CopilotClient({ mode: "coding-agent" })),
      (copilot) =>
        Effect.promise(async () => {
          const errors = await copilot.stop();
          if (errors.length > 0) throw new AggregateError(errors, "Could not stop Copilot SDK.");
        }),
    );
    let models: ReadonlyArray<ServerProviderModel> = [];
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: COPILOT_PROVIDER,
      instanceId,
    });
    const stamp = (
      snapshot: Omit<ServerProvider, "instanceId" | "driver" | "continuation">,
    ): ServerProvider => ({
      ...snapshot,
      instanceId,
      driver: COPILOT_PROVIDER,
      usageProviderKind: "copilot",
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      continuation: { groupKey: continuationIdentity.continuationKey },
    });
    const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: COPILOT_PROVIDER,
      packageName: "@microsoft/copilot-sdk",
      manualCommand: "Sign in with the GitHub Copilot CLI on the T3 hosting environment.",
    });
    const resolveMaintenance = () => Effect.succeed(maintenance);
    const checkUsageLimits = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const limits = yield* Effect.promise(() =>
        probeCopilotQuota(checkedAt, () => client.rpc.account.getQuota({})),
      );
      yield* Effect.promise(() => publishUsageLimits("copilot", "t3code:copilot-sdk", limits));
      return limits;
    });
    const checkedSnapshot = Effect.gen(function* () {
      if (!effectiveConfig.enabled) {
        return stamp(
          initialCopilotSnapshot({
            instanceId,
            enabled: false,
            checkedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        );
      }
      const result = yield* Effect.promise(() => probeCopilotCatalog(client));
      models = result.models.map((model) => ({ ...model, supportsTextGeneration: false }));
      const usageLimits =
        result.auth.status === "authenticated" ? yield* checkUsageLimits : undefined;
      return stamp({
        ...initialCopilotSnapshot({
          instanceId,
          enabled: true,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
        }),
        status: result.status === "ready" ? "ready" : "error",
        auth: result.auth,
        models,
        ...(usageLimits ? { usageLimits } : {}),
        ...(result.status === "error" ? { message: result.message } : {}),
      });
    });
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance,
      getSettings: Effect.succeed(effectiveConfig),
      streamSettings: Stream.empty,
      haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
      initialSnapshot: () =>
        Effect.map(DateTime.now, (now) =>
          stamp(
            initialCopilotSnapshot({
              instanceId,
              enabled: effectiveConfig.enabled,
              checkedAt: DateTime.formatIso(now),
            }),
          ),
        ),
      checkProvider: checkedSnapshot,
      checkUsageLimits,
      refreshOnInterval: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: COPILOT_PROVIDER,
            instanceId,
            detail: "Failed to create the GitHub Copilot provider snapshot.",
            cause,
          }),
      ),
    );
    const orchestrationAdapter = yield* makeCopilotAdapter({
      instanceId,
      client,
      getModels: () => models,
    });

    return {
      instanceId,
      driverKind: COPILOT_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: copilotTextGeneration,
    };
  }),
};
