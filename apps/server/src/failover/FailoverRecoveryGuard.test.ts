import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  FailoverLeaseError,
  FailoverOperationError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type FailoverCheckOwnershipInput,
  type FailoverGetLeaseInput,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverPeerClient from "./FailoverPeerClient.ts";
import * as FailoverRecoveryGuard from "./FailoverRecoveryGuard.ts";

const threadId = ThreadId.make("thread:failover-recovery-guard");
const sourceEnvironmentId = EnvironmentId.make("failover-source");
const standbyEnvironmentId = EnvironmentId.make("failover-standby");
const lease = {
  threadId,
  profile: "personal",
  sourceEnvironmentId,
  standbyEnvironmentId,
  ownerEnvironmentId: standbyEnvironmentId,
  sourceProjectId: ProjectId.make("project:source"),
  targetProjectId: ProjectId.make("project:standby"),
  generation: 2,
  status: "promoted",
  leaseExpiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  fencedAt: null,
  lastSnapshotHash: null,
  createdAt: DateTime.makeUnsafe("2029-01-01T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2029-01-01T00:00:00.000Z"),
} as const;

const guardLayer = (input: {
  readonly environmentId?: EnvironmentId;
  readonly remoteGetLease?: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverGetLeaseInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverLeaseError | FailoverOperationError>;
  readonly remoteCheckOwnership?: (
    standbyEnvironmentId: EnvironmentId,
    input: FailoverCheckOwnershipInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverLeaseError | FailoverOperationError>;
  readonly getLease?: () => Effect.Effect<
    FailoverThreadLease,
    FailoverLeaseError | FailoverOperationError
  >;
  readonly checkOwnership?: () => Effect.Effect<
    FailoverThreadLease,
    FailoverLeaseError | FailoverOperationError
  >;
}) =>
  FailoverRecoveryGuard.layer.pipe(
    Layer.provide(
      Layer.succeed(FailoverAuthority.FailoverAuthority, {
        getLease: input.getLease ?? (() => Effect.succeed(lease)),
        checkOwnership: input.checkOwnership ?? (() => Effect.succeed(lease)),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(input.environmentId ?? standbyEnvironmentId),
        getDescriptor: Effect.succeed({
          environmentId: input.environmentId ?? standbyEnvironmentId,
          profile: "personal",
        } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(FailoverPeerClient.FailoverPeerClient, {
        getStatus: input.remoteGetLease ?? (() => Effect.succeed(lease)),
        checkOwnership: input.remoteCheckOwnership ?? (() => Effect.succeed(lease)),
      } as never),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const seedSourceEnrollment = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO failover_source_enrollments (
      thread_id, profile, standby_environment_id, source_project_id, target_project_id,
      last_known_generation, enrolled_at, updated_at
    ) VALUES (
      ${threadId}, 'personal', ${standbyEnvironmentId}, 'project:source', 'project:standby',
      1, '2029-01-01T00:00:00.000Z', '2029-01-01T00:00:00.000Z'
    )
  `;
});

it.effect("allows only the current owner to recover an active failover lease", () =>
  Effect.gen(function* () {
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isTrue(yield* guard.canRecover(threadId));
  }).pipe(Effect.provide(guardLayer({}))),
);

it.effect("fails closed when the lease is owned by another environment", () => {
  const checkOwnership = vi.fn(() => Effect.succeed(lease));
  return Effect.gen(function* () {
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
    assert.isFalse(checkOwnership.mock.calls.length > 0);
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        checkOwnership,
      }),
    ),
  );
});

it.effect("fails closed when the lease cannot be read", () =>
  Effect.gen(function* () {
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        getLease: () => Effect.fail(new FailoverLeaseError({ threadId, reason: "invalid_status" })),
      }),
    ),
  ),
);

it.effect("fails closed for a locally enrolled thread when the standby lease is missing", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        remoteGetLease: () =>
          Effect.fail(new FailoverLeaseError({ threadId, reason: "not_found" })),
      }),
    ),
  ),
);

it.effect("fails closed for a locally enrolled thread when the standby is unreachable", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        remoteGetLease: () => Effect.fail(new FailoverOperationError({ operation: "read" })),
      }),
    ),
  ),
);

it.effect("authorizes a locally enrolled source against the active standby lease", () => {
  const activeSourceLease = {
    ...lease,
    ownerEnvironmentId: sourceEnvironmentId,
    status: "active" as const,
  };
  const remoteGetLease = vi.fn(
    (_standbyEnvironmentId: EnvironmentId, _input: FailoverGetLeaseInput) =>
      Effect.succeed(activeSourceLease),
  );
  const remoteCheckOwnership = vi.fn(
    (_standbyEnvironmentId: EnvironmentId, _input: FailoverCheckOwnershipInput) =>
      Effect.succeed(activeSourceLease),
  );
  return Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isTrue(yield* guard.canRecover(threadId));
    assert.strictEqual(remoteGetLease.mock.calls.length, 1);
    assert.strictEqual(remoteCheckOwnership.mock.calls.length, 1);
    assert.deepEqual(remoteGetLease.mock.calls[0], [
      standbyEnvironmentId,
      { threadId, profile: "personal" },
    ]);
    assert.deepEqual(remoteCheckOwnership.mock.calls[0], [
      standbyEnvironmentId,
      { threadId, profile: "personal", environmentId: sourceEnvironmentId, generation: 2 },
    ]);
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        remoteGetLease,
        remoteCheckOwnership,
      }),
    ),
  );
});

it.effect("denies source recovery when the standby has promoted", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        remoteGetLease: () => Effect.succeed({ ...lease, status: "promoted" }),
      }),
    ),
  ),
);

it.effect("fails closed when standby ownership confirmation is unreachable", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        remoteGetLease: () =>
          Effect.succeed({
            ...lease,
            ownerEnvironmentId: sourceEnvironmentId,
            status: "active",
          }),
        remoteCheckOwnership: () => Effect.fail(new FailoverOperationError({ operation: "read" })),
      }),
    ),
  ),
);

it.effect("fails closed when an enrolled source cannot confirm lease ownership", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        remoteGetLease: () =>
          Effect.succeed({ ...lease, ownerEnvironmentId: sourceEnvironmentId, status: "active" }),
        remoteCheckOwnership: () => Effect.fail(new FailoverOperationError({ operation: "read" })),
      }),
    ),
  ),
);

it.effect("fails closed when the lease is fencing even if the source remains its owner", () =>
  Effect.gen(function* () {
    yield* seedSourceEnrollment;
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isFalse(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        environmentId: sourceEnvironmentId,
        remoteGetLease: () => Effect.succeed({ ...lease, status: "fencing" }),
      }),
    ),
  ),
);

it.effect("allows normal recovery when no local enrollment or lease exists", () =>
  Effect.gen(function* () {
    const guard = yield* FailoverRecoveryGuard.FailoverRecoveryGuard;
    assert.isTrue(yield* guard.canRecover(threadId));
  }).pipe(
    Effect.provide(
      guardLayer({
        getLease: () => Effect.fail(new FailoverLeaseError({ threadId, reason: "not_found" })),
      }),
    ),
  ),
);

it.effect("does not reconcile a thread without verified failover ownership", () => {
  const layerRecoveryBlocked = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(
      Layer.succeed(FailoverRecoveryGuard.FailoverRecoveryGuard, {
        canRecover: () => Effect.succeed(false),
      }),
    ),
    Layer.provideMerge(
      EventSink.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EventStore.layer,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
            EffectOutbox.layer,
            IdAllocator.layer,
          ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

  return Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
    const runId = RunId.make(`run:${threadId}:1`);

    yield* projections.apply({
      id: EventId.make(`event:${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:source"),
        title: "Guarded failover thread",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${runId}:created`),
      type: "run.created",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${runId}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });

    const summary = yield* recovery.recover;
    assert.strictEqual(summary.terminalizedRuns, 0);
    const after = yield* projections.getRuntimeRecoveryProjection(threadId);
    assert.strictEqual(after.runs[0]?.status, "running");
  }).pipe(Effect.provide(layerRecoveryBlocked));
});
