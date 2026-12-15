import {
  type EnvironmentId,
  type FailoverThreadLease,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const DEFAULT_FAILOVER_GRACE_PERIOD_MS = 15_000;
const DEFAULT_FAILOVER_POLL_INTERVAL = Duration.seconds(5);
const MAX_CONTINUATION_TAIL_MESSAGES = 6;
const MAX_CONTINUATION_MESSAGE_CHARS = 400;

export interface FailoverContinuationInput {
  readonly threadId: ThreadId;
  readonly targetProjectId: ProjectId;
  readonly worktreePath: string;
  readonly continuationCommandId: string;
  readonly generation: number;
  readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
}

export type FailoverContinuationError =
  | FailoverSnapshotSync.FailoverSnapshotSyncError
  | ProjectStore.ProjectStoreV2Error
  | ThreadLaunchService.ThreadLaunchError
  | ThreadManagement.ThreadManagementProviderInstanceDisabledError;

export interface FailoverStandbyWatchdogCheckResult {
  readonly checkedCount: number;
  readonly promotedThreadIds: ReadonlyArray<ThreadId>;
}

export class FailoverSourceLivenessProbe extends Context.Reference<{
  readonly probeSourceReachable: (sourceEnvironmentId: EnvironmentId) => Effect.Effect<boolean>;
}>("t3/failover/FailoverSourceLivenessProbe", {
  defaultValue: () => ({
    probeSourceReachable: () => Effect.succeed(true),
  }),
}) {}

export class FailoverProjectRepoResolver extends Context.Reference<{
  readonly resolveTargetRepoPath: (targetProjectId: ProjectId) => Effect.Effect<string | null>;
}>("t3/failover/FailoverProjectRepoResolver", {
  defaultValue: () => ({
    resolveTargetRepoPath: () => Effect.succeed(null),
  }),
}) {}

export class FailoverContinuationDispatcher extends Context.Reference<{
  readonly dispatchContinuation: (
    input: FailoverContinuationInput,
  ) => Effect.Effect<void, FailoverContinuationError>;
}>("t3/failover/FailoverContinuationDispatcher", {
  defaultValue: () => ({
    dispatchContinuation: () => Effect.void,
  }),
}) {}

export class FailoverStandbyWatchdog extends Context.Service<
  FailoverStandbyWatchdog,
  {
    readonly checkOnce: (options?: {
      readonly gracePeriodMs?: number;
    }) => Effect.Effect<FailoverStandbyWatchdogCheckResult>;
    readonly startBackgroundLoop: (options?: {
      readonly pollInterval?: Duration.Input;
      readonly gracePeriodMs?: number;
    }) => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
  }
>()("t3/failover/FailoverStandbyWatchdog") {}

const formatSnapshotMessage = (message: Schema.Json): string => {
  if (typeof message === "string") {
    return message.slice(0, MAX_CONTINUATION_MESSAGE_CHARS);
  }
  if (message !== null && typeof message === "object" && !Array.isArray(message)) {
    const object = message as Schema.JsonObject;
    const role = typeof object.role === "string" ? object.role : undefined;
    const content =
      typeof object.content === "string"
        ? object.content
        : typeof object.text === "string"
          ? object.text
          : undefined;
    if (role !== undefined && content !== undefined) {
      return `${role}: ${content.slice(0, MAX_CONTINUATION_MESSAGE_CHARS)}`;
    }
  }
  return JSON.stringify(message).slice(0, MAX_CONTINUATION_MESSAGE_CHARS);
};

export const buildFailoverContinuationPrompt = (
  snapshot: FailoverSnapshotSync.FailoverThreadSnapshot,
): string => {
  const recentMessages = snapshot.messages
    .slice(-MAX_CONTINUATION_TAIL_MESSAGES)
    .map((message, index) => `${index + 1}. ${formatSnapshotMessage(message)}`);

  const lines = [
    "This thread was automatically promoted to a standby environment after failover.",
    "",
    "Restored checkpoint:",
    `- Thread ID: ${snapshot.threadId}`,
    `- Generation: ${snapshot.generation}`,
    `- Checkpoint ref: ${snapshot.checkpointRef}`,
    `- Checkpoint commit: ${snapshot.checkpointCommitSha}`,
    `- Captured at: ${snapshot.capturedAt}`,
  ];

  if (recentMessages.length > 0) {
    lines.push("", "Recent messages before failover:", ...recentMessages);
  }

  lines.push(
    "",
    "Before continuing work, verify whether any external actions (such as git pushes, API calls, deployments, or package installs) already completed after the last snapshot so you do not duplicate side effects.",
  );

  return lines.join("\n");
};

const make = Effect.gen(function* () {
  const authority = yield* FailoverAuthority.FailoverAuthority;
  const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const livenessProbe = yield* FailoverSourceLivenessProbe;
  const repoResolver = yield* FailoverProjectRepoResolver;
  const continuationDispatcher = yield* FailoverContinuationDispatcher;

  const descriptor = yield* environment.getDescriptor;
  const selfEnvironmentId = descriptor.environmentId;
  const profile = descriptor.profile ?? "personal";

  const promoteExpiredLease = Effect.fn("FailoverStandbyWatchdog.promoteExpiredLease")(function* (
    lease: FailoverThreadLease,
  ) {
    const reachable = yield* livenessProbe.probeSourceReachable(lease.sourceEnvironmentId);
    if (reachable) {
      return false;
    }

    yield* authority.markFenced({
      threadId: lease.threadId,
      profile: lease.profile,
      sourceEnvironmentId: lease.sourceEnvironmentId,
      generation: lease.generation,
      yielded: false,
    });

    const targetRepoPath = yield* repoResolver.resolveTargetRepoPath(lease.targetProjectId);
    if (targetRepoPath === null || targetRepoPath.trim().length === 0) {
      yield* Effect.logWarning(
        "Skipping failover standby promotion because target project repository path is unavailable",
        {
          threadId: lease.threadId,
          targetProjectId: lease.targetProjectId,
        },
      );
      return false;
    }

    const promoted = yield* coordinator.prepareStandbyPromotion({
      threadId: lease.threadId,
      profile: lease.profile,
      generation: lease.generation,
      targetRepoPath,
    });

    yield* continuationDispatcher
      .dispatchContinuation({
        threadId: lease.threadId,
        targetProjectId: lease.targetProjectId,
        worktreePath: promoted.worktreePath,
        continuationCommandId: promoted.continuationCommandId,
        generation: promoted.lease.generation,
        snapshot: promoted.snapshot,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Could not dispatch the promoted failover continuation", {
            threadId: lease.threadId,
            generation: promoted.lease.generation,
            cause,
          }),
        ),
      );

    return true;
  });

  const checkOnce = Effect.fn("FailoverStandbyWatchdog.checkOnce")(function* (options?: {
    readonly gracePeriodMs?: number;
  }) {
    const gracePeriodMs = options?.gracePeriodMs ?? DEFAULT_FAILOVER_GRACE_PERIOD_MS;
    const leasesResult = yield* authority.listLeases({ profile }).pipe(
      Effect.match({
        onFailure: (cause) => ({ ok: false as const, cause }),
        onSuccess: (leases) => ({ ok: true as const, leases }),
      }),
    );

    if (!leasesResult.ok) {
      yield* Effect.logWarning("Failed to list failover leases during standby watchdog check", {
        profile,
        cause: leasesResult.cause,
      });
      return { checkedCount: 0, promotedThreadIds: [] };
    }

    const nowMillis = DateTime.toEpochMillis(yield* DateTime.now);
    const candidates = leasesResult.leases.filter(
      (lease) => lease.standbyEnvironmentId === selfEnvironmentId && lease.status === "active",
    );

    const promotedThreadIds: ThreadId[] = [];
    for (const lease of candidates) {
      if (nowMillis < DateTime.toEpochMillis(lease.leaseExpiresAt) + gracePeriodMs) {
        continue;
      }

      const promoted = yield* promoteExpiredLease(lease).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failover standby watchdog failed to promote expired lease", {
            threadId: lease.threadId,
            generation: lease.generation,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (promoted) {
        promotedThreadIds.push(lease.threadId);
      }
    }

    return {
      checkedCount: candidates.length,
      promotedThreadIds,
    };
  });

  const startBackgroundLoop = Effect.fn("FailoverStandbyWatchdog.startBackgroundLoop")(
    function* (options?: {
      readonly pollInterval?: Duration.Input;
      readonly gracePeriodMs?: number;
    }) {
      const pollInterval = options?.pollInterval ?? DEFAULT_FAILOVER_POLL_INTERVAL;
      const checkOptions =
        options?.gracePeriodMs === undefined ? undefined : { gracePeriodMs: options.gracePeriodMs };

      return yield* checkOnce(checkOptions).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failover standby watchdog iteration failed", { cause }),
        ),
        Effect.asVoid,
        Effect.repeat(Schedule.spaced(pollInterval)),
        Effect.asVoid,
        Effect.forkScoped,
      );
    },
  );

  return FailoverStandbyWatchdog.of({
    checkOnce,
    startBackgroundLoop,
  });
});

export const layer = Layer.effect(FailoverStandbyWatchdog, make);
