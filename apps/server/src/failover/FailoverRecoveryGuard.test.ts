import {
  EnvironmentId,
  FailoverLeaseError,
  FailoverOperationError,
  ProjectId,
  ThreadId,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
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
        getLease: () => Effect.fail(new FailoverLeaseError({ threadId, reason: "not_found" })),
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
        getLease: () => Effect.fail(new FailoverOperationError({ operation: "read" })),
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
        getLease: () =>
          Effect.succeed({ ...lease, ownerEnvironmentId: sourceEnvironmentId, status: "active" }),
        checkOwnership: () => Effect.fail(new FailoverOperationError({ operation: "read" })),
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
        getLease: () => Effect.succeed({ ...lease, status: "fencing" }),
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
