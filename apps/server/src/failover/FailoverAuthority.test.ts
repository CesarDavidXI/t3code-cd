import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";

const source = EnvironmentId.make("failover-source");
const standby = EnvironmentId.make("failover-standby");
const enrollmentInput = (threadId: ThreadId) =>
  ({
    threadId,
    sourceEnvironmentId: source,
    standbyEnvironmentId: standby,
    sourceProjectId: ProjectId.make("project:source"),
    targetProjectId: ProjectId.make("project:target"),
    sourceProfile: "personal",
    standbyProfile: "personal",
  }) as const;

const layer = (environmentId = standby, profile = "personal") =>
  FailoverAuthority.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        T3CODE_PROFILE: profile === "work" ? "work" : undefined,
      }),
    ),
  );

it.layer(layer())("FailoverAuthority", (it) => {
  it.effect("enrolls a lease and only its owner can renew it", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:renew");
      const enrolled = yield* authority.enroll({
        ...enrollmentInput(threadId),
        leaseDurationMs: 60_000,
      });

      expect(enrolled.ownerEnvironmentId).toBe(source);
      expect(enrolled.generation).toBe(1);
      expect(enrolled.status).toBe("active");
      expect((yield* authority.listLeases({ profile: "personal" })).length).toBe(1);
      expect((yield* authority.getLease({ threadId, profile: "personal" })).threadId).toBe(
        threadId,
      );

      const profileError = yield* Effect.flip(
        authority.renewLease({
          threadId,
          profile: "work",
          environmentId: source,
          generation: enrolled.generation,
          leaseDurationMs: 60_000,
        }),
      );
      expect(profileError._tag).toBe("FailoverProfileMismatchError");

      const error = yield* Effect.flip(
        authority.renewLease({
          threadId,
          profile: "personal",
          environmentId: standby,
          generation: enrolled.generation,
          leaseDurationMs: 60_000,
        }),
      );
      expect(error._tag).toBe("FailoverLeaseError");

      const renewed = yield* authority.renewLease({
        threadId,
        profile: "personal",
        environmentId: source,
        generation: enrolled.generation,
        leaseDurationMs: 120_000,
        lastSnapshotHash: "snapshot-hash-1",
      });
      expect(renewed.leaseExpiresAt).not.toBe(enrolled.leaseExpiresAt);
      expect(renewed.lastSnapshotHash).toBe("snapshot-hash-1");

      const renewedWithoutSnapshot = yield* authority.renewLease({
        threadId,
        profile: "personal",
        environmentId: source,
        generation: enrolled.generation,
        leaseDurationMs: 120_000,
      });
      expect(renewedWithoutSnapshot.lastSnapshotHash).toBe("snapshot-hash-1");
    }),
  );

  it.effect("rejects cross-profile enrollments and lease operations", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:profile");
      const error = yield* Effect.flip(
        authority.enroll({
          ...enrollmentInput(threadId),
          standbyProfile: "work",
          leaseDurationMs: 60_000,
        }),
      );
      expect(error._tag).toBe("FailoverProfileMismatchError");
    }),
  );

  it.effect("does not promote before fencing, then promotes after fencing and expiry", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:promotion");
      const enrolled = yield* authority.enroll({
        ...enrollmentInput(threadId),
        leaseDurationMs: 60_000,
      });
      const beforeFence = yield* Effect.flip(
        authority.promoteStandby({
          threadId,
          profile: "personal",
          generation: enrolled.generation,
        }),
      );
      expect(beforeFence._tag).toBe("FailoverFenceRequiredError");

      yield* authority.markFenced({
        threadId,
        profile: "personal",
        sourceEnvironmentId: source,
        generation: enrolled.generation,
      });
      const beforeExpiry = yield* Effect.flip(
        authority.promoteStandby({
          threadId,
          profile: "personal",
          generation: enrolled.generation,
        }),
      );
      expect(beforeExpiry._tag).toBe("FailoverLeaseError");

      yield* TestClock.adjust("61 seconds");
      const promoted = yield* authority.promoteStandby({
        threadId,
        profile: "personal",
        generation: enrolled.generation,
      });
      expect(promoted.ownerEnvironmentId).toBe(standby);
      expect(promoted.generation).toBe(2);
      expect(promoted.status).toBe("promoted");

      const ownedByStandby = yield* authority.checkOwnership({
        threadId,
        profile: "personal",
        environmentId: standby,
        generation: 2,
      });
      expect(ownedByStandby.ownerEnvironmentId).toBe(standby);
      expect(ownedByStandby.status).toBe("promoted");
    }),
  );

  it.effect("rejects a stale source generation after standby promotion", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:stale");
      yield* authority.enroll({ ...enrollmentInput(threadId), leaseDurationMs: 60_000 });
      yield* authority.markFenced({
        threadId,
        profile: "personal",
        sourceEnvironmentId: source,
        generation: 1,
      });
      yield* TestClock.adjust("61 seconds");
      yield* authority.promoteStandby({ threadId, profile: "personal", generation: 1 });

      const error = yield* Effect.flip(
        authority.checkOwnership({
          threadId,
          profile: "personal",
          environmentId: source,
          generation: 1,
        }),
      );
      expect(error._tag).toBe("FailoverGenerationConflictError");
    }),
  );

  it.effect("hands ownership back to the source with a newer generation", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:handback");
      yield* authority.enroll({ ...enrollmentInput(threadId), leaseDurationMs: 60_000 });
      yield* authority.markFenced({
        threadId,
        profile: "personal",
        sourceEnvironmentId: source,
        generation: 1,
      });
      yield* TestClock.adjust("61 seconds");
      yield* authority.promoteStandby({ threadId, profile: "personal", generation: 1 });

      const handedBack = yield* authority.completeHandback({
        threadId,
        profile: "personal",
        generation: 2,
        leaseDurationMs: 60_000,
      });
      expect(handedBack.ownerEnvironmentId).toBe(source);
      expect(handedBack.generation).toBe(3);
      expect(handedBack.status).toBe("active");

      const current = yield* authority.checkOwnership({
        threadId,
        profile: "personal",
        environmentId: source,
        generation: 3,
      });
      expect(current.ownerEnvironmentId).toBe(source);
    }),
  );

  it.effect("unenrolls only the matching generation", () =>
    Effect.gen(function* () {
      const authority = yield* FailoverAuthority.FailoverAuthority;
      const threadId = ThreadId.make("thread:failover:unenroll");
      yield* authority.enroll({ ...enrollmentInput(threadId), leaseDurationMs: 60_000 });
      yield* authority.unenroll({
        threadId,
        profile: "personal",
        environmentId: source,
        generation: 1,
      });
      const current = yield* authority.getLease({ threadId, profile: "personal" });
      expect(current.status).toBe("unenrolled");
    }),
  );
});
