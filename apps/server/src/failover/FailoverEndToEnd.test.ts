import { NodeHttpServer } from "@effect/platform-node";
import {
  EnvironmentId,
  FailoverLeaseError,
  ProjectId,
  ThreadId,
  type FailoverEnrollInput,
  type FailoverHandbackInput,
  type FailoverLeaseRenewInput,
  type FailoverPromoteInput,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverHttp from "./FailoverHttp.ts";
import * as FailoverPeerClient from "./FailoverPeerClient.ts";
import * as FailoverRecoveryGuard from "./FailoverRecoveryGuard.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as FailoverStandbyWatchdog from "./FailoverStandbyWatchdog.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";

const sourceEnvironmentId = EnvironmentId.make("failover-e2e-source");
const standbyEnvironmentId = EnvironmentId.make("failover-e2e-standby");
const threadId = ThreadId.make("thread:failover:e2e");
const sourceProjectId = ProjectId.make("project:failover-source");
const targetProjectId = ProjectId.make("project:failover-standby");
const snapshot: FailoverSnapshotSync.FailoverThreadSnapshot = {
  threadId,
  generation: 1,
  sourceRunId: "run:failover-e2e",
  checkpointRef: "refs/t3/failover/thread",
  checkpointCommitSha: "0123456789abcdef",
  snapshotHash: "snapshot:failover-e2e",
  messages: [{ role: "user", content: "Continue the task." }],
  capturedAt: "2030-01-01T00:00:00.000Z",
};

const makeLease = (overrides: Partial<FailoverThreadLease> = {}): FailoverThreadLease => ({
  threadId,
  profile: "personal",
  sourceEnvironmentId,
  standbyEnvironmentId,
  ownerEnvironmentId: sourceEnvironmentId,
  sourceProjectId,
  targetProjectId,
  generation: 1,
  status: "active",
  leaseExpiresAt: DateTime.makeUnsafe("2030-01-01T00:00:01.000Z"),
  fencedAt: null,
  lastSnapshotHash: null,
  createdAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  ...overrides,
});

it.effect(
  "enrolls and syncs a source, promotes the standby on source loss, blocks source recovery, and hands back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(snapshot.capturedAt)));
        const leaseRef = yield* Ref.make<FailoverThreadLease | null>(null);
        const importedSnapshot =
          yield* Ref.make<FailoverSnapshotSync.FailoverThreadSnapshot | null>(null);
        const promotion = yield* Ref.make<FailoverStandbyWatchdog.FailoverContinuationInput | null>(
          null,
        );

        const getLease = () =>
          Ref.get(leaseRef).pipe(
            Effect.filterOrFail(
              (lease): lease is FailoverThreadLease => lease !== null,
              () => new FailoverLeaseError({ threadId, reason: "not_found" }),
            ),
          );
        const authority = {
          enroll: (input: FailoverEnrollInput) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const lease = makeLease({
                threadId: input.threadId,
                profile: input.sourceProfile,
                sourceEnvironmentId: input.sourceEnvironmentId,
                standbyEnvironmentId: input.standbyEnvironmentId,
                ownerEnvironmentId: input.sourceEnvironmentId,
                sourceProjectId: input.sourceProjectId,
                targetProjectId: input.targetProjectId,
                leaseExpiresAt: DateTime.makeUnsafe(
                  DateTime.toEpochMillis(now) + input.leaseDurationMs,
                ),
                createdAt: now,
                updatedAt: now,
              });
              yield* Ref.set(leaseRef, lease);
              return lease;
            }),
          unenroll: () => getLease(),
          getLease,
          listLeases: () =>
            Ref.get(leaseRef).pipe(Effect.map((lease) => (lease === null ? [] : [lease]))),
          renewLease: (input: FailoverLeaseRenewInput) =>
            Effect.gen(function* () {
              const current = yield* getLease();
              const now = yield* DateTime.now;
              const renewed = {
                ...current,
                leaseExpiresAt: DateTime.makeUnsafe(
                  DateTime.toEpochMillis(now) + input.leaseDurationMs,
                ),
                lastSnapshotHash: input.lastSnapshotHash ?? current.lastSnapshotHash,
                updatedAt: now,
              };
              yield* Ref.set(leaseRef, renewed);
              return renewed;
            }),
          checkOwnership: () => getLease(),
          markFenced: () =>
            getLease().pipe(
              Effect.flatMap((current) => {
                const fenced = { ...current, status: "fencing" as const };
                return Ref.set(leaseRef, fenced).pipe(Effect.as(fenced));
              }),
            ),
          promoteStandby: (_input: FailoverPromoteInput) =>
            Effect.gen(function* () {
              const current = yield* getLease();
              const promoted = {
                ...current,
                ownerEnvironmentId: standbyEnvironmentId,
                generation: current.generation + 1,
                status: "promoted" as const,
              };
              yield* Ref.set(leaseRef, promoted);
              return promoted;
            }),
          completeHandback: (input: FailoverHandbackInput) =>
            Effect.gen(function* () {
              const current = yield* getLease();
              const now = yield* DateTime.now;
              const handedBack = {
                ...current,
                ownerEnvironmentId: sourceEnvironmentId,
                generation: current.generation + 1,
                status: "active" as const,
                leaseExpiresAt: DateTime.makeUnsafe(
                  DateTime.toEpochMillis(now) + input.leaseDurationMs,
                ),
                fencedAt: null,
                lastSnapshotHash: input.lastSnapshotHash ?? current.lastSnapshotHash,
                updatedAt: now,
              };
              yield* Ref.set(leaseRef, handedBack);
              return handedBack;
            }),
        };
        const snapshotSync = {
          importSnapshot: (input: {
            readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
          }) => Ref.set(importedSnapshot, input.snapshot),
          getSnapshot: () =>
            Ref.get(importedSnapshot).pipe(
              Effect.filterOrFail(
                (value): value is FailoverSnapshotSync.FailoverThreadSnapshot => value !== null,
                () =>
                  new FailoverSnapshotSync.FailoverSnapshotSyncError({
                    operation: "read",
                    cause: new Error("No snapshot was imported."),
                  }),
              ),
            ),
          exportSnapshot: () => Effect.succeed({ snapshot, bundle: new Uint8Array([1, 2, 3]) }),
          restoreStandbyWorktree: () => Effect.succeed("C:\\standby\\worktree"),
        };
        const httpRoutes = FailoverHttp.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(FailoverAuthority.FailoverAuthority, authority as never),
              Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, snapshotSync as never),
              Layer.succeed(ProjectStore.ProjectStoreV2, {
                get: () => Effect.succeedSome({ workspaceRoot: "C:\\standby\\repo" } as never),
              } as never),
              Layer.succeed(ServerConfig.ServerConfig, { stateDir: "C:\\standby\\state" } as never),
            ),
          ),
        );
        const peer = yield* servePeer(
          descriptorOf(standbyEnvironmentId, "Failover standby"),
          Layer.empty,
          httpRoutes,
        );
        const linkingContext = yield* layerLinkingEnvironment(
          descriptorOf(sourceEnvironmentId, "Failover source"),
        ).pipe(Layer.build);
        const links = Context.get(linkingContext, PeerLinks.PeerLinks);
        yield* linkTo(links, peer);
        const peerContext = yield* FailoverPeerClient.layer.pipe(
          Layer.provide(Layer.succeedContext(linkingContext)),
          Layer.build,
        );
        const peerClient = Context.get(peerContext, FailoverPeerClient.FailoverPeerClient);

        const enrolled = yield* peerClient.enroll(standbyEnvironmentId, {
          threadId,
          sourceProfile: "personal",
          standbyProfile: "personal",
          sourceEnvironmentId,
          standbyEnvironmentId,
          sourceProjectId,
          targetProjectId,
          leaseDurationMs: 1_000,
        });
        const uploaded = yield* peerClient.uploadSnapshot(standbyEnvironmentId, {
          threadId,
          profile: "personal",
          environmentId: sourceEnvironmentId,
          generation: enrolled.generation,
          targetProjectId,
          snapshot,
          bundleBase64: "AQID",
        });
        expect(yield* Ref.get(importedSnapshot)).toEqual(snapshot);
        const renewed = yield* peerClient.renewLease(standbyEnvironmentId, {
          threadId,
          profile: "personal",
          environmentId: sourceEnvironmentId,
          generation: enrolled.generation,
          leaseDurationMs: 1_000,
          lastSnapshotHash: uploaded.snapshotHash,
        });
        expect(renewed.lastSnapshotHash).toBe(snapshot.snapshotHash);
        expect(
          yield* peerClient.getStatus(standbyEnvironmentId, { threadId, profile: "personal" }),
        ).toEqual(renewed);
        expect(
          yield* peerClient.downloadSnapshot(standbyEnvironmentId, {
            threadId,
            profile: "personal",
          }),
        ).toEqual({ snapshot, bundleBase64: "AQID" });

        const coordinator = {
          prepareStandbyPromotion: (input: {
            readonly threadId: ThreadId;
            readonly profile: "personal" | "work";
            readonly generation: number;
          }) =>
            Effect.gen(function* () {
              const captured = yield* snapshotSync.getSnapshot();
              const promoted = yield* authority.promoteStandby(input as never);
              return {
                lease: promoted,
                worktreePath: "C:\\standby\\worktree",
                continuationCommandId: FailoverSnapshotSync.deriveFailoverContinuationCommandId(
                  captured.sourceRunId,
                  promoted.generation,
                ),
                snapshot: captured,
              };
            }),
        };
        const watchdogLayer = FailoverStandbyWatchdog.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FailoverAuthority.FailoverAuthority, authority as never),
              Layer.succeed(FailoverCoordinator.FailoverCoordinator, coordinator as never),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(standbyEnvironmentId),
                getDescriptor: Effect.succeed(
                  descriptorOf(standbyEnvironmentId, "Failover standby") as never,
                ),
              }),
              Layer.succeed(FailoverStandbyWatchdog.FailoverSourceLivenessProbe, {
                probeSourceReachable: () => Effect.succeed(false),
              }),
              Layer.succeed(FailoverStandbyWatchdog.FailoverProjectRepoResolver, {
                resolveTargetRepoPath: () => Effect.succeed("C:\\standby\\repo"),
              }),
              Layer.succeed(FailoverStandbyWatchdog.FailoverContinuationDispatcher, {
                dispatchContinuation: (input: FailoverStandbyWatchdog.FailoverContinuationInput) =>
                  Ref.set(promotion, input),
              }),
            ),
          ),
        );
        const watchdogContext = yield* Layer.build(watchdogLayer);
        yield* TestClock.adjust("2 seconds");
        const promoted = yield* Context.get(
          watchdogContext,
          FailoverStandbyWatchdog.FailoverStandbyWatchdog,
        ).checkOnce({ gracePeriodMs: 0 });
        expect(promoted.promotedThreadIds).toEqual([threadId]);
        const continuation = yield* Ref.get(promotion);
        expect(continuation?.continuationCommandId).toBe(
          FailoverSnapshotSync.deriveFailoverContinuationCommandId(snapshot.sourceRunId, 2),
        );

        const recoveryLayer = FailoverRecoveryGuard.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FailoverAuthority.FailoverAuthority, authority as never),
              Layer.succeed(FailoverPeerClient.FailoverPeerClient, peerClient),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(sourceEnvironmentId),
                getDescriptor: Effect.succeed(
                  descriptorOf(sourceEnvironmentId, "Failover source") as never,
                ),
              }),
            ),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const recoveryContext = yield* Layer.build(recoveryLayer);
        const sql = Context.get(recoveryContext, SqlClient.SqlClient);
        yield* Effect.provide(
          sql`
            INSERT INTO failover_source_enrollments (
              thread_id, profile, standby_environment_id, source_project_id, target_project_id,
              last_known_generation, enrolled_at, updated_at
            ) VALUES (
              ${threadId}, 'personal', ${standbyEnvironmentId}, ${sourceProjectId}, ${targetProjectId},
              1, ${snapshot.capturedAt}, ${snapshot.capturedAt}
            )
          `,
          recoveryContext,
        );
        const guard = Context.get(recoveryContext, FailoverRecoveryGuard.FailoverRecoveryGuard);
        expect(yield* guard.canRecover(threadId)).toBe(false);

        const handedBack = yield* peerClient.completeHandback(standbyEnvironmentId, {
          threadId,
          profile: "personal",
          generation: 2,
          leaseDurationMs: 60_000,
          lastSnapshotHash: snapshot.snapshotHash,
        });
        expect(handedBack.ownerEnvironmentId).toBe(sourceEnvironmentId);
        expect(yield* guard.canRecover(threadId)).toBe(true);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          FetchHttpClient.layer,
          Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {} as never),
          Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
        ),
      ),
    ),
);
