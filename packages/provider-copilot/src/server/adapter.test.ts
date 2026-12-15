import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type {
  CopilotClient,
  CreateSessionOptions,
  PermissionHandler,
} from "@microsoft/copilot-sdk";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  createCopilotPermissionBroker,
  buildCopilotSessionOptions,
  applyCopilotModelSelection,
  makeCopilotAdapter,
  mapCopilotModels,
  resolveCopilotModel,
} from "./adapter.ts";
import { probeCopilotCatalog } from "./driver.ts";

const idAllocatorLayer = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const models = mapCopilotModels([
  {
    id: "opaque-gemini-neon-4",
    name: "Gemini Neon 4",
    provider: { id: "github-copilot", label: "GitHub Copilot", kind: "copilot" },
  },
  {
    id: "loki-model",
    name: "Loki",
    provider: { id: "loki", label: "Loki", kind: "loki" },
  },
  { id: "unattributed-model", name: "Unattributed" },
]);

describe("Copilot provider adapter", () => {
  it("preserves Copilot model IDs and display names without branding other sources", () => {
    expect(models).toEqual([
      {
        slug: "opaque-gemini-neon-4",
        name: "Gemini Neon 4",
        isCustom: false,
        capabilities: null,
      },
    ]);
  });

  it("omits T3's default sentinel and rejects unavailable model IDs", () => {
    expect(resolveCopilotModel("default", models)).toBeUndefined();
    expect(resolveCopilotModel("opaque-gemini-neon-4", models)).toBe("opaque-gemini-neon-4");
    expect(() => resolveCopilotModel("stale-model", models)).toThrow();
  });

  it("uses the selected opaque model ID and Copilot's manual permission mode", () => {
    expect(buildCopilotSessionOptions("opaque-gemini-neon-4", "C:\\repo")).toMatchObject({
      model: "opaque-gemini-neon-4",
      workingDirectory: "C:\\repo",
      permissions: { mode: "manual" },
    });
    expect(buildCopilotSessionOptions(undefined, "C:\\repo")).not.toHaveProperty("model");
  });

  it("applies a changed model on the existing SDK session without routing to another ID", async () => {
    const selected: string[] = [];
    const result = await applyCopilotModelSelection(
      { setModel: async (model) => void selected.push(model) },
      "old-model",
      "opaque-gemini-neon-4",
    );

    expect(result).toBe("opaque-gemini-neon-4");
    expect(selected).toEqual(["opaque-gemini-neon-4"]);
  });

  it.effect("creates new SDK sessions with a UUID native thread ID", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("copilot");
        let nativeSessionId: string | undefined;
        const client = {
          createSession: async (options: { readonly sessionId?: string }) => {
            nativeSessionId = options.sessionId;
            return {
              sessionId: options.sessionId!,
              permissionModeResult: { success: true, mode: "manual" },
              disconnect: async () => undefined,
              setModel: async () => undefined,
              abort: async () => undefined,
              sendAndWait: async () => ({ data: { content: "" } }),
            };
          },
        } as unknown as CopilotClient;
        const adapter = yield* makeCopilotAdapter({
          instanceId,
          client,
          getModels: () => [],
        });
        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("copilot-test-thread"),
          providerSessionId: ProviderSessionId.make("copilot-test-session"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          }),
        });

        yield* runtime.ensureThread({
          threadId: ThreadId.make("copilot-test-thread"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          }),
        });

        expect(nativeSessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
      }).pipe(Effect.provide(idAllocatorLayer)),
    ),
  );

  it.effect("rejects sessions where the SDK did not apply manual permissions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("copilot");
        let disconnected = false;
        const client = {
          createSession: async (options: { readonly sessionId?: string }) => ({
            sessionId: options.sessionId!,
            permissionModeResult: { success: false, mode: "allow-all" },
            disconnect: async () => {
              disconnected = true;
            },
            setModel: async () => undefined,
            abort: async () => undefined,
            sendAndWait: async () => ({ data: { content: "" } }),
          }),
        } as unknown as CopilotClient;
        const adapter = yield* makeCopilotAdapter({
          instanceId,
          client,
          getModels: () => [],
        });
        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("copilot-permission-mode-thread"),
          providerSessionId: ProviderSessionId.make("copilot-permission-mode-session"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          }),
        });

        const result = yield* Effect.exit(
          runtime.ensureThread({
            threadId: ThreadId.make("copilot-permission-mode-thread"),
            modelSelection: { instanceId, model: "default" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "C:\\repo",
            }),
          }),
        );

        expect(Exit.isFailure(result)).toBe(true);
        expect(disconnected).toBe(true);
      }).pipe(Effect.provide(idAllocatorLayer)),
    ),
  );

  it.effect.each(["resolve", "reject", "fail", "approve", "interrupt-delayed"] as const)(
    "settles pending approvals when the SDK turn %ss",
    (settlement) =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("copilot");
          const threadId = ThreadId.make("copilot-interrupt-thread");
          const providerSessionId = ProviderSessionId.make("copilot-interrupt-session");
          const modelSelection = { instanceId, model: "default" };
          const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          });
          let permissionHandler: PermissionHandler | undefined;
          let pendingPermission: Promise<unknown> | undefined;
          let failTurn: (() => void) | undefined;
          const failure = new Promise<never>((_, reject) => {
            failTurn = () => reject(new Error("SDK turn failed"));
          });
          let finishAbortedTurn: (() => void) | undefined;
          const delayedFinish = new Promise<void>((resolve) => {
            finishAbortedTurn = resolve;
          });
          const client = {
            createSession: async (options: CreateSessionOptions) => {
              permissionHandler = options.permissions?.onRequest;
              return {
                sessionId: options.sessionId!,
                permissionModeResult: { success: true, mode: "manual" },
                disconnect: async () => undefined,
                setModel: async () => undefined,
                abort: async () => undefined,
                on: () => () => undefined,
                sendAndWait: async () => {
                  pendingPermission = Promise.resolve(
                    permissionHandler!(
                      {
                        kind: "shell",
                        canOfferSessionApproval: false,
                        commands: [],
                        fullCommandText: "echo guarded",
                        hasWriteFileRedirection: false,
                        intention: "test approval interruption",
                        possiblePaths: [],
                        possibleUrls: [],
                      },
                      { sessionId: options.sessionId!, requestId: "native-approval" },
                    ),
                  );
                  if (settlement === "fail") await failure;
                  await pendingPermission;
                  if (settlement === "interrupt-delayed") await delayedFinish;
                  if (settlement === "reject") throw new Error("SDK turn aborted");
                  return { data: { content: "" } };
                },
              };
            },
          } as unknown as CopilotClient;
          const adapter = yield* makeCopilotAdapter({
            instanceId,
            client,
            getModels: () => [],
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const requestOrTerminalEvent = yield* Effect.forkScoped(
            runtime.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "node.updated" ||
                  event.type === "runtime_request.updated" ||
                  event.type === "turn.terminal",
              ),
              Stream.takeUntil(
                (event) =>
                  event.type === "runtime_request.updated" || event.type === "turn.terminal",
              ),
              Stream.runCollect,
            ),
          );
          const now = yield* DateTime.now;

          const turnInput: ProviderAdapter.ProviderAdapterTurnInput = {
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project:copilot-interrupt"),
              title: "Copilot interrupt test",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: runtimePolicy.runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run:copilot-interrupt"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:copilot-interrupt"),
            rootNodeId: NodeId.make("node:copilot-interrupt"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message:copilot-interrupt"),
              text: "Request approval",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          };
          yield* runtime.startTurn(turnInput);

          const firstEvents = yield* Fiber.join(requestOrTerminalEvent);
          const firstEvent = firstEvents.find(
            (event) => event.type === "runtime_request.updated" || event.type === "turn.terminal",
          );
          expect(firstEvent).toBeDefined();
          if (!firstEvent) return;
          expect(firstEvent.type).toBe("runtime_request.updated");
          if (firstEvent.type !== "runtime_request.updated") return;
          const { id: requestId, providerTurnId } = firstEvent.runtimeRequest;
          expect(firstEvents).toContainEqual(
            expect.objectContaining({
              type: "node.updated",
              node: expect.objectContaining({ runtimeRequestId: requestId, status: "waiting" }),
            }),
          );
          expect(providerTurnId).not.toBeNull();
          if (settlement === "approve") {
            const overlapping = yield* Effect.exit(
              runtime.startTurn({
                ...turnInput,
                runId: RunId.make("run:overlapping"),
                attemptId: RunAttemptId.make("attempt:overlapping"),
              }),
            );
            expect(Exit.isFailure(overlapping)).toBe(true);
          }
          const settlementEvents = yield* Effect.forkScoped(
            runtime.events.pipe(
              Stream.filter(
                (event) =>
                  (event.type === "runtime_request.updated" &&
                    event.runtimeRequest.id === requestId &&
                    event.runtimeRequest.status === "resolved") ||
                  (event.type === "turn_item.updated" &&
                    event.turnItem.type === "approval_request" &&
                    event.turnItem.requestId === requestId &&
                    event.turnItem.status !== "waiting") ||
                  (event.type === "node.updated" &&
                    event.node.runtimeRequestId === requestId &&
                    event.node.status !== "waiting") ||
                  (event.type === "provider_turn.updated" &&
                    event.providerTurn.id === providerTurnId &&
                    event.providerTurn.status !== "running") ||
                  (event.type === "turn.terminal" && event.providerTurnId === providerTurnId),
              ),
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );

          if (settlement === "fail") {
            failTurn!();
          } else if (settlement === "approve") {
            yield* runtime.respondToRuntimeRequest({ requestId, decision: "accept" });
          } else {
            yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
          }
          if (settlement === "interrupt-delayed") {
            const overlapping = yield* Effect.exit(
              runtime.startTurn({
                ...turnInput,
                runId: RunId.make("run:after-interrupt"),
                attemptId: RunAttemptId.make("attempt:after-interrupt"),
              }),
            );
            expect(Exit.isFailure(overlapping)).toBe(true);
            finishAbortedTurn!();
          }

          const updates = yield* Fiber.join(settlementEvents);
          const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
          expect(snapshot.runtimeRequests).toMatchObject([
            {
              id: requestId,
              status: "resolved",
              decision: settlement === "approve" ? "accept" : "decline",
            },
          ]);
          expect(updates).toContainEqual(
            expect.objectContaining({
              type: "turn.terminal",
              status:
                settlement === "fail"
                  ? "failed"
                  : settlement === "approve"
                    ? "completed"
                    : "interrupted",
            }),
          );
          expect(updates).toContainEqual(
            expect.objectContaining({
              type: "provider_turn.updated",
              providerTurn: expect.objectContaining({
                status:
                  settlement === "fail"
                    ? "failed"
                    : settlement === "approve"
                      ? "completed"
                      : "interrupted",
              }),
            }),
          );
          expect(updates).toContainEqual(
            expect.objectContaining({
              type: "turn_item.updated",
              turnItem: expect.objectContaining({
                requestId,
                status: settlement === "approve" ? "completed" : "cancelled",
              }),
            }),
          );
          expect(updates).toContainEqual(
            expect.objectContaining({
              type: "node.updated",
              node: expect.objectContaining({
                runtimeRequestId: requestId,
                status: settlement === "approve" ? "completed" : "cancelled",
              }),
            }),
          );
          expect(pendingPermission).toBeDefined();
          expect(yield* Effect.promise(() => pendingPermission!)).toEqual({
            kind: settlement === "approve" ? "approve-once" : "reject",
          });
          const responseError = yield* Effect.flip(
            runtime.respondToRuntimeRequest({ requestId, decision: "accept" }),
          );
          expect(responseError).toBeInstanceOf(
            ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
          );
        }).pipe(Effect.provide(idAllocatorLayer)),
      ),
  );

  it("reports missing Copilot sign-in without requesting a model catalog", async () => {
    let modelRequests = 0;
    const result = await probeCopilotCatalog({
      getAuthStatus: async () => ({ isAuthenticated: false, authType: "gh-cli" }),
      listModels: async () => {
        modelRequests += 1;
        return [];
      },
    });

    expect(result).toMatchObject({
      status: "error",
      auth: { status: "unauthenticated", type: "gh-cli" },
      models: [],
      message: expect.stringContaining("Copilot CLI"),
    });
    expect(modelRequests).toBe(0);
  });

  it("uses the authenticated SDK catalog and preserves only Copilot-attributed models", async () => {
    const result = await probeCopilotCatalog({
      getAuthStatus: async () => ({
        isAuthenticated: true,
        authType: "gh-cli",
        login: "octocat",
        host: "https://github.com",
      }),
      listModels: async () => [
        {
          id: "copilot-model",
          name: "Copilot Model",
          provider: { id: "github-copilot", label: "GitHub Copilot", kind: "copilot" },
        },
        { id: "other-model", name: "Other", provider: { id: "loki", label: "Loki", kind: "loki" } },
      ],
    });

    expect(result).toMatchObject({
      status: "ready",
      auth: { status: "authenticated", type: "gh-cli", account: "octocat (github.com)" },
      models: [{ slug: "copilot-model", name: "Copilot Model" }],
    });
  });

  it.each([
    { permissionKind: "shell", requestKind: "command" },
    { permissionKind: "read", requestKind: "file-read" },
    { permissionKind: "write", requestKind: "file-change" },
    { permissionKind: "mcp", requestKind: "permission" },
    { permissionKind: "custom-tool", requestKind: "permission" },
    { permissionKind: "url", requestKind: "permission" },
    { permissionKind: "memory", requestKind: "permission" },
    { permissionKind: "hook", requestKind: "permission" },
  ] as const)(
    "routes $permissionKind approval and denial through T3",
    async ({ permissionKind, requestKind }) => {
      const broker = createCopilotPermissionBroker();
      const published: string[] = [];
      const approval = broker.request({
        nativeRequestId: `native-${permissionKind}`,
        runtimeRequestId: `runtime-${permissionKind}`,
        permissionKind,
        publish: (kind) => published.push(kind),
      });

      expect(published).toEqual([requestKind]);
      expect(broker.respond(`runtime-${permissionKind}`, "accept")).toBe(true);
      await expect(approval).resolves.toEqual({ kind: "approve-once" });

      const denial = broker.request({
        nativeRequestId: `native-${permissionKind}-denied`,
        runtimeRequestId: `runtime-${permissionKind}-denied`,
        permissionKind,
        publish: (kind) => published.push(kind),
      });

      expect(broker.respond(`runtime-${permissionKind}-denied`, "decline")).toBe(true);
      await expect(denial).resolves.toEqual({ kind: "reject" });
      broker.close();
    },
  );

  it("denies unknown permission categories without publishing a request", async () => {
    const broker = createCopilotPermissionBroker();
    let published = false;
    const result = broker.request({
      nativeRequestId: "native-unknown",
      runtimeRequestId: "runtime-unknown",
      permissionKind: "future-category",
      publish: () => {
        published = true;
      },
    });

    await expect(result).resolves.toEqual({ kind: "reject" });
    expect(published).toBe(false);
    broker.close();
  });

  it.each(["acceptForSession", "acceptAlways"] as const)(
    "rejects %s because the SDK bridge only supports one-time approvals",
    async (decision) => {
      const broker = createCopilotPermissionBroker();
      const approval = broker.request({
        nativeRequestId: `native-${decision}`,
        runtimeRequestId: `runtime-${decision}`,
        permissionKind: "shell",
        publish: () => undefined,
      });

      expect(broker.respond(`runtime-${decision}`, decision)).toBe(true);
      await expect(approval).resolves.toEqual({ kind: "reject" });
      broker.close();
    },
  );

  it("rejects pending permissions when the provider session stops or fails", async () => {
    const broker = createCopilotPermissionBroker();
    let settled = false;
    const pending = broker
      .request({
        nativeRequestId: "native-pending",
        runtimeRequestId: "runtime-pending",
        permissionKind: "shell",
        publish: () => undefined,
      })
      .then((result) => {
        settled = true;
        return result;
      });

    await Promise.resolve();
    expect(settled).toBe(false);

    broker.close();

    await expect(pending).resolves.toEqual({ kind: "reject" });
    expect(broker.respond("runtime-pending", "accept")).toBe(false);
  });
});
