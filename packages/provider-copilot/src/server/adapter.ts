import type { CreateSessionOptions, Model, PermissionRequest } from "@microsoft/copilot-sdk";
import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { ProviderDriverKind } from "@t3tools/contracts";
import type {
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderRequestKind,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  ServerProviderModel,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { observeCopilotTurnUsage } from "./usage.ts";

type CopilotModel = Pick<Model, "id" | "name" | "provider">;

type PermissionResult = { readonly kind: "approve-once" } | { readonly kind: "reject" };

const requestKindByPermission: Readonly<Record<string, ProviderRequestKind>> = {
  shell: "command",
  read: "file-read",
  write: "file-change",
  mcp: "permission",
  "custom-tool": "permission",
  url: "permission",
  memory: "permission",
  hook: "permission",
  "extension-management": "permission",
  workflow: "permission",
  "extension-launch": "permission",
  "extension-env-access": "permission",
};

export const buildCopilotSessionOptions = (
  model: string | undefined,
  cwd: string,
): Pick<CreateSessionOptions, "model" | "workingDirectory" | "permissions"> => ({
  ...(model === undefined ? {} : { model }),
  workingDirectory: cwd,
  permissions: { mode: "manual" },
});

export const applyCopilotModelSelection = async (
  session: Pick<CopilotSession, "setModel">,
  current: string | undefined,
  target: string | undefined,
): Promise<string | undefined> => {
  if (current === target) return current;
  if (target === undefined) {
    throw new Error("The Copilot SDK cannot reset a running session to its default model.");
  }
  await session.setModel(target);
  return target;
};

export const copilotRequestKind = (permissionKind: string): ProviderRequestKind | undefined =>
  requestKindByPermission[permissionKind];

export const COPILOT_PROVIDER = ProviderDriverKind.make("copilot");

export const CopilotProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "weak",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "client-boundary",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const providerRef = (nativeId: string) => ({
  driver: COPILOT_PROVIDER,
  nativeId,
  strength: "strong" as const,
});

const permissionDescription = (request: PermissionRequest): string => {
  switch (request.kind) {
    case "shell":
      return request.fullCommandText;
    case "read":
      return request.path;
    case "write":
      return request.fileName;
    case "mcp":
      return `${request.serverName}: ${request.toolName}`;
    case "url":
      return request.url;
    case "memory":
      return request.fact;
    case "custom-tool":
      return request.toolName;
    case "hook":
      return request.toolName;
    case "extension-management":
      return `${request.operation}: ${request.extensionName ?? "extension"}`;
    case "workflow":
      return `${request.operation}: ${request.name}`;
    case "extension-launch":
      return request.extensionName;
    case "extension-env-access":
      return `${request.extensionName}: ${request.environmentVariables.join(", ")}`;
  }
};

interface CopilotThreadState {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly session: CopilotSession;
  model: string | undefined;
  starting: boolean;
  activeTurn: {
    readonly input: ProviderAdapter.ProviderAdapterTurnInput;
    readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
    interrupted: boolean;
  } | null;
  readonly messages: OrchestrationV2ConversationMessage[];
  readonly runtimeRequests: Map<
    RuntimeRequestId,
    {
      readonly request: OrchestrationV2RuntimeRequest;
      readonly node: OrchestrationV2ExecutionNode;
      readonly item: OrchestrationV2TurnItem;
    }
  >;
  readonly permissionBroker: ReturnType<typeof createCopilotPermissionBroker>;
}

export const makeCopilotAdapter = Effect.fn("makeCopilotAdapter")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly client: CopilotClient;
  readonly getModels: () => ReadonlyArray<ServerProviderModel>;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: COPILOT_PROVIDER,
    getCapabilities: Effect.fn("CopilotAdapter.getCapabilities")(() =>
      Effect.succeed(CopilotProviderCapabilities),
    ),
    planSelectionTransition: Effect.fn("CopilotAdapter.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("CopilotAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      const createdAt = yield* DateTime.now;
      const sessionScope = yield* Effect.scope;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const approvalPermit = yield* Semaphore.make(1);
      const threads = new Map<ProviderThreadId, CopilotThreadState>();
      const requests = new Map<
        RuntimeRequestId,
        { readonly thread: CopilotThreadState; readonly nativeRequestId: string }
      >();
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const emitFromCallback = async (event: ProviderAdapter.ProviderAdapterEvent) =>
        runPromise(emit(event));

      const settlePendingApprovals = (
        thread: CopilotThreadState,
        providerTurnId: OrchestrationV2ProviderTurn["id"],
      ) =>
        approvalPermit.withPermits(1)(
          Effect.gen(function* () {
            const pending = [...thread.runtimeRequests.entries()].filter(
              ([, stored]) =>
                stored.request.status === "pending" &&
                stored.request.providerTurnId === providerTurnId,
            );
            if (pending.length === 0) return;
            const resolvedAt = yield* DateTime.now;
            for (const [requestId, stored] of pending) {
              requests.delete(requestId);
              const request = {
                ...stored.request,
                status: "resolved" as const,
                decision: "decline" as const,
                resolvedAt,
              };
              const node = {
                ...stored.node,
                status: "cancelled" as const,
                completedAt: resolvedAt,
              };
              const item = {
                ...stored.item,
                status: "cancelled" as const,
                completedAt: resolvedAt,
                updatedAt: resolvedAt,
              };
              thread.runtimeRequests.set(requestId, { request, node, item });
              yield* emit({
                type: "runtime_request.updated",
                driver: COPILOT_PROVIDER,
                threadId: thread.providerThread.appThreadId ?? undefined,
                runtimeRequest: request,
              });
              yield* emit({ type: "node.updated", driver: COPILOT_PROVIDER, node });
              yield* emit({ type: "turn_item.updated", driver: COPILOT_PROVIDER, turnItem: item });
              thread.permissionBroker.respond(requestId, "decline");
            }
          }),
        );

      const session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: COPILOT_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model === "default" ? null : input.modelSelection.model,
        capabilities: CopilotProviderCapabilities,
        createdAt,
        updatedAt: createdAt,
        lastError: null,
      };

      const openThread = Effect.fn("CopilotAdapter.openThread")(function* (
        threadId: ThreadId,
        title: string | undefined,
        modelSelection: ModelSelection,
        existing?: OrchestrationV2ProviderThread,
      ) {
        const model = resolveCopilotModel(modelSelection.model, options.getModels());
        const nativeThreadId = existing?.nativeThreadRef?.nativeId ?? (yield* randomUuidV4);
        const providerThreadId =
          existing?.id ??
          idAllocator.derive.providerThread({
            driver: COPILOT_PROVIDER,
            nativeThreadId,
            providerInstanceId: options.instanceId,
          });
        const state = {
          providerThread: {
            id: providerThreadId,
            driver: COPILOT_PROVIDER,
            providerInstanceId: options.instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: providerRef(nativeThreadId),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          } satisfies OrchestrationV2ProviderThread,
          model,
          starting: false,
          activeTurn: null,
          messages: [],
          runtimeRequests: new Map(),
          permissionBroker: createCopilotPermissionBroker(),
        } as Omit<CopilotThreadState, "session"> & { session?: CopilotSession };
        let threadState: CopilotThreadState | undefined;

        const sdkSession = yield* Effect.tryPromise({
          try: async () => {
            const session = await options.client.createSession({
              ...buildCopilotSessionOptions(model, input.runtimePolicy.cwd ?? process.cwd()),
              ...(title ? { name: title } : {}),
              sessionId: nativeThreadId,
              permissions: {
                mode: "manual",
                onRequest: async (request, invocation) => {
                  const currentThread = threadState;
                  const activeTurn = currentThread?.activeTurn;
                  const nativeRequestId = invocation.requestId;
                  const kind = copilotRequestKind(request.kind);
                  if (
                    !currentThread ||
                    !activeTurn ||
                    activeTurn.interrupted ||
                    !nativeRequestId ||
                    !kind
                  ) {
                    return { kind: "reject" };
                  }

                  const requestId = await runPromise(
                    idAllocator.allocate.runtimeRequest({
                      driver: COPILOT_PROVIDER,
                      providerTurnId: activeTurn.providerTurnId,
                      nativeRequestId,
                    }),
                  );
                  const requestAt = await runPromise(DateTime.now);
                  if (currentThread.activeTurn !== activeTurn || activeTurn.interrupted) {
                    return { kind: "reject" };
                  }
                  const nodeId = idAllocator.derive.approvalNode({ requestId });
                  const itemId = idAllocator.derive.approvalTurnItem({ requestId });
                  const runtimeRequest: OrchestrationV2RuntimeRequest = {
                    id: requestId,
                    nodeId,
                    providerTurnId: activeTurn.providerTurnId,
                    nativeRequestRef: providerRef(nativeRequestId),
                    kind,
                    status: "pending",
                    responseCapability: {
                      type: "live",
                      providerSessionId: input.providerSessionId,
                    },
                    createdAt: requestAt,
                    resolvedAt: null,
                  };
                  const node: OrchestrationV2ExecutionNode = {
                    id: nodeId,
                    threadId: activeTurn.input.threadId,
                    runId: activeTurn.input.runId,
                    parentNodeId: activeTurn.input.rootNodeId,
                    rootNodeId: activeTurn.input.rootNodeId,
                    kind: "approval_request",
                    status: "waiting",
                    countsForRun: false,
                    providerThreadId,
                    providerTurnId: activeTurn.providerTurnId,
                    nativeItemRef: providerRef(nativeRequestId),
                    runtimeRequestId: requestId,
                    checkpointScopeId: null,
                    startedAt: requestAt,
                    completedAt: null,
                  };
                  const item: OrchestrationV2TurnItem = {
                    id: itemId,
                    threadId: activeTurn.input.threadId,
                    runId: activeTurn.input.runId,
                    nodeId,
                    providerThreadId: providerThreadId,
                    providerTurnId: activeTurn.providerTurnId,
                    nativeItemRef: providerRef(nativeRequestId),
                    parentItemId: null,
                    ordinal: 0,
                    status: "waiting",
                    title: "Copilot permission",
                    startedAt: requestAt,
                    completedAt: null,
                    updatedAt: requestAt,
                    type: "approval_request",
                    requestId,
                    requestKind: kind,
                    prompt: permissionDescription(request),
                    reason: `GitHub Copilot requested ${request.kind} permission.`,
                    options: [
                      { decision: "accept", label: "Allow once" },
                      { decision: "decline", label: "Deny" },
                    ],
                  };
                  currentThread.runtimeRequests.set(requestId, {
                    request: runtimeRequest,
                    node,
                    item,
                  });
                  requests.set(requestId, { thread: currentThread, nativeRequestId });
                  return currentThread.permissionBroker.request({
                    nativeRequestId,
                    runtimeRequestId: requestId,
                    permissionKind: request.kind,
                    publish: () => {
                      void emitFromCallback({
                        type: "node.updated",
                        driver: COPILOT_PROVIDER,
                        node,
                      });
                      void emitFromCallback({
                        type: "runtime_request.updated",
                        driver: COPILOT_PROVIDER,
                        threadId: activeTurn.input.threadId,
                        runtimeRequest,
                      });
                      void emitFromCallback({
                        type: "turn_item.updated",
                        driver: COPILOT_PROVIDER,
                        turnItem: item,
                      });
                    },
                  });
                },
              },
            });
            const permissionMode = session.permissionModeResult;
            if (permissionMode?.success !== true || permissionMode.mode !== "manual") {
              const modeError = new Error("The Copilot SDK did not activate manual permissions.");
              try {
                await session.disconnect();
              } catch (disconnectCause) {
                throw new AggregateError([modeError, disconnectCause], modeError.message, {
                  cause: disconnectCause,
                });
              }
              throw modeError;
            }
            return session;
          },
          catch: (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "Could not open a GitHub Copilot session.",
              cause,
            }),
        });
        const completeState: CopilotThreadState = { ...state, session: sdkSession };
        threadState = completeState;
        threads.set(providerThreadId, completeState);
        return completeState.providerThread;
      });

      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...threads.values()],
          (thread) =>
            Effect.promise(async () => {
              thread.permissionBroker.close();
              await thread.session.disconnect();
            }),
          { discard: true },
        ),
      );

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: COPILOT_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        canResumeAfterRestart: false,
        events: Stream.fromEffectRepeat(Queue.take(events)),
        ensureThread: (threadInput) =>
          openThread(
            threadInput.threadId,
            threadInput.title,
            threadInput.modelSelection,
            threadInput.existingProviderThread,
          ),
        resumeThread: ({ providerThread }) =>
          threads.has(providerThread.id)
            ? Effect.succeed({ ...providerThread, status: "idle" as const })
            : Effect.fail(
                new ProviderAdapter.ProviderAdapterSessionStoppedError({
                  driver: COPILOT_PROVIDER,
                }),
              ),
        injectHistory: () => Effect.succeed(false),
        startTurn: Effect.fn("CopilotAdapter.startTurn")(function* (turnInput) {
          const thread = threads.get(turnInput.providerThread.id);
          if (!thread) {
            return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: COPILOT_PROVIDER,
            });
          }
          if (thread.starting || thread.activeTurn) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "A Copilot turn is already running in this thread.",
            });
          }
          if (turnInput.message.attachments.length > 0) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "Copilot SDK file attachments are not yet supported by this adapter.",
            });
          }
          const selectedModel = resolveCopilotModel(
            turnInput.modelSelection.model,
            options.getModels(),
          );
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: COPILOT_PROVIDER,
            nativeTurnId: `${thread.session.sessionId}:${turnInput.runId}:${turnInput.attemptId}`,
          });
          thread.starting = true;
          const startTurn = Effect.gen(function* () {
            const activeTurn = { input: turnInput, providerTurnId, interrupted: false };
            thread.activeTurn = activeTurn;
            thread.starting = false;
            const startedAt = yield* DateTime.now;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: providerTurnId,
              providerThreadId: thread.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(providerTurnId),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
              model: selectedModel,
            };
            yield* emit({
              type: "provider_turn.updated",
              driver: COPILOT_PROVIDER,
              threadId: turnInput.threadId,
              providerTurn,
            });
            const usage = observeCopilotTurnUsage(
              thread.session,
              () => thread.activeTurn?.providerTurnId === providerTurnId,
            );
            yield* Effect.tryPromise({
              try: () => thread.session.sendAndWait({ prompt: turnInput.message.text }),
              catch: (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: COPILOT_PROVIDER,
                  detail: "The Copilot turn failed.",
                  cause,
                }),
            }).pipe(
              Effect.ensuring(Effect.sync(usage.dispose)),
              Effect.matchEffect({
                onFailure: Effect.fnUntraced(function* () {
                  if (thread.activeTurn === activeTurn) thread.activeTurn = null;
                  yield* settlePendingApprovals(thread, providerTurnId);
                  const completedAt = yield* DateTime.now;
                  const status = activeTurn.interrupted ? "interrupted" : "failed";
                  yield* emit({
                    type: "provider_turn.updated",
                    driver: COPILOT_PROVIDER,
                    threadId: turnInput.threadId,
                    providerTurn: {
                      ...providerTurn,
                      ...usage.snapshot(false),
                      status,
                      completedAt,
                    },
                  });
                  yield* emit({
                    type: "turn.terminal",
                    driver: COPILOT_PROVIDER,
                    providerThreadId: thread.providerThread.id,
                    providerTurnId,
                    runOrdinal: turnInput.runOrdinal,
                    ...(status === "interrupted"
                      ? { status, failure: null }
                      : {
                          status,
                          failureItemOrdinal: turnInput.providerTurnOrdinal,
                          failure: {
                            class: "provider_error",
                            message: "The GitHub Copilot turn failed.",
                            code: null,
                            retryable: null,
                          },
                        }),
                    threadDisposition: "reusable",
                  });
                }),
                onSuccess: Effect.fnUntraced(function* (response) {
                  const wasActive = thread.activeTurn === activeTurn;
                  if (wasActive) thread.activeTurn = null;
                  yield* settlePendingApprovals(thread, providerTurnId);
                  const completedAt = yield* DateTime.now;
                  const text = response?.data.content ?? "";
                  if (text.length > 0) {
                    const messageId = idAllocator.derive.messageFromProviderItem({
                      driver: COPILOT_PROVIDER,
                      nativeItemId: `${providerTurnId}:assistant`,
                    });
                    const itemId = idAllocator.derive.turnItemFromProviderItem({
                      driver: COPILOT_PROVIDER,
                      nativeItemId: `${providerTurnId}:assistant`,
                    });
                    const message: OrchestrationV2ConversationMessage = {
                      id: messageId,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      role: "assistant",
                      text,
                      attachments: [],
                      streaming: false,
                      createdBy: "agent",
                      creationSource: "provider",
                      createdAt: startedAt,
                      updatedAt: completedAt,
                    };
                    const turnItem: OrchestrationV2TurnItem = {
                      id: itemId,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: thread.providerThread.id,
                      providerTurnId,
                      nativeItemRef: providerRef(`${providerTurnId}:assistant`),
                      parentItemId: null,
                      ordinal: 0,
                      status: "completed",
                      title: null,
                      startedAt,
                      completedAt,
                      updatedAt: completedAt,
                      type: "assistant_message",
                      messageId,
                      text,
                      streaming: false,
                    };
                    thread.messages.push(message);
                    yield* emit({ type: "message.updated", driver: COPILOT_PROVIDER, message });
                    yield* emit({
                      type: "turn_item.updated",
                      driver: COPILOT_PROVIDER,
                      turnItem,
                    });
                  }
                  const status = activeTurn.interrupted ? "interrupted" : "completed";
                  yield* emit({
                    type: "provider_turn.updated",
                    driver: COPILOT_PROVIDER,
                    threadId: turnInput.threadId,
                    providerTurn: {
                      ...providerTurn,
                      ...usage.snapshot(wasActive && !activeTurn.interrupted),
                      status,
                      completedAt,
                    },
                  });
                  yield* emit({
                    type: "turn.terminal",
                    driver: COPILOT_PROVIDER,
                    providerThreadId: thread.providerThread.id,
                    providerTurnId,
                    runOrdinal: turnInput.runOrdinal,
                    status,
                    failure: null,
                    threadDisposition: "reusable",
                  });
                }),
              }),
            );
          });
          const applyModel =
            thread.model === selectedModel
              ? Effect.void
              : Effect.tryPromise({
                  try: async () => {
                    thread.model = await applyCopilotModelSelection(
                      thread.session,
                      thread.model,
                      selectedModel,
                    );
                  },
                  catch: (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: COPILOT_PROVIDER,
                      detail: "Could not select the requested Copilot model.",
                      cause,
                    }),
                });
          return yield* applyModel.pipe(
            Effect.andThen(Effect.forkIn(startTurn, sessionScope)),
            Effect.onError(() =>
              Effect.sync(() => {
                thread.starting = false;
              }),
            ),
            Effect.asVoid,
          );
        }),
        steerTurn: Effect.fn("CopilotAdapter.steerTurn")(() =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "Copilot does not support active turn steering.",
            }),
          ),
        ),
        applyModelSelection: Effect.fn("CopilotAdapter.applyModelSelection")(
          ({ providerThread, modelSelection }) => {
            const thread = threads.get(providerThread.id);
            if (!thread) return Effect.void;
            const model = resolveCopilotModel(modelSelection.model, options.getModels());
            if (model === undefined || model === thread.model) return Effect.void;
            return Effect.tryPromise({
              try: () =>
                thread.session.setModel(model).then(() => {
                  thread.model = model;
                }),
              catch: (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: COPILOT_PROVIDER,
                  detail: "Could not select the requested Copilot model.",
                  cause,
                }),
            });
          },
        ),
        interruptTurn: Effect.fn("CopilotAdapter.interruptTurn")(function* ({
          providerThread,
          providerTurnId,
        }) {
          const thread = threads.get(providerThread.id);
          if (!thread || thread.activeTurn?.providerTurnId !== providerTurnId) return;

          thread.activeTurn.interrupted = true;
          yield* settlePendingApprovals(thread, providerTurnId);

          return yield* Effect.tryPromise({
            try: () => thread.session.abort(),
            catch: (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: COPILOT_PROVIDER,
                detail: "Could not stop the Copilot turn.",
                cause,
              }),
          });
        }),
        unloadThread: Effect.fn("CopilotAdapter.unloadThread")(({ providerThread }) => {
          const thread = threads.get(providerThread.id);
          if (!thread) return Effect.void;
          thread.permissionBroker.close();
          threads.delete(providerThread.id);
          return Effect.tryPromise({
            try: () => thread.session.disconnect(),
            catch: (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: COPILOT_PROVIDER,
                detail: "Could not close the Copilot session.",
                cause,
              }),
          });
        }),
        respondToRuntimeRequest: ({ requestId, decision }) =>
          approvalPermit.withPermits(1)(
            Effect.gen(function* () {
              const pending = requests.get(requestId);
              const stored = pending?.thread.runtimeRequests.get(requestId);
              if (
                !pending ||
                !stored ||
                pending.thread.activeTurn?.providerTurnId !== stored.request.providerTurnId ||
                pending.thread.activeTurn.interrupted ||
                !decision ||
                !pending.thread.permissionBroker.respond(requestId, decision)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: COPILOT_PROVIDER,
                  requestId,
                });
              }
              requests.delete(requestId);
              const resolvedAt = yield* DateTime.now;
              const runtimeRequest = {
                ...stored.request,
                status: "resolved" as const,
                decision,
                resolvedAt,
              };
              const node = {
                ...stored.node,
                status: "completed" as const,
                completedAt: resolvedAt,
              };
              const item = {
                ...stored.item,
                status: "completed" as const,
                completedAt: resolvedAt,
                updatedAt: resolvedAt,
              };
              pending.thread.runtimeRequests.set(requestId, {
                request: runtimeRequest,
                node,
                item,
              });
              yield* emit({
                type: "runtime_request.updated",
                driver: COPILOT_PROVIDER,
                threadId: pending.thread.providerThread.appThreadId ?? undefined,
                runtimeRequest,
              });
              yield* emit({ type: "node.updated", driver: COPILOT_PROVIDER, node });
              yield* emit({ type: "turn_item.updated", driver: COPILOT_PROVIDER, turnItem: item });
            }),
          ),
        readThreadSnapshot: Effect.fn("CopilotAdapter.readThreadSnapshot")(function* ({
          providerThread,
        }) {
          const thread = threads.get(providerThread.id);
          if (!thread) {
            return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: COPILOT_PROVIDER,
            });
          }
          return {
            providerThread: thread.providerThread,
            messages: thread.messages,
            runtimeRequests: [...thread.runtimeRequests.values()].map(({ request }) => request),
          };
        }),
        rollbackThread: Effect.fn("CopilotAdapter.rollbackThread")(() =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "Copilot sessions cannot be rolled back by this adapter.",
            }),
          ),
        ),
        forkThread: Effect.fn("CopilotAdapter.forkThread")(() =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: COPILOT_PROVIDER,
              detail: "Copilot sessions cannot be forked by this adapter.",
            }),
          ),
        ),
      };
      return runtime;
    }),
  });
});

export const mapCopilotModels = (
  models: ReadonlyArray<CopilotModel>,
): ReadonlyArray<ServerProviderModel> =>
  models.flatMap((model) =>
    model.provider?.kind === "copilot"
      ? [
          {
            slug: model.id,
            name: model.name,
            isCustom: false,
            capabilities: null,
          },
        ]
      : [],
  );

export const resolveCopilotModel = (
  model: string,
  models: ReadonlyArray<{ readonly slug: string }>,
): string | undefined => {
  if (model === "default") return undefined;
  if (!models.some((entry) => entry.slug === model)) {
    throw new Error(`Copilot model "${model}" is not available in the current catalog.`);
  }
  return model;
};

export const createCopilotPermissionBroker = () => {
  const pending = new Map<string, (result: PermissionResult) => void>();

  return {
    request: (input: {
      readonly nativeRequestId: string;
      readonly runtimeRequestId: string;
      readonly permissionKind: string;
      readonly publish: (kind: ProviderRequestKind) => void;
    }): Promise<PermissionResult> => {
      const requestKind = copilotRequestKind(input.permissionKind);
      if (!requestKind) return Promise.resolve({ kind: "reject" });

      return new Promise((resolve) => {
        pending.set(input.runtimeRequestId, resolve);
        try {
          input.publish(requestKind);
        } catch {
          pending.delete(input.runtimeRequestId);
          resolve({ kind: "reject" });
        }
      });
    },
    respond: (requestId: string, decision: ProviderApprovalDecision): boolean => {
      const resolve = pending.get(requestId);
      if (!resolve) return false;
      pending.delete(requestId);
      resolve(decision === "accept" ? { kind: "approve-once" } : { kind: "reject" });
      return true;
    },
    close: (): void => {
      for (const resolve of pending.values()) resolve({ kind: "reject" });
      pending.clear();
    },
  };
};
