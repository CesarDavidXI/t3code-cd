import { FailoverLeaseError, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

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
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const profile = descriptor.profile ?? "personal";
    const environmentId = descriptor.environmentId;

    return {
      canRecover: Effect.fn("FailoverRecoveryGuard.canRecover")(function* (threadId) {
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
