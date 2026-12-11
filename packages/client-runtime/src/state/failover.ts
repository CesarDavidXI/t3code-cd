import {
  type EnvironmentId,
  type FailoverProfile,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createFailoverEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const getLease = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:failover:get-lease",
    tag: WS_METHODS.failoverGet,
  });
  const listLeases = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:failover:list-leases",
    tag: WS_METHODS.failoverList,
  });
  const refreshLeaseQueries = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    profile: FailoverProfile,
  ) =>
    Effect.sync(() => {
      registry.refresh(getLease({ environmentId, input: { threadId, profile } }));
      registry.refresh(listLeases({ environmentId, input: { profile } }));
    });

  return {
    getLease,
    listLeases,
    enroll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:failover:enroll",
      tag: WS_METHODS.failoverEnroll,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshLeaseQueries(registry, environmentId, input.threadId, input.sourceProfile),
    }),
    unenroll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:failover:unenroll",
      tag: WS_METHODS.failoverUnenroll,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshLeaseQueries(registry, environmentId, input.threadId, input.profile),
    }),
    markFenced: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:failover:mark-fenced",
      tag: WS_METHODS.failoverFence,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshLeaseQueries(registry, environmentId, input.threadId, input.profile),
    }),
    promoteStandby: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:failover:promote-standby",
      tag: WS_METHODS.failoverPromote,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshLeaseQueries(registry, environmentId, input.threadId, input.profile),
    }),
    completeHandback: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:failover:complete-handback",
      tag: WS_METHODS.failoverHandback,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshLeaseQueries(registry, environmentId, input.threadId, input.profile),
    }),
  };
}
