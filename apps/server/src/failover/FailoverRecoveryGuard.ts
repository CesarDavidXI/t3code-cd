import { FailoverLeaseError, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";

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
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const profile = descriptor.profile ?? "personal";
    const environmentId = descriptor.environmentId;

    return {
      canRecover: Effect.fn("FailoverRecoveryGuard.canRecover")(function* (threadId) {
        const enrollmentLookup = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM failover_source_enrollments WHERE thread_id = ${threadId}
        `.pipe(
          Effect.match({
            onFailure: (cause) => ({ kind: "unavailable" as const, cause }),
            onSuccess: (rows) => ({ kind: "found" as const, enrolled: rows.length > 0 }),
          }),
        );
        if (enrollmentLookup.kind === "unavailable") {
          yield* Effect.logWarning("Could not read local failover enrollment before recovery", {
            threadId,
            cause: enrollmentLookup.cause,
          });
          return false;
        }
        const hasSourceEnrollment = enrollmentLookup.enrolled;
        const lookup = yield* authority.getLease({ threadId, profile }).pipe(
          Effect.match({
            onFailure: (cause) =>
              isNotEnrolled(cause)
                ? { kind: "not-enrolled" as const }
                : { kind: "unavailable" as const, cause },
            onSuccess: (lease) => ({ kind: "found" as const, lease }),
          }),
        );
        if (lookup.kind === "not-enrolled") return !hasSourceEnrollment;
        if (lookup.kind === "unavailable") {
          yield* Effect.logWarning("Could not verify failover ownership before recovery", {
            threadId,
            cause: lookup.cause,
          });
          return false;
        }
        const { lease } = lookup;
        if (lease.status === "unenrolled") return !hasSourceEnrollment;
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
