import {
  EnvironmentId,
  FailoverFenceRequiredError,
  FailoverGenerationConflictError,
  FailoverLeaseError,
  FailoverOperationError,
  FailoverProfileMismatchError,
  ProjectId,
  ThreadId,
  type FailoverProfile,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";

export interface FailoverSourceEnrollment {
  readonly threadId: ThreadId;
  readonly profile: FailoverProfile;
  readonly standbyEnvironmentId: EnvironmentId;
  readonly sourceProjectId: ProjectId;
  readonly targetProjectId: ProjectId;
  readonly lastKnownGeneration: number;
  readonly enrolledAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}

export type RecordFailoverSourceEnrollmentInput = Pick<
  FailoverSourceEnrollment,
  | "threadId"
  | "profile"
  | "standbyEnvironmentId"
  | "sourceProjectId"
  | "targetProjectId"
  | "lastKnownGeneration"
>;

interface SourceEnrollmentRow {
  readonly thread_id: string;
  readonly profile: FailoverProfile;
  readonly standby_environment_id: string;
  readonly source_project_id: string;
  readonly target_project_id: string;
  readonly last_known_generation: number;
  readonly enrolled_at: string;
  readonly updated_at: string;
}

type FailoverCoordinatorFailure =
  | FailoverLeaseError
  | FailoverProfileMismatchError
  | FailoverFenceRequiredError
  | FailoverGenerationConflictError
  | FailoverOperationError
  | FailoverSnapshotSync.FailoverSnapshotSyncError
  | SqlError.SqlError;

const decodeProfile = Schema.decodeSync(Schema.Literals(["personal", "work"]));

const toSourceEnrollment = (row: SourceEnrollmentRow): FailoverSourceEnrollment => ({
  threadId: ThreadId.make(row.thread_id),
  profile: decodeProfile(row.profile),
  standbyEnvironmentId: EnvironmentId.make(row.standby_environment_id),
  sourceProjectId: ProjectId.make(row.source_project_id),
  targetProjectId: ProjectId.make(row.target_project_id),
  lastKnownGeneration: row.last_known_generation,
  enrolledAt: DateTime.makeUnsafe(row.enrolled_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

export class FailoverCoordinator extends Context.Service<
  FailoverCoordinator,
  {
    readonly recordSourceEnrollment: (
      input: RecordFailoverSourceEnrollmentInput,
    ) => Effect.Effect<FailoverSourceEnrollment, FailoverOperationError | SqlError.SqlError>;
    readonly clearSourceEnrollment: (threadId: ThreadId) => Effect.Effect<void, SqlError.SqlError>;
    readonly getSourceEnrollment: (
      threadId: ThreadId,
    ) => Effect.Effect<FailoverSourceEnrollment | null, SqlError.SqlError>;
    readonly prepareStandbyPromotion: (input: {
      readonly threadId: ThreadId;
      readonly profile: FailoverProfile;
      readonly generation: number;
      readonly targetRepoPath: string;
    }) => Effect.Effect<
      {
        readonly lease: FailoverThreadLease;
        readonly worktreePath: string;
        readonly continuationCommandId: string;
        readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
      },
      FailoverCoordinatorFailure
    >;
    readonly executeHandback: (input: {
      readonly threadId: ThreadId;
      readonly profile: FailoverProfile;
      readonly generation: number;
      readonly leaseDurationMs: number;
      readonly standbyRepoPath: string;
      readonly sourceRunId: string;
      readonly messages: ReadonlyArray<Schema.Json>;
      readonly capturedAt: string;
    }) => Effect.Effect<
      {
        readonly lease: FailoverThreadLease;
        readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
        readonly bundle: Uint8Array | null;
      },
      FailoverCoordinatorFailure
    >;
  }
>()("t3/failover/FailoverCoordinator") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const authority = yield* FailoverAuthority.FailoverAuthority;
  const snapshotSync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const recordSourceEnrollment = Effect.fn("FailoverCoordinator.recordSourceEnrollment")(function* (
    input: RecordFailoverSourceEnrollmentInput,
  ) {
    const { nowIso } = yield* Effect.map(DateTime.now, (now) => ({
      nowIso: DateTime.formatIso(now),
    }));
    const [row] = yield* sql<SourceEnrollmentRow>`
        INSERT INTO failover_source_enrollments (
          thread_id, profile, standby_environment_id, source_project_id, target_project_id,
          last_known_generation, enrolled_at, updated_at
        ) VALUES (
          ${input.threadId}, ${input.profile}, ${input.standbyEnvironmentId},
          ${input.sourceProjectId}, ${input.targetProjectId}, ${input.lastKnownGeneration},
          ${nowIso}, ${nowIso}
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          profile = excluded.profile,
          standby_environment_id = excluded.standby_environment_id,
          source_project_id = excluded.source_project_id,
          target_project_id = excluded.target_project_id,
          last_known_generation = excluded.last_known_generation,
          updated_at = excluded.updated_at
        RETURNING *
      `;
    if (row === undefined) {
      return yield* new FailoverOperationError({ operation: "write" });
    }
    return toSourceEnrollment(row);
  });

  const clearSourceEnrollment = Effect.fn("FailoverCoordinator.clearSourceEnrollment")(function* (
    threadId: ThreadId,
  ) {
    yield* sql`DELETE FROM failover_source_enrollments WHERE thread_id = ${threadId}`;
  });

  const getSourceEnrollment = Effect.fn("FailoverCoordinator.getSourceEnrollment")(function* (
    threadId: ThreadId,
  ) {
    const [row] = yield* sql<SourceEnrollmentRow>`
        SELECT * FROM failover_source_enrollments WHERE thread_id = ${threadId}
      `;
    return row === undefined ? null : toSourceEnrollment(row);
  });

  const prepareStandbyPromotion = Effect.fn("FailoverCoordinator.prepareStandbyPromotion")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly profile: FailoverProfile;
      readonly generation: number;
      readonly targetRepoPath: string;
    }) {
      const snapshot = yield* snapshotSync.getSnapshot({
        stateDir,
        threadId: input.threadId,
      });
      if (snapshot.generation !== input.generation) {
        return yield* new FailoverSnapshotSync.FailoverSnapshotSyncError({
          operation: "prepare-promotion",
          cause: new Error("The latest failover snapshot does not match the lease generation."),
        });
      }
      const lease = yield* authority.promoteStandby({
        threadId: input.threadId,
        profile: input.profile,
        generation: input.generation,
      });
      const worktreePath = yield* snapshotSync.restoreStandbyWorktree({
        targetRepoPath: input.targetRepoPath,
        threadId: input.threadId,
        generation: lease.generation,
      });
      return {
        lease,
        worktreePath,
        continuationCommandId: FailoverSnapshotSync.deriveFailoverContinuationCommandId(
          snapshot.sourceRunId,
          lease.generation,
        ),
        snapshot,
      };
    },
  );

  const executeHandback = Effect.fn("FailoverCoordinator.executeHandback")(function* (input: {
    readonly threadId: ThreadId;
    readonly profile: FailoverProfile;
    readonly generation: number;
    readonly leaseDurationMs: number;
    readonly standbyRepoPath: string;
    readonly sourceRunId: string;
    readonly messages: ReadonlyArray<Schema.Json>;
    readonly capturedAt: string;
  }) {
    const lease = yield* authority.getLease({
      threadId: input.threadId,
      profile: input.profile,
    });
    yield* authority.checkOwnership({
      threadId: input.threadId,
      profile: input.profile,
      environmentId: lease.standbyEnvironmentId,
      generation: input.generation,
    });
    const exported = yield* snapshotSync.exportSnapshot({
      sourceRepoPath: input.standbyRepoPath,
      threadId: input.threadId,
      generation: input.generation,
      sourceRunId: input.sourceRunId,
      messages: input.messages,
      ...(lease.lastSnapshotHash === null ? {} : { previousSnapshotHash: lease.lastSnapshotHash }),
      capturedAt: input.capturedAt,
    });
    const updatedLease = yield* authority.completeHandback({
      threadId: input.threadId,
      profile: input.profile,
      generation: input.generation,
      leaseDurationMs: input.leaseDurationMs,
      lastSnapshotHash: exported.snapshot.snapshotHash,
    });
    return { lease: updatedLease, snapshot: exported.snapshot, bundle: exported.bundle };
  });

  return FailoverCoordinator.of({
    recordSourceEnrollment,
    clearSourceEnrollment,
    getSourceEnrollment,
    prepareStandbyPromotion,
    executeHandback,
  });
});

export const layer = Layer.effect(FailoverCoordinator, make);
