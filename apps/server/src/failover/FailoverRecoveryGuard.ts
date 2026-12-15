import {
  EnvironmentId,
  FailoverLeaseError,
  ThreadId,
  type FailoverProfile,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverPeerClient from "./FailoverPeerClient.ts";

export class FailoverRecoveryGuard extends Context.Reference<{
  readonly canRecover: (threadId: ThreadId) => Effect.Effect<boolean>;
}>("t3/failover/FailoverRecoveryGuard", {
  defaultValue: () => ({ canRecover: () => Effect.succeed(true) }),
}) {}

const isFailoverLeaseError = Schema.is(FailoverLeaseError);
const isNotEnrolled = (cause: unknown) =>
  isFailoverLeaseError(cause) && cause.reason === "not_found";

export const layer = Layer.effect(
  FailoverRecoveryGuard,
  Effect.gen(function* () {
    const authority = yield* FailoverAuthority.FailoverAuthority;
    const peerClient = yield* FailoverPeerClient.FailoverPeerClient;
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const profile = descriptor.profile ?? "personal";
    const environmentId = descriptor.environmentId;

    return {
      canRecover: Effect.fn("FailoverRecoveryGuard.canRecover")(function* (threadId) {
        const enrollmentLookup = yield* sql<{
          readonly profile: FailoverProfile;
          readonly standby_environment_id: string;
        }>`
          SELECT profile, standby_environment_id
          FROM failover_source_enrollments WHERE thread_id = ${threadId}
        `.pipe(
          Effect.match({
            onFailure: (cause) => ({ kind: "unavailable" as const, cause }),
            onSuccess: (rows) => ({ kind: "found" as const, enrollment: rows[0] }),
          }),
        );
        if (enrollmentLookup.kind === "unavailable") {
          yield* Effect.logWarning("Could not read local failover enrollment before recovery", {
            threadId,
            cause: enrollmentLookup.cause,
          });
          return false;
        }
        const enrollment =
          enrollmentLookup.kind === "found" ? enrollmentLookup.enrollment : undefined;
        if (enrollment !== undefined) {
          const standbyEnvironmentId = EnvironmentId.make(enrollment.standby_environment_id);
          const remoteLookup = yield* peerClient
            .getStatus(standbyEnvironmentId, { threadId, profile: enrollment.profile })
            .pipe(
              Effect.match({
                onFailure: (cause) => ({ kind: "unavailable" as const, cause }),
                onSuccess: (lease) => ({ kind: "found" as const, lease }),
              }),
            );
          if (remoteLookup.kind === "unavailable") {
            yield* Effect.logWarning("Could not verify standby failover lease before recovery", {
              threadId,
              cause: remoteLookup.cause,
            });
            return false;
          }
          const { lease } = remoteLookup;
          if (lease.status !== "active" || lease.ownerEnvironmentId !== environmentId) {
            return false;
          }
          return yield* peerClient
            .checkOwnership(standbyEnvironmentId, {
              threadId,
              profile: enrollment.profile,
              environmentId,
              generation: lease.generation,
            })
            .pipe(
              Effect.map(
                (ownedLease) =>
                  ownedLease.status === "active" &&
                  ownedLease.ownerEnvironmentId === environmentId &&
                  ownedLease.generation === lease.generation,
              ),
              Effect.catch((cause) =>
                Effect.logWarning("Standby lease does not authorize startup recovery", {
                  threadId,
                  generation: lease.generation,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
        }

        const lookup = yield* authority.getLease({ threadId, profile }).pipe(
          Effect.match({
            onFailure: (cause) =>
              isNotEnrolled(cause)
                ? { kind: "not-enrolled" as const }
                : { kind: "unavailable" as const, cause },
            onSuccess: (lease) => ({ kind: "found" as const, lease }),
          }),
        );
        if (lookup.kind === "not-enrolled") return true;
        if (lookup.kind === "unavailable") {
          yield* Effect.logWarning("Could not verify failover ownership before recovery", {
            threadId,
            cause: lookup.cause,
          });
          return false;
        }
        const { lease } = lookup;
        if (lease.status === "unenrolled") return true;
        if (lease.status !== "active" && lease.status !== "promoted") return false;
        if (lease.ownerEnvironmentId !== environmentId) return false;
        return yield* authority
          .checkOwnership({
            threadId,
            profile,
            environmentId,
            generation: lease.generation,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("Failover lease does not authorize startup recovery", {
                threadId,
                generation: lease.generation,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
      }),
    };
  }),
);
