import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type FailoverHandbackInput,
  type FailoverPromoteInput,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";

const threadId = ThreadId.make("thread:failover-coordinator");
const sourceEnvironmentId = EnvironmentId.make("failover-source");
const standbyEnvironmentId = EnvironmentId.make("failover-standby");
const sourceProjectId = ProjectId.make("project:source");
const targetProjectId = ProjectId.make("project:standby");
const date = DateTime.makeUnsafe("2029-01-01T00:00:00.000Z");
const lease: FailoverThreadLease = {
  threadId,
  profile: "personal",
  sourceEnvironmentId,
  standbyEnvironmentId,
  ownerEnvironmentId: sourceEnvironmentId,
  sourceProjectId,
  targetProjectId,
  generation: 1,
  status: "active",
  leaseExpiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  fencedAt: null,
  lastSnapshotHash: "snapshot-hash",
  createdAt: date,
  updatedAt: date,
};
const promotedLease: FailoverThreadLease = {
  ...lease,
  ownerEnvironmentId: standbyEnvironmentId,
  generation: 2,
  status: "promoted",
};
const handedBackLease: FailoverThreadLease = {
  ...lease,
  generation: 3,
};
const snapshot: FailoverSnapshotSync.FailoverThreadSnapshot = {
  threadId,
  generation: 1,
  sourceRunId: "run:source",
  checkpointRef: "refs/t3/failover/thread",
  checkpointCommitSha: "0123456789abcdef",
  snapshotHash: "snapshot-hash",
  messages: [{ role: "user", content: "Continue the task." }],
  capturedAt: "2029-01-01T00:00:00.000Z",
};

const coordinatorLayer = (input?: {
  readonly completeHandback?: (
    handback: FailoverHandbackInput,
  ) => Effect.Effect<FailoverThreadLease>;
  readonly exportSnapshot?: (
    snapshotInput: FailoverSnapshotSync.ExportFailoverSnapshotInput,
  ) => Effect.Effect<FailoverSnapshotSync.ExportFailoverSnapshotResult>;
  readonly getSnapshot?: (snapshotInput: {
    readonly stateDir: string;
    readonly threadId: string;
  }) => Effect.Effect<FailoverSnapshotSync.FailoverThreadSnapshot>;
  readonly promoteStandby?: (promotion: FailoverPromoteInput) => Effect.Effect<FailoverThreadLease>;
  readonly restoreStandbyWorktree?: (restore: {
    readonly targetRepoPath: string;
    readonly threadId: string;
    readonly generation: number;
  }) => Effect.Effect<string>;
}) =>
  FailoverCoordinator.layer.pipe(
    Layer.provide(
      Layer.succeed(FailoverAuthority.FailoverAuthority, {
        getLease: () => Effect.succeed(promotedLease),
        checkOwnership: () => Effect.succeed(promotedLease),
        promoteStandby: input?.promoteStandby ?? (() => Effect.succeed(promotedLease)),
        completeHandback: input?.completeHandback ?? (() => Effect.succeed(handedBackLease)),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {
        getSnapshot: input?.getSnapshot ?? (() => Effect.succeed(snapshot)),
        restoreStandbyWorktree:
          input?.restoreStandbyWorktree ?? (() => Effect.succeed("C:\\standby\\worktree")),
        exportSnapshot:
          input?.exportSnapshot ??
          (() =>
            Effect.succeed({
              snapshot: { ...snapshot, generation: 2, sourceRunId: "run:standby" },
              bundle: new Uint8Array([1]),
            })),
      } as never),
    ),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { stateDir: "C:\\state" } as never)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

it.effect("upserts and clears the local source enrollment marker", () =>
  Effect.gen(function* () {
    const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
    const enrollment = {
      threadId,
      profile: "personal" as const,
      standbyEnvironmentId,
      sourceProjectId,
      targetProjectId,
      lastKnownGeneration: 1,
    };

    const first = yield* coordinator.recordSourceEnrollment(enrollment);
    const updated = yield* coordinator.recordSourceEnrollment({
      ...enrollment,
      lastKnownGeneration: 2,
    });
    assert.strictEqual(
      DateTime.toEpochMillis(first.enrolledAt),
      DateTime.toEpochMillis(updated.enrolledAt),
    );
    assert.strictEqual(updated.lastKnownGeneration, 2);
    assert.deepEqual(yield* coordinator.getSourceEnrollment(threadId), updated);

    yield* coordinator.clearSourceEnrollment(threadId);
    assert.strictEqual(yield* coordinator.getSourceEnrollment(threadId), null);
  }).pipe(Effect.provide(coordinatorLayer())),
);

it.effect(
  "promotes only after loading the snapshot and returns a deterministic continuation plan",
  () => {
    let observedSnapshotInput: { readonly stateDir: string; readonly threadId: string } | undefined;
    let observedPromotion: FailoverPromoteInput | undefined;
    let observedRestore:
      | { readonly targetRepoPath: string; readonly threadId: string; readonly generation: number }
      | undefined;
    const steps: string[] = [];
    return Effect.gen(function* () {
      const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
      const plan = yield* coordinator.prepareStandbyPromotion({
        threadId,
        profile: "personal",
        generation: 1,
        targetRepoPath: "C:\\standby\\repo",
      });

      assert.strictEqual(plan.lease, promotedLease);
      assert.strictEqual(plan.worktreePath, "C:\\standby\\worktree");
      assert.strictEqual(
        plan.continuationCommandId,
        "failover-5f4ef06d18e33ddea4f072b990e4f50fbe48a01740268a96db766e2e4597f519",
      );
      assert.strictEqual(plan.snapshot, snapshot);
      assert.deepEqual(observedSnapshotInput, { stateDir: "C:\\state", threadId });
      assert.deepEqual(observedPromotion, { threadId, profile: "personal", generation: 1 });
      assert.deepEqual(observedRestore, {
        targetRepoPath: "C:\\standby\\repo",
        threadId,
        generation: 2,
      });
      assert.deepEqual(steps, ["snapshot", "promote", "restore"]);
    }).pipe(
      Effect.provide(
        coordinatorLayer({
          getSnapshot: (snapshotInput) => {
            steps.push("snapshot");
            observedSnapshotInput = snapshotInput;
            return Effect.succeed(snapshot);
          },
          promoteStandby: (promotion) => {
            steps.push("promote");
            observedPromotion = promotion;
            return Effect.succeed(promotedLease);
          },
          restoreStandbyWorktree: (restore) => {
            steps.push("restore");
            observedRestore = restore;
            return Effect.succeed("C:\\standby\\worktree");
          },
        }),
      ),
    );
  },
);

it.effect("exports the final standby snapshot before handing the lease back", () => {
  let completedWithHash: string | undefined;
  const steps: string[] = [];
  let observedExport: FailoverSnapshotSync.ExportFailoverSnapshotInput | undefined;
  return Effect.gen(function* () {
    const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
    const finalSnapshot = { ...snapshot, generation: 2, sourceRunId: "run:standby" };
    const result = yield* coordinator.executeHandback({
      threadId,
      profile: "personal",
      generation: 2,
      leaseDurationMs: 60_000,
      standbyRepoPath: "C:\\standby\\repo",
      sourceRunId: "run:standby",
      messages: finalSnapshot.messages,
      capturedAt: finalSnapshot.capturedAt,
    });

    assert.strictEqual(result.lease, handedBackLease);
    assert.strictEqual(result.snapshot.snapshotHash, finalSnapshot.snapshotHash);
    assert.ok(result.bundle instanceof Uint8Array);
    assert.deepEqual([...result.bundle], [1]);
    assert.strictEqual(completedWithHash, finalSnapshot.snapshotHash);
    assert.deepEqual(steps, ["export", "handback"]);
    assert.deepEqual(observedExport, {
      sourceRepoPath: "C:\\standby\\repo",
      threadId,
      generation: 2,
      sourceRunId: "run:standby",
      messages: finalSnapshot.messages,
      previousSnapshotHash: "snapshot-hash",
      capturedAt: finalSnapshot.capturedAt,
    });
  }).pipe(
    Effect.provide(
      coordinatorLayer({
        completeHandback: (handback) => {
          steps.push("handback");
          completedWithHash = handback.lastSnapshotHash;
          return Effect.succeed(handedBackLease);
        },
        exportSnapshot: (snapshotInput) => {
          steps.push("export");
          observedExport = snapshotInput;
          return Effect.succeed({
            snapshot: { ...snapshot, generation: 2 },
            bundle: new Uint8Array([1]),
          });
        },
      }),
    ),
  );
});
