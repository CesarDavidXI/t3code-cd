import {
  EnvironmentId,
  FailoverOperationError,
  ProjectId,
  ThreadId,
  type FailoverLeaseRenewInput,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as FailoverSourceRuntime from "./FailoverSourceRuntime.ts";

const threadId = ThreadId.make("thread:failover-source-runtime");
const sourceEnvironmentId = EnvironmentId.make("failover-source");
const standbyEnvironmentId = EnvironmentId.make("failover-standby");
const sourceProjectId = ProjectId.make("project:source");
const targetProjectId = ProjectId.make("project:standby");
const date = DateTime.makeUnsafe("2029-01-01T00:00:00.000Z");
const enrollment: FailoverCoordinator.FailoverSourceEnrollment = {
  threadId,
  profile: "personal",
  standbyEnvironmentId,
  sourceProjectId,
  targetProjectId,
  lastKnownGeneration: 1,
  enrolledAt: date,
  updatedAt: date,
};
const lease: FailoverThreadLease = {
  threadId,
  profile: "personal",
  sourceEnvironmentId,
  standbyEnvironmentId,
  ownerEnvironmentId: sourceEnvironmentId,
  sourceProjectId,
  targetProjectId,
  generation: 2,
  status: "active",
  leaseExpiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  fencedAt: null,
  lastSnapshotHash: "previous-hash",
  createdAt: date,
  updatedAt: date,
};
const exportedSnapshot: FailoverSnapshotSync.ExportFailoverSnapshotResult = {
  snapshot: {
    threadId,
    generation: lease.generation,
    sourceRunId: "run:source",
    checkpointRef: "refs/t3/failover/thread",
    checkpointCommitSha: "0123456789abcdef",
    snapshotHash: "snapshot-hash",
    messages: [{ role: "user", content: "Continue the task." }],
    capturedAt: "2029-01-01T00:00:00.000Z",
  },
  bundle: new Uint8Array([1, 2, 3]),
};

const runtimeLayer = (input: {
  readonly remoteLease?: FailoverThreadLease;
  readonly exported?: FailoverSnapshotSync.ExportFailoverSnapshotResult;
  readonly context?: {
    readonly repoPath: string;
    readonly sourceRunId: string;
    readonly messages: ReadonlyArray<Schema.Json>;
    readonly isActive: boolean;
  } | null;
}) => {
  const recordSourceEnrollment = vi.fn(() => Effect.succeed(enrollment));
  const clearSourceEnrollment = vi.fn(() => Effect.void);
  const remote = {
    getLease: () => Effect.succeed(input.remoteLease ?? lease),
    checkOwnership: () => Effect.succeed(input.remoteLease ?? lease),
    renewLease: vi.fn((_standbyId: EnvironmentId, _input: FailoverLeaseRenewInput) =>
      Effect.succeed(input.remoteLease ?? lease),
    ),
    uploadSnapshot: vi.fn(() => Effect.void),
  };
  const snapshotSync = {
    exportSnapshot: vi.fn(() => Effect.succeed(input.exported ?? exportedSnapshot)),
  };
  const coordinator = {
    getSourceEnrollment: () => Effect.succeed(enrollment),
    clearSourceEnrollment,
    recordSourceEnrollment,
  };
  const localInspector = {
    getThreadSyncContext: () =>
      Effect.succeed(
        input.context === undefined
          ? {
              repoPath: "C:\\source\\repo",
              sourceRunId: "run:source",
              messages: [{ role: "user", content: "Continue the task." }],
              isActive: true,
            }
          : input.context,
      ),
    stopLocalThreadRun: vi.fn(() => Effect.void),
  };
  const layer = FailoverSourceRuntime.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(FailoverCoordinator.FailoverCoordinator, coordinator as never),
        Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, snapshotSync as never),
        Layer.succeed(FailoverSourceRuntime.FailoverRemoteAuthorityClient, remote as never),
        Layer.succeed(FailoverSourceRuntime.FailoverLocalThreadInspector, localInspector as never),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(sourceEnvironmentId),
          getDescriptor: Effect.succeed({
            environmentId: sourceEnvironmentId,
            profile: "personal",
          } as never),
        }),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return { layer, remote, snapshotSync, coordinator, localInspector };
};

it.effect("uploads a changed snapshot and renews the source lease", () => {
  const deps = runtimeLayer({});
  return Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadNow(threadId);

    assert.deepEqual(result, {
      status: "synced",
      generation: lease.generation,
      snapshotUploaded: true,
    });
    assert.strictEqual(deps.remote.uploadSnapshot.mock.calls.length, 1);
    assert.strictEqual(deps.remote.renewLease.mock.calls.length, 1);
    assert.strictEqual(deps.coordinator.recordSourceEnrollment.mock.calls.length, 1);
  }).pipe(Effect.provide(deps.layer));
});

it.effect("renews the source lease without uploading an unchanged snapshot", () => {
  const deps = runtimeLayer({ exported: { ...exportedSnapshot, bundle: null } });
  return Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadOnce(threadId);

    assert.deepEqual(result, {
      status: "synced",
      generation: lease.generation,
      snapshotUploaded: false,
    });
    assert.strictEqual(deps.remote.uploadSnapshot.mock.calls.length, 0);
    assert.strictEqual(deps.remote.renewLease.mock.calls.length, 1);
    assert.strictEqual(
      deps.remote.renewLease.mock.calls[0]?.[1].lastSnapshotHash,
      lease.lastSnapshotHash,
    );
  }).pipe(Effect.provide(deps.layer));
});

it.effect("stops the local run when the standby promotes the thread", () => {
  const deps = runtimeLayer({
    remoteLease: { ...lease, ownerEnvironmentId: standbyEnvironmentId, status: "promoted" },
  });
  return Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadOnce(threadId);

    assert.deepEqual(result, { status: "fenced_by_standby", generation: lease.generation });
    assert.strictEqual(deps.localInspector.stopLocalThreadRun.mock.calls.length, 1);
    assert.strictEqual(deps.remote.renewLease.mock.calls.length, 0);
  }).pipe(Effect.provide(deps.layer));
});

it.effect("stops the local run when the standby fences the source", () => {
  const deps = runtimeLayer({
    remoteLease: { ...lease, status: "fencing" },
  });
  return Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadOnce(threadId);

    assert.deepEqual(result, { status: "fenced_by_standby", generation: lease.generation });
    assert.strictEqual(deps.localInspector.stopLocalThreadRun.mock.calls.length, 1);
  }).pipe(Effect.provide(deps.layer));
});

it.effect("clears local enrollment when the standby lease is unenrolled", () => {
  const deps = runtimeLayer({
    remoteLease: { ...lease, status: "unenrolled" },
  });
  return Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadOnce(threadId);

    assert.deepEqual(result, { status: "unenrolled" });
    assert.strictEqual(deps.coordinator.clearSourceEnrollment.mock.calls.length, 1);
    assert.strictEqual(deps.remote.renewLease.mock.calls.length, 0);
  }).pipe(Effect.provide(deps.layer));
});

it.effect("fails closed when the standby authority is unavailable by default", () =>
  Effect.gen(function* () {
    const runtime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const result = yield* runtime.syncThreadOnce(threadId).pipe(
      Effect.match({
        onFailure: (cause) => cause,
        onSuccess: () => null,
      }),
    );

    assert.instanceOf(result, FailoverOperationError);
  }).pipe(
    Effect.provide(
      FailoverSourceRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FailoverCoordinator.FailoverCoordinator, {
              getSourceEnrollment: () => Effect.succeed(enrollment),
            } as never),
            Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {
              exportSnapshot: () => Effect.succeed(exportedSnapshot),
            } as never),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(sourceEnvironmentId),
              getDescriptor: Effect.succeed({
                environmentId: sourceEnvironmentId,
                profile: "personal",
              } as never),
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);
