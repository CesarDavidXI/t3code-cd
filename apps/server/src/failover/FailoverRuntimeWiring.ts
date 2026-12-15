import * as NodeBuffer from "node:buffer";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  FailoverOperationError,
  ProjectId,
  type FailoverEnrollInput,
  type FailoverGetLeaseInput,
  type FailoverHandbackInput,
  type FailoverPromoteInput,
  type FailoverProfile,
  type FailoverThreadLease,
  type FailoverUnenrollInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FailoverPeerClient from "./FailoverPeerClient.ts";
import * as FailoverCoordinator from "./FailoverCoordinator.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as FailoverSourceRuntime from "./FailoverSourceRuntime.ts";
import * as FailoverStandbyWatchdog from "./FailoverStandbyWatchdog.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";

interface RemoteSnapshotUploadInput {
  readonly threadId: ThreadId;
  readonly profile: FailoverProfile;
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly targetProjectId: ProjectId;
  readonly snapshot: FailoverSnapshotSync.FailoverThreadSnapshot;
  readonly bundle: Uint8Array;
}

export class FailoverRpcServices extends Context.Reference<{
  readonly coordinator: {
    readonly getSourceEnrollment: (
      threadId: ThreadId,
    ) => Effect.Effect<FailoverCoordinator.FailoverSourceEnrollment | null, SqlError.SqlError>;
    readonly recordSourceEnrollment: (
      input: FailoverCoordinator.RecordFailoverSourceEnrollmentInput,
    ) => Effect.Effect<
      FailoverCoordinator.FailoverSourceEnrollment,
      FailoverOperationError | SqlError.SqlError
    >;
    readonly clearSourceEnrollment: (threadId: ThreadId) => Effect.Effect<void, SqlError.SqlError>;
  };
  readonly peer: {
    readonly enroll: (
      environmentId: EnvironmentId,
      input: FailoverEnrollInput,
    ) => Effect.Effect<
      FailoverThreadLease,
      FailoverPeerClient.FailoverPeerClientError | FailoverOperationError
    >;
    readonly unenroll: (
      environmentId: EnvironmentId,
      input: FailoverUnenrollInput,
    ) => Effect.Effect<
      FailoverThreadLease,
      FailoverPeerClient.FailoverPeerClientError | FailoverOperationError
    >;
    readonly getStatus: (
      environmentId: EnvironmentId,
      input: FailoverGetLeaseInput,
    ) => Effect.Effect<
      FailoverThreadLease,
      FailoverPeerClient.FailoverPeerClientError | FailoverOperationError
    >;
    readonly promoteStandby: (
      environmentId: EnvironmentId,
      input: FailoverPromoteInput,
    ) => Effect.Effect<
      FailoverThreadLease,
      FailoverPeerClient.FailoverPeerClientError | FailoverOperationError
    >;
    readonly completeHandback: (
      environmentId: EnvironmentId,
      input: FailoverHandbackInput,
    ) => Effect.Effect<
      FailoverThreadLease,
      FailoverPeerClient.FailoverPeerClientError | FailoverOperationError
    >;
  };
  readonly sourceRuntime: {
    readonly syncThreadNow: (
      threadId: ThreadId,
    ) => Effect.Effect<
      FailoverSourceRuntime.FailoverSourceSyncResult,
      FailoverSourceRuntime.FailoverSourceRuntimeError
    >;
  };
}>("t3/failover/FailoverRpcServices", {
  defaultValue: () => {
    const unavailable = <A>(): Effect.Effect<A, FailoverOperationError> =>
      Effect.fail(new FailoverOperationError({ operation: "read" }));
    return {
      coordinator: {
        getSourceEnrollment: () => Effect.succeed(null),
        recordSourceEnrollment: () => unavailable(),
        clearSourceEnrollment: () => Effect.void,
      },
      peer: {
        enroll: () => unavailable(),
        unenroll: () => unavailable(),
        getStatus: () => unavailable(),
        promoteStandby: () => unavailable(),
        completeHandback: () => unavailable(),
      },
      sourceRuntime: { syncThreadNow: () => unavailable() },
    };
  },
}) {}

export const rpcServicesLayer = Layer.effect(
  FailoverRpcServices,
  Effect.gen(function* () {
    const coordinator = yield* FailoverCoordinator.FailoverCoordinator;
    const peer = yield* FailoverPeerClient.FailoverPeerClient;
    const sourceRuntime = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    return {
      coordinator: {
        getSourceEnrollment: coordinator.getSourceEnrollment,
        recordSourceEnrollment: coordinator.recordSourceEnrollment,
        clearSourceEnrollment: coordinator.clearSourceEnrollment,
      },
      peer: {
        enroll: peer.enroll,
        unenroll: peer.unenroll,
        getStatus: peer.getStatus,
        promoteStandby: peer.promoteStandby,
        completeHandback: peer.completeHandback,
      },
      sourceRuntime: { syncThreadNow: sourceRuntime.syncThreadNow },
    };
  }),
);

const isActiveRunStatus = (status: string) =>
  status === "preparing" ||
  status === "queued" ||
  status === "running" ||
  status === "starting" ||
  status === "waiting";

export const remoteAuthorityLayer = Layer.effect(
  FailoverSourceRuntime.FailoverRemoteAuthorityClient,
  Effect.gen(function* () {
    const peer = yield* FailoverPeerClient.FailoverPeerClient;
    const mapPeerError = <A>(
      operation: "read" | "write",
      effect: Effect.Effect<A, FailoverPeerClient.FailoverPeerClientError>,
    ) =>
      effect.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Linked peer failover request failed", { operation, cause }),
        ),
        Effect.mapError(() => new FailoverOperationError({ operation })),
      );
    return {
      getLease: Effect.fn("FailoverRemoteAuthorityClient.getLease")(
        function* (environmentId, input) {
          return yield* mapPeerError("read", peer.getLease(environmentId, input));
        },
      ),
      renewLease: Effect.fn("FailoverRemoteAuthorityClient.renewLease")(
        function* (environmentId, input) {
          return yield* mapPeerError("write", peer.renewLease(environmentId, input));
        },
      ),
      uploadSnapshot: Effect.fn("FailoverRemoteAuthorityClient.uploadSnapshot")(function* (
        environmentId,
        input: RemoteSnapshotUploadInput,
      ) {
        return yield* mapPeerError(
          "write",
          peer
            .uploadSnapshot(environmentId, {
              threadId: input.threadId,
              profile: input.profile,
              environmentId: input.environmentId,
              generation: input.generation,
              targetProjectId: input.targetProjectId,
              snapshot: input.snapshot,
              bundleBase64: NodeBuffer.Buffer.from(input.bundle).toString("base64"),
            })
            .pipe(Effect.asVoid),
        );
      }),
      getStatus: Effect.fn("FailoverRemoteAuthorityClient.getStatus")(
        function* (environmentId, input) {
          return yield* mapPeerError("read", peer.getStatus(environmentId, input));
        },
      ),
      checkOwnership: Effect.fn("FailoverRemoteAuthorityClient.checkOwnership")(
        function* (environmentId, input) {
          return yield* mapPeerError("read", peer.checkOwnership(environmentId, input));
        },
      ),
    };
  }),
);

export const bridgesLayer = Layer.mergeAll(
  Layer.effect(
    FailoverSourceRuntime.FailoverLocalThreadInspector,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projects = yield* ProjectStore.ProjectStoreV2;

      const getThreadSyncContext = Effect.fn("FailoverRuntimeWiring.getThreadSyncContext")(
        function* (threadId: ThreadId) {
          const projection = yield* orchestrator.getThreadProjection(threadId).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read thread state for failover synchronization", {
                threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
          if (projection === null) return null;
          const project = yield* projects.get(projection.thread.projectId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not resolve thread project for failover synchronization", {
                threadId,
                cause,
              }).pipe(Effect.as(Option.none())),
            ),
          );
          if (Option.isNone(project)) return null;
          return {
            repoPath: projection.thread.worktreePath ?? project.value.workspaceRoot,
            sourceRunId: projection.runs.at(-1)?.id ?? threadId,
            messages: projection.messages.map((message): Schema.Json => ({
              role: message.role,
              content: message.text,
            })),
            isActive: projection.runs.some((run) => isActiveRunStatus(run.status)),
          };
        },
      );

      const stopLocalThreadRun = Effect.fn("FailoverRuntimeWiring.stopLocalThreadRun")(function* (
        threadId: ThreadId,
      ) {
        yield* Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = projection.runs.find((run) => isActiveRunStatus(run.status));
          if (activeRun === undefined) return;
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`failover-stop:${activeRun.id}`),
            threadId,
            reason: "The standby environment promoted this thread.",
            stopDelegatedTasks: true,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not stop the source thread after standby promotion", {
              threadId,
              cause,
            }),
          ),
        );
      });

      return { getThreadSyncContext, stopLocalThreadRun };
    }),
  ),
  Layer.effect(
    FailoverStandbyWatchdog.FailoverSourceLivenessProbe,
    Effect.gen(function* () {
      const peer = yield* FailoverPeerClient.FailoverPeerClient;
      return { probeSourceReachable: peer.probeSourceReachable };
    }),
  ),
  Layer.effect(
    FailoverStandbyWatchdog.FailoverProjectRepoResolver,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      return {
        resolveTargetRepoPath: Effect.fn("FailoverRuntimeWiring.resolveTargetRepoPath")(function* (
          targetProjectId: ProjectId,
        ) {
          return yield* projects.get(targetProjectId).pipe(
            Effect.map((project) => (Option.isSome(project) ? project.value.workspaceRoot : null)),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not resolve failover target project repository", {
                targetProjectId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
        }),
      };
    }),
  ),
  Layer.effect(
    FailoverStandbyWatchdog.FailoverContinuationDispatcher,
    Effect.gen(function* () {
      const snapshotSync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return {
        dispatchContinuation: Effect.fn("FailoverRuntimeWiring.dispatchContinuation")(
          function* (input) {
            const imported = yield* snapshotSync.getSnapshot({
              stateDir,
              threadId: input.threadId,
            });
            if (
              imported.snapshotHash !== input.snapshot.snapshotHash ||
              imported.generation !== input.generation
            ) {
              return yield* new FailoverSnapshotSync.FailoverSnapshotSyncError({
                operation: "dispatch-continuation",
                cause: new Error("The imported failover snapshot does not match the promotion."),
              });
            }
            const project = yield* projects.get(input.targetProjectId);
            if (Option.isNone(project)) {
              return yield* new FailoverSnapshotSync.FailoverSnapshotSyncError({
                operation: "dispatch-continuation",
                cause: new Error("The failover target project is unavailable."),
              });
            }
            const fallbackModelSelection = Option.isSome(serverSettings)
              ? yield* serverSettings.value.getSettings.pipe(
                  Effect.map((settings) => settings.textGenerationModelSelection),
                  Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.textGenerationModelSelection),
                )
              : DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;
            yield* threadLaunch.launch({
              commandId: CommandId.make(input.continuationCommandId),
              threadId: input.threadId,
              projectId: input.targetProjectId,
              title: "Recovered failover thread",
              modelSelection: project.value.defaultModelSelection ?? fallbackModelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              workspaceStrategy: {
                type: "existing_worktree",
                worktreePath: input.worktreePath,
              },
              initialMessage: {
                text: FailoverStandbyWatchdog.buildFailoverContinuationPrompt(input.snapshot),
                attachments: [],
              },
              createdBy: "system",
              creationSource: "server",
            });
          },
        ),
      };
    }),
  ),
);

export const backgroundLoopsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const source = yield* FailoverSourceRuntime.FailoverSourceRuntime;
    const watchdog = yield* FailoverStandbyWatchdog.FailoverStandbyWatchdog;
    yield* source.startBackgroundLoop();
    yield* watchdog.startBackgroundLoop();
  }),
);
