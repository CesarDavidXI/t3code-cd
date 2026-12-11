import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  type AuthSessionState,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { createFailoverEnvironmentAtoms } from "./failover.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const environmentId = EnvironmentId.make("failover");
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const session = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});

describe("failover commands", () => {
  it("uses the orchestration-operate permission for every failover mutation", () => {
    const failover = createFailoverEnvironmentAtoms(runtime);
    const commands = [
      failover.enroll,
      failover.unenroll,
      failover.markFenced,
      failover.promoteStandby,
      failover.completeHandback,
    ];
    const registry = AtomRegistry.make();
    try {
      registry.set(sessions(environmentId), AsyncResult.success(session(false)));
      for (const command of commands) {
        expect(registry.get(command.permissionAtom(environmentId))).toBe(false);
      }

      registry.set(sessions(environmentId), AsyncResult.success(session(true)));
      for (const command of commands) {
        expect(registry.get(command.permissionAtom(environmentId))).toBe(true);
      }
    } finally {
      registry.dispose();
    }
  });
});
