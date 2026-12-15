import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type AuthSessionState,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createFailoverEnvironmentAtoms } from "./failover.ts";
import { runAtomCommand } from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const environmentId = EnvironmentId.make("failover");
const standbyEnvironmentId = EnvironmentId.make("standby");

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

const makeTarget = (id: EnvironmentId) =>
  new PrimaryConnectionTarget({
    environmentId: id,
    label: `Environment ${id}`,
    httpBaseUrl: `https://${id}.example.test`,
    wsBaseUrl: `wss://${id}.example.test`,
  });

const makePrepared = (id: EnvironmentId): PreparedConnection => {
  const target = makeTarget(id);
  return {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: `${target.wsBaseUrl}/ws`,
    httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
    target,
  };
};

const makeHarness = Effect.fn("FailoverAtomsTest.makeHarness")(function* (
  getSession: (id: EnvironmentId) => AuthSessionState,
) {
  const rpcClient = {
    [WS_METHODS.failoverEnroll]: () => Effect.succeed({}),
    [WS_METHODS.failoverUnenroll]: () => Effect.succeed({}),
    [WS_METHODS.failoverFence]: () => Effect.succeed({}),
    [WS_METHODS.failoverPromote]: () => Effect.succeed({}),
    [WS_METHODS.failoverHandback]: () => Effect.succeed({}),
  } as unknown as RpcSession["client"];
  const rpcSession = { client: rpcClient, closed: Effect.never } as unknown as RpcSession;

  const makeSupervisor = (id: EnvironmentId) =>
    Effect.gen(function* () {
      return EnvironmentSupervisor.of({
        target: makeTarget(id),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(rpcSession)),
        prepared: yield* SubscriptionRef.make(Option.some(makePrepared(id))),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
        checkHttpOrigin: Effect.void,
      } satisfies EnvironmentSupervisor["Service"]);
    });

  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>([
    [environmentId, yield* makeSupervisor(environmentId)],
    [standbyEnvironmentId, yield* makeSupervisor(standbyEnvironmentId)],
  ]);

  const supervisorFor = (id: EnvironmentId) =>
    supervisors.get(id) ?? supervisors.get(environmentId)!;

  const followStream: EnvironmentRegistry["Service"]["followStream"] = (id, stream) =>
    Stream.provideService(stream, EnvironmentSupervisor, supervisorFor(id));
  const run: EnvironmentRegistry["Service"]["run"] = (id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor, supervisorFor(id));

  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry,
        EnvironmentRegistry.of({
          followStream,
          run,
        } as unknown as EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const id = url.includes(`https://${standbyEnvironmentId}.example.test`)
          ? standbyEnvironmentId
          : environmentId;
        return new Response(JSON.stringify(getSession(id)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
    Effect.sync(() => reg.dispose()),
  );
  const sessionAtoms = createEnvironmentSessionAtoms(runtime);
  const waitForSession = (id: EnvironmentId, expectedAllowed: boolean) =>
    Effect.gen(function* () {
      const atom = sessionAtoms.sessionStateAtom(id);
      const settled = yield* Queue.unbounded<AuthSessionState>();
      const unmount = registry.subscribe(
        atom,
        (result) => {
          if (
            AsyncResult.isSuccess(result) &&
            (result.value.scopes?.includes(AuthOrchestrationOperateScope) ?? false) ===
              expectedAllowed
          ) {
            Queue.offerUnsafe(settled, result.value);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      return yield* Queue.take(settled);
    });

  return {
    runtime,
    registry,
    failover: createFailoverEnvironmentAtoms(runtime),
    sessionAtoms,
    waitForSession,
  };
});

describe("failover commands", () => {
  it.effect("uses the orchestration-operate permission for every failover mutation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let allowed = false;
        const { registry, failover, sessionAtoms, waitForSession } = yield* makeHarness(() =>
          session(allowed),
        );
        const commands = [
          failover.enroll,
          failover.unenroll,
          failover.markFenced,
          failover.promoteStandby,
          failover.completeHandback,
        ];

        yield* waitForSession(environmentId, false);
        for (const command of commands) {
          expect(registry.get(command.permissionAtom(environmentId))).toBe(false);
        }

        allowed = true;
        registry.refresh(sessionAtoms.sessionStateAtom(environmentId));
        yield* waitForSession(environmentId, true);
        for (const command of commands) {
          expect(registry.get(command.permissionAtom(environmentId))).toBe(true);
        }
      }),
    ),
  );

  it.effect("refreshes the lease and lease list after every successful mutation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, failover, waitForSession } = yield* makeHarness(() => session(true));
        yield* waitForSession(environmentId, true);
        yield* waitForSession(standbyEnvironmentId, true);

        const refresh = vi.spyOn(registry, "refresh");
        yield* Effect.addFinalizer(() => Effect.sync(() => refresh.mockRestore()));
        const threadId = ThreadId.make("thread");
        const profile = "work";

        const results = yield* Effect.promise(() =>
          Promise.all([
            runAtomCommand(
              registry,
              failover.enroll,
              {
                environmentId,
                input: {
                  threadId,
                  sourceProfile: profile,
                  standbyProfile: profile,
                  sourceEnvironmentId: environmentId,
                  standbyEnvironmentId,
                  sourceProjectId: ProjectId.make("source-project"),
                  targetProjectId: ProjectId.make("standby-project"),
                  leaseDurationMs: 300_000,
                },
              },
              { reportFailure: false, reportDefect: false },
            ),
            runAtomCommand(
              registry,
              failover.unenroll,
              {
                environmentId,
                input: { threadId, profile, environmentId, generation: 1 },
              },
              { reportFailure: false, reportDefect: false },
            ),
            runAtomCommand(
              registry,
              failover.markFenced,
              {
                environmentId,
                input: { threadId, profile, sourceEnvironmentId: environmentId, generation: 1 },
              },
              { reportFailure: false, reportDefect: false },
            ),
            runAtomCommand(
              registry,
              failover.promoteStandby,
              {
                environmentId: standbyEnvironmentId,
                input: { threadId, profile, generation: 1 },
              },
              { reportFailure: false, reportDefect: false },
            ),
            runAtomCommand(
              registry,
              failover.completeHandback,
              {
                environmentId: standbyEnvironmentId,
                input: { threadId, profile, generation: 1, leaseDurationMs: 300_000 },
              },
              { reportFailure: false, reportDefect: false },
            ),
          ]),
        );

        expect(results.map((result) => result._tag)).toEqual([
          "Success",
          "Success",
          "Success",
          "Success",
          "Success",
        ]);
        for (const [targetEnvironmentId, count] of [
          [environmentId, 3],
          [standbyEnvironmentId, 2],
        ] as const) {
          expect(
            refresh.mock.calls.filter(
              ([atom]) =>
                atom ===
                failover.getLease({
                  environmentId: targetEnvironmentId,
                  input: { threadId, profile },
                }),
            ),
          ).toHaveLength(count);
          expect(
            refresh.mock.calls.filter(
              ([atom]) =>
                atom ===
                failover.listLeases({
                  environmentId: targetEnvironmentId,
                  input: { profile },
                }),
            ),
          ).toHaveLength(count);
        }
      }),
    ),
  );
});
