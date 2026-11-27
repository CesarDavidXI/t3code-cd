import { describe, expect, it } from "@effect/vitest";
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  createCopilotPermissionBroker,
  buildCopilotSessionOptions,
  applyCopilotModelSelection,
  makeCopilotAdapterV2,
  mapCopilotModels,
  resolveCopilotModel,
} from "./adapter.ts";
import { probeCopilotCatalog } from "./driver.ts";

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
              disconnect: async () => undefined,
              setModel: async () => undefined,
              abort: async () => undefined,
              sendAndWait: async () => ({ data: { content: "" } }),
            };
          },
        } as unknown as CopilotClient;
        const adapter = yield* makeCopilotAdapterV2({
          instanceId,
          client,
          getModels: () => [],
        });
        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("copilot-test-thread"),
          providerSessionId: ProviderSessionId.make("copilot-test-session"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          }),
        });

        yield* runtime.ensureThread({
          threadId: ThreadId.make("copilot-test-thread"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "C:\\repo",
          }),
        });

        expect(nativeSessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
      }).pipe(Effect.provide(IdAllocator.layer)),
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
      getAuthStatus: async () => ({ isAuthenticated: true, authType: "gh-cli" }),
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
      auth: { status: "authenticated", type: "gh-cli" },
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
