import {
  EnvironmentId,
  FailoverFenceRequiredError,
  FailoverOperationError,
  ProjectId,
  ThreadId,
  type FailoverFenceInput,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as FailoverStandbyWatchdog from "./FailoverStandbyWatchdog.ts";

const sourceEnvironmentId = EnvironmentId.make("failover-source");
const standbyEnvironmentId = EnvironmentId.make("failover-standby");
const sourceProjectId = ProjectId.make("project:source");
const targetProjectId = ProjectId.make("project:standby");

const baseTime = DateTime.makeUnsafe("2029-01-01T00:00:00.000Z");
const leaseExpiresAt = DateTime.makeUnsafe("2029-01-01T00:01:00.000Z");

const makeLease = (overrides?: Partial<FailoverThreadLease>): FailoverThreadLease => ({
  threadId: ThreadId.make("thread:watchdog-1"),
  profile: "personal",
  sourceEnvironmentId,
  standbyEnvironmentId,
  ownerEnvironmentId: sourceEnvironmentId,
  sourceProjectId,
  targetProjectId,
  generation: 1,
  status: "active",
  leaseExpiresAt,
  fencedAt: null,
  lastSnapshotHash: "snapshot-hash-1",
  createdAt: baseTime,
  updatedAt: baseTime,
  ...overrides,
});

const makeSnapshot = (
  threadId: ThreadId,
  overrides?: Partial<FailoverSnapshotSync.FailoverThreadSnapshot>,
): FailoverSnapshotSync.FailoverThreadSnapshot => ({
  threadId,
  generation: 1,
  sourceRunId: `run:${threadId}`,
  checkpointRef: `refs/t3/failover/${threadId}`,
  checkpointCommitSha: "abcdef1234567890",
  snapshotHash: "snapshot-hash-1",
  messages: [
    { role: "user", content: "Deploy the feature after tests pass." },
    { role: "assistant", content: "Running the test suite now." },
  ],
  capturedAt: "2029-01-01T00:00:55.000Z",
  ...overrides,
});

const watchdogLayer = (input: {
  readonly leases: ReadonlyArray<FailoverThreadLease>;
  readonly probeSourceReachable?: (sourceEnvId: EnvironmentId) => Effect.Effect<boolean>;
  readonly resolveTargetRepoPath?: (projectId: ProjectId) => Effect.Effect<string | null>;
  readonly markFenced?: (
    fenceInput: FailoverFenceInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverOperationError>;
  readonly prepareStandbyPromotion?: (promotionInput: {
    readonly threadId: ThreadId;
    readonly profile: FailoverThreadLease["profile"];
    readonly generation: number;
    readonly targetRepoPath: string;
  }) => Effect.Effect<
    {
      readonly lease: FailoverThreadLease;
      readonly worktreePath: string;
      readonly continuationCommandId: string;
      readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
    },
    FailoverOperationError | FailoverFenceRequiredError
  >;
  readonly dispatchContinuation?: (
    continuation: FailoverStandbyWatchdog.FailoverContinuationInput,
  ) => Effect.Effect<void, FailoverStandbyWatchdog.FailoverContinuationError>;
}) =>
  FailoverStandbyWatchdog.layer.pipe(
    Layer.provide(
      Layer.succeed(FailoverAuthority.FailoverAuthority, {
        listLeases: () => Effect.succeed(input.leases),
        markFenced:
          input.markFenced ??
          ((fenceInput: FailoverFenceInput) =>
            Effect.succeed(
              makeLease({
                threadId: fenceInput.threadId,
                generation: fenceInput.generation,
                status: "fencing",
                fencedAt: leaseExpiresAt,
              }),
            )),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(FailoverCoordinator.FailoverCoordinator, {
        prepareStandbyPromotion:
          input.prepareStandbyPromotion ??
          ((promotionInput: {
            readonly threadId: ThreadId;
            readonly profile: FailoverThreadLease["profile"];
            readonly generation: number;
            readonly targetRepoPath: string;
          }) => {
            const nextGeneration = promotionInput.generation + 1;
            const snapshot = makeSnapshot(promotionInput.threadId, {
              generation: promotionInput.generation,
            });
            return Effect.succeed({
              lease: makeLease({
                threadId: promotionInput.threadId,
                generation: nextGeneration,
                ownerEnvironmentId: standbyEnvironmentId,
                status: "promoted",
              }),
              worktreePath: `C:\\standby\\worktrees\\${promotionInput.threadId}`,
              continuationCommandId: FailoverSnapshotSync.deriveFailoverContinuationCommandId(
                snapshot.sourceRunId,
                nextGeneration,
              ),
              snapshot,
            });
          }),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(standbyEnvironmentId),
        getDescriptor: Effect.succeed({
          environmentId: standbyEnvironmentId,
          profile: "personal",
        } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(FailoverStandbyWatchdog.FailoverSourceLivenessProbe, {
        probeSourceReachable: input.probeSourceReachable ?? (() => Effect.succeed(false)),
      }),
    ),
    Layer.provide(
      Layer.succeed(FailoverStandbyWatchdog.FailoverProjectRepoResolver, {
        resolveTargetRepoPath:
          input.resolveTargetRepoPath ?? (() => Effect.succeed("C:\\standby\\repo")),
      }),
    ),
    Layer.provide(
      Layer.succeed(FailoverStandbyWatchdog.FailoverContinuationDispatcher, {
        dispatchContinuation: input.dispatchContinuation ?? (() => Effect.void),
      }),
    ),
  );

it.effect("does not promote an active lease before expiry plus grace period", () => {
  const probeSourceReachable = vi.fn(() => Effect.succeed(false));
  const dispatchContinuation = vi.fn(() => Effect.void);
  const lease = makeLease();

  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(leaseExpiresAt) + 14_999);
    const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
    const result = yield* watchdog.checkOnce();

    assert.strictEqual(result.checkedCount, 1);
    assert.deepEqual(result.promotedThreadIds, []);
    assert.strictEqual(probeSourceReachable.mock.calls.length, 0);
    assert.strictEqual(dispatchContinuation.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      watchdogLayer({
        leases: [lease],
        probeSourceReachable,
        dispatchContinuation,
      }),
    ),
  );
});

it.effect(
  "does not promote an expired lease when the source environment is still reachable",
  () => {
    const markFenced = vi.fn(() => Effect.succeed(makeLease({ status: "fencing" })));
    const dispatchContinuation = vi.fn(() => Effect.void);
    const lease = makeLease();

    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(leaseExpiresAt) + 15_000);
      const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
      const result = yield* watchdog.checkOnce();

      assert.strictEqual(result.checkedCount, 1);
      assert.deepEqual(result.promotedThreadIds, []);
      assert.strictEqual(markFenced.mock.calls.length, 0);
      assert.strictEqual(dispatchContinuation.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        watchdogLayer({
          leases: [lease],
          probeSourceReachable: () => Effect.succeed(true),
          markFenced,
          dispatchContinuation,
        }),
      ),
    );
  },
);

it.effect(
  "auto-fences, promotes, restores worktree, and dispatches continuation when expired past grace and source is unreachable",
  () => {
    const steps: string[] = [];
    let observedFence: FailoverFenceInput | undefined;
    let observedContinuation: FailoverStandbyWatchdog.FailoverContinuationInput | undefined;
    const lease = makeLease();

    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(leaseExpiresAt) + 15_000);
      const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
      const result = yield* watchdog.checkOnce();

      const expectedCommandId = FailoverSnapshotSync.deriveFailoverContinuationCommandId(
        `run:${lease.threadId}`,
        2,
      );

      assert.strictEqual(result.checkedCount, 1);
      assert.deepEqual(result.promotedThreadIds, [lease.threadId]);
      assert.deepEqual(steps, ["probe", "fence", "resolve-repo", "promote", "dispatch"]);
      assert.deepEqual(observedFence, {
        threadId: lease.threadId,
        profile: "personal",
        sourceEnvironmentId,
        generation: 1,
        yielded: false,
      });
      assert.isDefined(observedContinuation);
      assert.strictEqual(observedContinuation.threadId, lease.threadId);
      assert.strictEqual(observedContinuation.targetProjectId, targetProjectId);
      assert.strictEqual(
        observedContinuation.worktreePath,
        `C:\\standby\\worktrees\\${lease.threadId}`,
      );
      assert.strictEqual(observedContinuation.continuationCommandId, expectedCommandId);
      assert.strictEqual(observedContinuation.generation, 2);
      assert.strictEqual(observedContinuation.snapshot.threadId, lease.threadId);
    }).pipe(
      Effect.provide(
        watchdogLayer({
          leases: [lease],
          probeSourceReachable: () => {
            steps.push("probe");
            return Effect.succeed(false);
          },
          markFenced: (fenceInput) => {
            steps.push("fence");
            observedFence = fenceInput;
            return Effect.succeed(
              makeLease({
                threadId: fenceInput.threadId,
                generation: fenceInput.generation,
                status: "fencing",
                fencedAt: leaseExpiresAt,
              }),
            );
          },
          resolveTargetRepoPath: () => {
            steps.push("resolve-repo");
            return Effect.succeed("C:\\standby\\repo");
          },
          prepareStandbyPromotion: (promotionInput) => {
            steps.push("promote");
            const nextGeneration = promotionInput.generation + 1;
            const snapshot = makeSnapshot(promotionInput.threadId, {
              generation: promotionInput.generation,
            });
            return Effect.succeed({
              lease: makeLease({
                threadId: promotionInput.threadId,
                generation: nextGeneration,
                ownerEnvironmentId: standbyEnvironmentId,
                status: "promoted",
              }),
              worktreePath: `C:\\standby\\worktrees\\${promotionInput.threadId}`,
              continuationCommandId: FailoverSnapshotSync.deriveFailoverContinuationCommandId(
                snapshot.sourceRunId,
                nextGeneration,
              ),
              snapshot,
            });
          },
          dispatchContinuation: (continuation) => {
            steps.push("dispatch");
            observedContinuation = continuation;
            return Effect.void;
          },
        }),
      ),
    );
  },
);

it.effect("isolates errors per lease so a failure on one lease does not block another", () => {
  const leaseA = makeLease({ threadId: ThreadId.make("thread:watchdog-a") });
  const leaseB = makeLease({ threadId: ThreadId.make("thread:watchdog-b") });
  const dispatched: ThreadId[] = [];

  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(leaseExpiresAt) + 20_000);
    const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
    const result = yield* watchdog.checkOnce();

    assert.strictEqual(result.checkedCount, 2);
    assert.deepEqual(result.promotedThreadIds, [leaseB.threadId]);
    assert.deepEqual(dispatched, [leaseB.threadId]);
  }).pipe(
    Effect.provide(
      watchdogLayer({
        leases: [leaseA, leaseB],
        prepareStandbyPromotion: (promotionInput) => {
          if (promotionInput.threadId === leaseA.threadId) {
            return Effect.fail(new FailoverOperationError({ operation: "write" }));
          }
          const nextGeneration = promotionInput.generation + 1;
          const snapshot = makeSnapshot(promotionInput.threadId, {
            generation: promotionInput.generation,
          });
          return Effect.succeed({
            lease: makeLease({
              threadId: promotionInput.threadId,
              generation: nextGeneration,
              ownerEnvironmentId: standbyEnvironmentId,
              status: "promoted",
            }),
            worktreePath: `C:\\standby\\worktrees\\${promotionInput.threadId}`,
            continuationCommandId: FailoverSnapshotSync.deriveFailoverContinuationCommandId(
              snapshot.sourceRunId,
              nextGeneration,
            ),
            snapshot,
          });
        },
        dispatchContinuation: (continuation) => {
          dispatched.push(continuation.threadId);
          return Effect.void;
        },
      }),
    ),
  );
});

it.effect("runs periodic checks in the background loop using TestClock", () => {
  const lease = makeLease();
  const dispatched: ThreadId[] = [];
  let promoted = false;

  return Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(leaseExpiresAt) + 10_000);
      const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
      const fiber = yield* watchdog.startBackgroundLoop({ pollInterval: "5 seconds" });

      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(dispatched, [lease.threadId]);
      yield* Fiber.interrupt(fiber);
    }),
  ).pipe(
    Effect.provide(
      watchdogLayer({
        leases: [lease],
        dispatchContinuation: (continuation) => {
          if (!promoted) {
            promoted = true;
            dispatched.push(continuation.threadId);
          }
          return Effect.void;
        },
      }),
    ),
  );
});

it("builds a continuation prompt with checkpoint metadata and external-action verification guidance", () => {
  const threadId = ThreadId.make("thread:prompt-test");
  const snapshot = makeSnapshot(threadId, {
    generation: 3,
    checkpointRef: "refs/t3/failover/thread-prompt-test",
    checkpointCommitSha: "deadbeef12345678",
  });

  const prompt = FailoverStandbyWatchdog.buildFailoverContinuationPrompt(snapshot);

  assert.include(prompt, "refs/t3/failover/thread-prompt-test");
  assert.include(prompt, "deadbeef12345678");
  assert.include(prompt, "Generation: 3");
  assert.include(prompt, "Deploy the feature after tests pass.");
  assert.include(prompt, "Running the test suite now.");
  assert.include(prompt, "git pushes");
  assert.include(prompt, "API calls");
  assert.include(prompt, "installs");
});
