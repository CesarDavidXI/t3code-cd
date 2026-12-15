import {
  EnvironmentId,
  FailoverLeaseError,
  FailoverOperationError,
  FailoverProfileMismatchError,
  ProjectId,
  ThreadId,
  type FailoverCheckOwnershipInput,
  type FailoverGetLeaseInput,
  type FailoverLeaseRenewInput,
  type FailoverProfile,
  type FailoverThreadLease,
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
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";

const SOURCE_LEASE_DURATION_MS = 60_000;
const DEFAULT_FAILOVER_SOURCE_POLL_INTERVAL = Duration.seconds(5);

type FailoverRemoteAuthorityError =
  | FailoverLeaseError
  | FailoverOperationError
  | FailoverProfileMismatchError;

export class FailoverRemoteAuthorityClient extends Context.Reference<{
  readonly getLease: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverGetLeaseInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverRemoteAuthorityError>;
  readonly getStatus: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverGetLeaseInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverRemoteAuthorityError>;
  readonly checkOwnership: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverCheckOwnershipInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverRemoteAuthorityError>;
  readonly renewLease: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverLeaseRenewInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverRemoteAuthorityError>;
  readonly uploadSnapshot: (
    standbyEnvironmentId: EnvironmentId,
    input: {
      readonly threadId: ThreadId;
      readonly profile: FailoverProfile;
      readonly environmentId: EnvironmentId;
      readonly generation: number;
      readonly targetProjectId: ProjectId;
      readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
      readonly bundle: Uint8Array;
    },
  ) => Effect.Effect<void, FailoverOperationError>;
}>("t3/failover/FailoverRemoteAuthorityClient", {
  defaultValue: () => {
    const unavailable = () => Effect.fail(new FailoverOperationError({ operation: "read" }));
    return {
      getLease: unavailable,
      getStatus: unavailable,
      checkOwnership: unavailable,
      renewLease: unavailable,
      uploadSnapshot: unavailable,
    };
  },
}) {}

export class FailoverLocalThreadInspector extends Context.Reference<{
  readonly getThreadSyncContext: (threadId: ThreadId) => Effect.Effect<{
    readonly repoPath: string;
    readonly sourceRunId: string;
    readonly messages: ReadonlyArray<Schema.Json>;
    readonly isActive: boolean;
  } | null>;
  readonly stopLocalThreadRun: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/failover/FailoverLocalThreadInspector", {
  defaultValue: () => ({
    getThreadSyncContext: () => Effect.succeed(null),
    stopLocalThreadRun: () => Effect.void,
  }),
}) {}

export type FailoverSourceSyncResult =
  | { readonly status: "not_enrolled" }
  | { readonly status: "unenrolled" }
  | { readonly status: "fenced_by_standby"; readonly generation: number }
  | {
      readonly status: "synced";
      readonly generation: number;
      readonly snapshotUploaded: boolean;
    };

export type FailoverSourceRuntimeError =
  | FailoverRemoteAuthorityError
  | FailoverSnapshotSync.FailoverSnapshotSyncError
  | FailoverOperationError
  | SqlError.SqlError;

export class FailoverSourceRuntime extends Context.Service<
  FailoverSourceRuntime,
  {
    readonly syncThreadOnce: (
      threadId: ThreadId,
    ) => Effect.Effect<FailoverSourceSyncResult, FailoverSourceRuntimeError>;
    readonly syncThreadNow: (
      threadId: ThreadId,
    ) => Effect.Effect<FailoverSourceSyncResult, FailoverSourceRuntimeError>;
    readonly syncAllEnrolledOnce: () => Effect.Effect<void, SqlError.SqlError>;
    readonly startBackgroundLoop: (options?: {
      readonly pollInterval?: Duration.Input;
    }) => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
  }
>()("t3/failover/FailoverSourceRuntime") {}

const make = Effect.gen(function* () {
  const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
  const remoteClient = yield* FailoverRemoteAuthorityClient;
  const localInspector = yield* FailoverLocalThreadInspector;
  const snapshotSync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  const environmentId = descriptor.environmentId;

  const syncThreadOnce = Effect.fn("FailoverSourceRuntime.syncThreadOnce")(function* (
    threadId: ThreadId,
  ) {
    const enrollment = yield* coordinator.getSourceEnrollment(threadId);
    if (enrollment === null) return { status: "not_enrolled" as const };

    const lease = yield* remoteClient.getLease(enrollment.standbyEnvironmentId, {
      threadId,
      profile: enrollment.profile,
    });
    if (lease.status === "unenrolled") {
      yield* coordinator.clearSourceEnrollment(threadId);
      return { status: "unenrolled" as const };
    }
    if (lease.ownerEnvironmentId !== environmentId || lease.status !== "active") {
      yield* localInspector.stopLocalThreadRun(threadId);
      return { status: "fenced_by_standby" as const, generation: lease.generation };
    }

    const context = yield* localInspector.getThreadSyncContext(threadId);
    let snapshotUploaded = false;
    let lastSnapshotHash = lease.lastSnapshotHash;
    if (context !== null) {
      const exported = yield* snapshotSync.exportSnapshot({
        sourceRepoPath: context.repoPath,
        threadId,
        generation: lease.generation,
        sourceRunId: context.sourceRunId,
        messages: context.messages,
        ...(lease.lastSnapshotHash === null
          ? {}
          : { previousSnapshotHash: lease.lastSnapshotHash }),
        capturedAt: DateTime.formatIso(yield* DateTime.now),
      });
      if (exported.bundle !== null) {
        yield* remoteClient.uploadSnapshot(enrollment.standbyEnvironmentId, {
          threadId,
          profile: enrollment.profile,
          environmentId,
          generation: lease.generation,
          targetProjectId: enrollment.targetProjectId,
          snapshot: exported.snapshot,
          bundle: exported.bundle,
        });
        lastSnapshotHash = exported.snapshot.snapshotHash;
        snapshotUploaded = true;
      }
    }

    yield* remoteClient.renewLease(enrollment.standbyEnvironmentId, {
      threadId,
      profile: enrollment.profile,
      environmentId,
      generation: lease.generation,
      leaseDurationMs: SOURCE_LEASE_DURATION_MS,
      ...(lastSnapshotHash === null ? {} : { lastSnapshotHash }),
    });
    if (lease.generation !== enrollment.lastKnownGeneration) {
      yield* coordinator.recordSourceEnrollment({
        threadId,
        profile: enrollment.profile,
        standbyEnvironmentId: enrollment.standbyEnvironmentId,
        sourceProjectId: enrollment.sourceProjectId,
        targetProjectId: enrollment.targetProjectId,
        lastKnownGeneration: lease.generation,
      });
    }
    return { status: "synced" as const, generation: lease.generation, snapshotUploaded };
  });

  const syncAllEnrolledOnce = Effect.fn("FailoverSourceRuntime.syncAllEnrolledOnce")(function* () {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM failover_source_enrollments
    `;
    yield* Effect.forEach(
      rows,
      ({ thread_id }) =>
        syncThreadOnce(ThreadId.make(thread_id)).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not synchronize failover source thread", {
              threadId: thread_id,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const startBackgroundLoop = Effect.fn("FailoverSourceRuntime.startBackgroundLoop")(
    function* (options?: { readonly pollInterval?: Duration.Input }) {
      const iteration = syncAllEnrolledOnce().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failover source synchronization iteration failed", { cause }),
        ),
        Effect.asVoid,
      );
      return yield* iteration.pipe(
        Effect.repeat(
          Schedule.spaced(options?.pollInterval ?? DEFAULT_FAILOVER_SOURCE_POLL_INTERVAL),
        ),
        Effect.asVoid,
        Effect.forkScoped,
      );
    },
  );

  return FailoverSourceRuntime.of({
    syncThreadOnce,
    syncThreadNow: syncThreadOnce,
    syncAllEnrolledOnce,
    startBackgroundLoop,
  });
});

export const layer = Layer.effect(FailoverSourceRuntime, make);
