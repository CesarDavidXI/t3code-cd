import {
  FailoverFenceRequiredError,
  FailoverLeaseStatus,
  FailoverGenerationConflictError,
  FailoverOperationError,
  FailoverLeaseError,
  FailoverProfileMismatchError,
  type FailoverCheckOwnershipInput,
  type FailoverEnrollInput,
  type FailoverFenceInput,
  type FailoverGetLeaseInput,
  type FailoverHandbackInput,
  type FailoverLeaseRenewInput,
  type FailoverListLeasesInput,
  type FailoverProfile,
  type FailoverPromoteInput,
  type FailoverThreadLease,
  type FailoverUnenrollInput,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWorkProfileEnvironment } from "@t3tools/shared/otelEnvironment";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

type FailoverFailure =
  | FailoverLeaseError
  | FailoverProfileMismatchError
  | FailoverFenceRequiredError
  | FailoverGenerationConflictError
  | FailoverOperationError
  | SqlError.SqlError;

interface LeaseRow {
  readonly thread_id: string;
  readonly profile: FailoverProfile;
  readonly source_environment_id: string;
  readonly standby_environment_id: string;
  readonly owner_environment_id: string;
  readonly source_project_id: string;
  readonly target_project_id: string;
  readonly generation: number;
  readonly status: FailoverThreadLease["status"];
  readonly lease_expires_at: string;
  readonly fenced_at: string | null;
  readonly last_snapshot_hash: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeLeaseStatus = Schema.decodeSync(FailoverLeaseStatus);

const toLease = (row: LeaseRow): FailoverThreadLease => ({
  threadId: ThreadId.make(row.thread_id),
  profile: row.profile,
  sourceEnvironmentId: EnvironmentId.make(row.source_environment_id),
  standbyEnvironmentId: EnvironmentId.make(row.standby_environment_id),
  ownerEnvironmentId: EnvironmentId.make(row.owner_environment_id),
  sourceProjectId: ProjectId.make(row.source_project_id),
  targetProjectId: ProjectId.make(row.target_project_id),
  generation: row.generation,
  status: decodeLeaseStatus(row.status),
  leaseExpiresAt: DateTime.makeUnsafe(row.lease_expires_at),
  fencedAt: row.fenced_at === null ? null : DateTime.makeUnsafe(row.fenced_at),
  lastSnapshotHash: row.last_snapshot_hash,
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

interface FailoverAuthorityApi {
  readonly enroll: (
    input: FailoverEnrollInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly unenroll: (
    input: FailoverUnenrollInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly getLease: (
    input: FailoverGetLeaseInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly listLeases: (
    input: FailoverListLeasesInput,
  ) => Effect.Effect<ReadonlyArray<FailoverThreadLease>, FailoverFailure>;
  readonly renewLease: (
    input: FailoverLeaseRenewInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly checkOwnership: (
    input: FailoverCheckOwnershipInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly markFenced: (
    input: FailoverFenceInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly promoteStandby: (
    input: FailoverPromoteInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
  readonly completeHandback: (
    input: FailoverHandbackInput,
  ) => Effect.Effect<FailoverThreadLease, FailoverFailure>;
}

const unavailable = (operation: "read" | "write") =>
  Effect.fail(new FailoverOperationError({ operation }));

export class FailoverAuthority extends Context.Reference<FailoverAuthorityApi>(
  "t3/failover/FailoverAuthority",
  {
    defaultValue: () => ({
      enroll: () => unavailable("write"),
      unenroll: () => unavailable("write"),
      getLease: () => unavailable("read"),
      listLeases: () => unavailable("read"),
      renewLease: () => unavailable("write"),
      checkOwnership: () => unavailable("read"),
      markFenced: () => unavailable("write"),
      promoteStandby: () => unavailable("write"),
      completeHandback: () => unavailable("write"),
    }),
  },
) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const localEnvironmentId = yield* environmentIdentity.getEnvironmentId;
  const environment = yield* HostProcess.Environment;
  const localProfile: FailoverProfile = isWorkProfileEnvironment(environment) ? "work" : "personal";

  const requireProfile = (profile: FailoverProfile) =>
    profile === localProfile
      ? Effect.void
      : Effect.fail(
          new FailoverProfileMismatchError({
            expectedProfile: localProfile,
            actualProfile: profile,
          }),
        );

  const readRow = (threadId: ThreadId) =>
    sql<LeaseRow>`
      SELECT * FROM failover_thread_leases WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]));

  const readRequired = Effect.fn("FailoverAuthority.readRequired")(function* (
    threadId: ThreadId,
    profile: FailoverProfile,
  ) {
    const row = yield* readRow(threadId);
    if (row === undefined) {
      return yield* new FailoverLeaseError({ threadId, reason: "not_found" });
    }
    if (row.profile !== profile) {
      return yield* new FailoverProfileMismatchError({
        expectedProfile: localProfile,
        actualProfile: row.profile,
      });
    }
    return row;
  });

  const requireGeneration = (row: LeaseRow, generation: number) =>
    row.generation === generation
      ? Effect.void
      : Effect.fail(
          new FailoverGenerationConflictError({
            threadId: ThreadId.make(row.thread_id),
            expectedGeneration: generation,
            currentGeneration: row.generation,
          }),
        );

  const currentTime = Effect.map(DateTime.now, (now) => ({
    now,
    nowIso: DateTime.formatIso(now),
  }));
  const isExpired = (row: LeaseRow, now: DateTime.Utc) =>
    DateTime.toEpochMillis(DateTime.makeUnsafe(row.lease_expires_at)) <=
    DateTime.toEpochMillis(now);

  const requireOwner = (row: LeaseRow, environmentId: EnvironmentId) =>
    row.owner_environment_id === environmentId
      ? Effect.void
      : Effect.fail(
          new FailoverLeaseError({
            threadId: ThreadId.make(row.thread_id),
            reason: "not_owner",
          }),
        );

  const getLease: FailoverAuthorityApi["getLease"] = Effect.fn("FailoverAuthority.getLease")(
    function* (input) {
      yield* requireProfile(input.profile);
      return toLease(yield* readRequired(input.threadId, input.profile));
    },
  );

  const listLeases: FailoverAuthorityApi["listLeases"] = Effect.fn("FailoverAuthority.listLeases")(
    function* (input) {
      yield* requireProfile(input.profile);
      const rows = yield* sql<LeaseRow>`
      SELECT * FROM failover_thread_leases WHERE profile = ${input.profile}
      ORDER BY created_at, thread_id
    `;
      return rows.map(toLease);
    },
  );

  const enroll: FailoverAuthorityApi["enroll"] = Effect.fn("FailoverAuthority.enroll")(
    function* (input) {
      yield* requireProfile(input.sourceProfile);
      yield* requireProfile(input.standbyProfile);
      if (input.sourceProfile !== input.standbyProfile) {
        return yield* new FailoverProfileMismatchError({
          expectedProfile: input.sourceProfile,
          actualProfile: input.standbyProfile,
        });
      }
      if (input.sourceEnvironmentId === input.standbyEnvironmentId) {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_environment",
        });
      }
      if (input.standbyEnvironmentId !== localEnvironmentId) {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_environment",
        });
      }

      const { now, nowIso } = yield* currentTime;
      const leaseExpiresAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.leaseDurationMs),
      );
      const [row] = yield* sql<LeaseRow>`
      INSERT INTO failover_thread_leases (
        thread_id, profile, source_environment_id, standby_environment_id,
        owner_environment_id, source_project_id, target_project_id, generation,
        status, lease_expires_at, fenced_at, last_snapshot_hash, created_at, updated_at
      ) VALUES (
        ${input.threadId}, ${input.sourceProfile}, ${input.sourceEnvironmentId},
        ${input.standbyEnvironmentId}, ${input.sourceEnvironmentId}, ${input.sourceProjectId},
        ${input.targetProjectId}, 1, 'active', ${leaseExpiresAt}, NULL, NULL, ${nowIso}, ${nowIso}
      ) ON CONFLICT(thread_id) DO NOTHING
      RETURNING *
    `;
      if (row === undefined) {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "already_enrolled",
        });
      }
      return toLease(row);
    },
  );

  const renewLease: FailoverAuthorityApi["renewLease"] = Effect.fn("FailoverAuthority.renewLease")(
    function* (input) {
      yield* requireProfile(input.profile);
      const row = yield* readRequired(input.threadId, input.profile);
      yield* requireGeneration(row, input.generation);
      yield* requireOwner(row, input.environmentId);
      if (row.status !== "active" && row.status !== "promoted") {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_status",
        });
      }
      const { now, nowIso } = yield* currentTime;
      if (row.status === "active" && isExpired(row, now)) {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "lease_expired",
        });
      }
      const expiresAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.leaseDurationMs),
      );
      const lastSnapshotHash = input.lastSnapshotHash ?? row.last_snapshot_hash;
      const [renewed] = yield* sql<LeaseRow>`
      UPDATE failover_thread_leases
      SET lease_expires_at = ${expiresAt}, last_snapshot_hash = ${lastSnapshotHash},
          updated_at = ${nowIso}
      WHERE thread_id = ${input.threadId} AND profile = ${input.profile}
        AND generation = ${input.generation} AND owner_environment_id = ${input.environmentId}
        AND ((status = 'active' AND lease_expires_at > ${nowIso}) OR status = 'promoted')
      RETURNING *
    `;
      if (renewed === undefined) {
        const current = yield* readRequired(input.threadId, input.profile);
        yield* requireGeneration(current, input.generation);
        yield* requireOwner(current, input.environmentId);
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "lease_expired",
        });
      }
      return toLease(renewed);
    },
  );

  const checkOwnership: FailoverAuthorityApi["checkOwnership"] = Effect.fn(
    "FailoverAuthority.checkOwnership",
  )(function* (input) {
    yield* requireProfile(input.profile);
    const row = yield* readRequired(input.threadId, input.profile);
    yield* requireGeneration(row, input.generation);
    yield* requireOwner(row, input.environmentId);
    if (row.status !== "active" && row.status !== "promoted") {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "invalid_status",
      });
    }
    const { now } = yield* currentTime;
    if (row.status === "active" && isExpired(row, now)) {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "lease_expired",
      });
    }
    return toLease(row);
  });

  const markFenced: FailoverAuthorityApi["markFenced"] = Effect.fn("FailoverAuthority.markFenced")(
    function* (input) {
      yield* requireProfile(input.profile);
      const row = yield* readRequired(input.threadId, input.profile);
      yield* requireGeneration(row, input.generation);
      yield* requireOwner(row, input.sourceEnvironmentId);
      if (input.sourceEnvironmentId !== row.source_environment_id) {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_environment",
        });
      }
      if (row.status !== "active" && row.status !== "fencing") {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_status",
        });
      }
      const { nowIso } = yield* currentTime;
      const [fenced] = yield* sql<LeaseRow>`
      UPDATE failover_thread_leases
      SET status = 'fencing', fenced_at = ${nowIso},
          lease_expires_at = CASE WHEN ${input.yielded === true} THEN ${nowIso} ELSE lease_expires_at END,
          updated_at = ${nowIso}
      WHERE thread_id = ${input.threadId} AND profile = ${input.profile}
        AND generation = ${input.generation} AND owner_environment_id = ${input.sourceEnvironmentId}
        AND status IN ('active', 'fencing')
      RETURNING *
    `;
      if (fenced === undefined) {
        const current = yield* readRequired(input.threadId, input.profile);
        yield* requireGeneration(current, input.generation);
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_status",
        });
      }
      return toLease(fenced);
    },
  );

  const promoteStandby: FailoverAuthorityApi["promoteStandby"] = Effect.fn(
    "FailoverAuthority.promoteStandby",
  )(function* (input) {
    yield* requireProfile(input.profile);
    const row = yield* readRequired(input.threadId, input.profile);
    yield* requireGeneration(row, input.generation);
    if (localEnvironmentId !== row.standby_environment_id) {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "invalid_environment",
      });
    }
    if (row.fenced_at === null) {
      return yield* new FailoverFenceRequiredError({ threadId: input.threadId });
    }
    const { now, nowIso } = yield* currentTime;
    if (!isExpired(row, now)) {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "lease_not_expired",
      });
    }
    const [promoted] = yield* sql<LeaseRow>`
      UPDATE failover_thread_leases
      SET owner_environment_id = ${row.standby_environment_id},
          generation = generation + 1, status = 'promoted', updated_at = ${nowIso}
      WHERE thread_id = ${input.threadId} AND profile = ${input.profile}
        AND generation = ${input.generation} AND status = 'fencing'
        AND fenced_at IS NOT NULL AND lease_expires_at <= ${nowIso}
      RETURNING *
    `;
    if (promoted === undefined) {
      const current = yield* readRequired(input.threadId, input.profile);
      yield* requireGeneration(current, input.generation);
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "lease_not_expired",
      });
    }
    return toLease(promoted);
  });

  const completeHandback: FailoverAuthorityApi["completeHandback"] = Effect.fn(
    "FailoverAuthority.completeHandback",
  )(function* (input) {
    yield* requireProfile(input.profile);
    const row = yield* readRequired(input.threadId, input.profile);
    yield* requireGeneration(row, input.generation);
    if (localEnvironmentId !== row.standby_environment_id) {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "invalid_environment",
      });
    }
    yield* requireOwner(row, EnvironmentId.make(row.standby_environment_id));
    if (row.status !== "promoted") {
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "invalid_status",
      });
    }
    const { now, nowIso } = yield* currentTime;
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.leaseDurationMs),
    );
    const snapshotHash = input.lastSnapshotHash ?? row.last_snapshot_hash;
    const [handedBack] = yield* sql<LeaseRow>`
      UPDATE failover_thread_leases
      SET owner_environment_id = ${row.source_environment_id},
          generation = generation + 1, status = 'active',
          lease_expires_at = ${expiresAt}, fenced_at = NULL,
          last_snapshot_hash = ${snapshotHash}, updated_at = ${nowIso}
      WHERE thread_id = ${input.threadId} AND profile = ${input.profile}
        AND generation = ${input.generation} AND owner_environment_id = ${row.standby_environment_id}
        AND status = 'promoted'
      RETURNING *
    `;
    if (handedBack === undefined) {
      const current = yield* readRequired(input.threadId, input.profile);
      yield* requireGeneration(current, input.generation);
      return yield* new FailoverLeaseError({
        threadId: input.threadId,
        reason: "invalid_status",
      });
    }
    return toLease(handedBack);
  });

  const unenroll: FailoverAuthorityApi["unenroll"] = Effect.fn("FailoverAuthority.unenroll")(
    function* (input) {
      yield* requireProfile(input.profile);
      const row = yield* readRequired(input.threadId, input.profile);
      yield* requireGeneration(row, input.generation);
      yield* requireOwner(row, input.environmentId);
      if (row.status === "unenrolled") {
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "invalid_status",
        });
      }
      const { nowIso } = yield* currentTime;
      const [unenrolled] = yield* sql<LeaseRow>`
      UPDATE failover_thread_leases
      SET generation = generation + 1, status = 'unenrolled',
          lease_expires_at = ${nowIso}, updated_at = ${nowIso}
      WHERE thread_id = ${input.threadId} AND profile = ${input.profile}
        AND generation = ${input.generation} AND owner_environment_id = ${input.environmentId}
      RETURNING *
    `;
      if (unenrolled === undefined) {
        const current = yield* readRequired(input.threadId, input.profile);
        yield* requireGeneration(current, input.generation);
        return yield* new FailoverLeaseError({
          threadId: input.threadId,
          reason: "not_owner",
        });
      }
      return toLease(unenrolled);
    },
  );

  return {
    enroll,
    unenroll,
    getLease,
    listLeases,
    renewLease,
    checkOwnership,
    markFenced,
    promoteStandby,
    completeHandback,
  };
});

export const layer = Layer.effect(FailoverAuthority, make);
