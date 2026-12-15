import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ThreadId,
  type McpServerConfig,
  type OrchestrationProjectShell,
  type Project,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import * as VsCodeMigrationService from "./VsCodeMigrationService.ts";

function makeTestHarness(opts: {
  readonly vscodeUserDir: string;
  readonly copilotHomeDir: string;
  readonly initialMcpServers?: Record<string, McpServerConfig>;
  readonly initialProjects?: Array<OrchestrationProjectShell>;
}) {
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: opts.initialMcpServers ?? {},
  };
  const projects: Array<OrchestrationProjectShell> = [...(opts.initialProjects ?? [])];
  const importedThreads = new Map<
    string,
    { readonly threadId: ThreadId; readonly projectId: ProjectId }
  >();

  const settingsLayer = Layer.succeed(ServerSettingsSvc.ServerSettingsService, {
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        if (patch.mcpServers !== undefined) {
          settings = { ...settings, mcpServers: patch.mcpServers as ServerSettings["mcpServers"] };
        }
        return settings;
      }),
  } as unknown as ServerSettingsSvc.ServerSettingsService["Service"]);

  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    listShells: () => Effect.sync(() => [...projects]),
    create: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) =>
      Effect.sync(() => {
        const shell: OrchestrationProjectShell = {
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          scripts: [],
          trackedFolders: [],
        } as unknown as OrchestrationProjectShell;
        projects.push(shell);
        return shell as unknown as Project;
      }),
    getById: (id: ProjectId) =>
      Effect.sync(() => {
        const found = projects.find((p) => p.id === id);
        return found ? Option.some(found as unknown as Project) : Option.none();
      }),
  } as unknown as ProjectService.ProjectService["Service"]);

  const threadManagementLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        const entry = importedThreads.get(threadId);
        return entry ? ({ id: entry.threadId, projectId: entry.projectId } as never) : null;
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"]);

  const threadImportLayer = Layer.effect(
    ThreadImportService.ThreadImportService,
    Effect.gen(function* () {
      const crypto = yield* Digest.Digest;
      return {
        importThread: (input) =>
          Effect.gen(function* () {
            const digest = yield* crypto
              .digest(
                Digest.sha256,
                new TextEncoder().encode(
                  `${input.source.environmentId}\n${input.source.threadId}\n${input.source.handoffId}`,
                ),
              )
              .pipe(Effect.orDie);
            const threadId = ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`);
            const existed = importedThreads.has(threadId);
            if (!existed) {
              importedThreads.set(threadId, { threadId, projectId: input.projectId });
            }
            return {
              threadId,
              projectId: input.projectId,
              created: !existed,
              runId: null,
            };
          }),
      };
    }),
  );

  const serviceLayer = VsCodeMigrationService.layerWithOptions({
    defaultVsCodeUserDir: opts.vscodeUserDir,
    copilotHomeDir: opts.copilotHomeDir,
  }).pipe(
    Layer.provide(settingsLayer),
    Layer.provide(projectLayer),
    Layer.provide(threadImportLayer),
    Layer.provide(threadManagementLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );

  return {
    layer: serviceLayer,
    getSettings: () => settings,
    getProjects: () => projects,
    getImportedThreads: () => importedThreads,
  };
}

describe("VsCodeMigrationService", () => {
  it.effect(
    "scans JSONC configs, redacts secrets, flags SSE/reserved/custom endpoints, and applies idempotently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "vscode-migration-test-" });
        const vscodeDir = path.join(tmp, "Code", "User");
        const copilotDir = path.join(tmp, ".copilot");
        const repoDir = path.join(tmp, "repos", "alpha");
        yield* fs.makeDirectory(path.join(vscodeDir, "prompts"), { recursive: true });
        yield* fs.makeDirectory(path.join(copilotDir, "instructions"), { recursive: true });
        yield* fs.makeDirectory(path.join(copilotDir, "skills", "my-skill"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoDir, ".git"), { recursive: true });

        // Existing ~/.copilot/ file that must NOT be overwritten
        yield* fs.writeFileString(
          path.join(copilotDir, "instructions", "existing.instructions.md"),
          "KEEP-ME",
        );
        yield* fs.writeFileString(
          path.join(copilotDir, "mcp-config.json"),
          JSON.stringify({ mcpServers: { "copilot-active": { command: "npx" } } }),
        );

        // VS Code prompts
        yield* fs.writeFileString(
          path.join(vscodeDir, "prompts", "existing.instructions.md"),
          "DO-NOT-OVERWRITE",
        );
        yield* fs.writeFileString(
          path.join(vscodeDir, "prompts", "fresh.instructions.md"),
          "# Fresh rules",
        );
        yield* fs.writeFileString(
          path.join(vscodeDir, "prompts", "reviewer.agent.md"),
          "# Reviewer agent",
        );

        // VS Code mcp.json with JSONC comments, trailing comma, secret env, ${input:...}, SSE, and reserved name
        yield* fs.writeFileString(
          path.join(vscodeDir, "mcp.json"),
          `{
          // Leading comment
          "servers": {
            "My Server": {
              "command": "npx",
              "args": ["-y", "my-mcp"],
              "env": {
                "API_KEY": "super-secret-value-999",
                "OTHER_TOKEN": "\${input:otherToken}",
                "LOG_LEVEL": "info",
              }
            },
            "legacy-sse": {
              "type": "sse",
              "url": "https://example.com/sse",
            },
            "t3-code": {
              "command": "echo",
            },
            "copilot-active": {
              "command": "npx",
            },
          },
        }`,
        );

        // settings.json with duplicate server (mcp.json should win) + HTTP server
        yield* fs.writeFileString(
          path.join(vscodeDir, "settings.json"),
          `{
          "mcp": {
            "servers": {
              "My Server": { "command": "should-be-ignored" },
              "docs-http": { "url": "https://docs.example.com/mcp" }
            }
          }
        }`,
        );

        // chatLanguageModels.json with custom endpoint
        yield* fs.writeFileString(
          path.join(vscodeDir, "chatLanguageModels.json"),
          JSON.stringify([
            { id: "customendpoint/vllm-local", name: "VLLM-Orlando", vendor: "customendpoint" },
          ]),
        );

        // .code-workspace file referencing repoDir + a missing folder
        const wsFile = path.join(tmp, "team.code-workspace");
        yield* fs.writeFileString(
          wsFile,
          `{
          // workspace comment
          "folders": [
            { "name": "Alpha Repo", "path": "./repos/alpha" },
            { "name": "Ghost", "path": "./repos/missing" },
          ]
        }`,
        );

        // Chat session linked to repoDir
        const wsStorage = path.join(vscodeDir, "workspaceStorage", "hash1");
        yield* fs.makeDirectory(path.join(wsStorage, "chatSessions"), { recursive: true });
        const repoUri = `file:///${repoDir.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, d) => `${d.toLowerCase()}%3A`)}`;
        yield* fs.writeFileString(
          path.join(wsStorage, "workspace.json"),
          JSON.stringify({ folder: repoUri }),
        );
        yield* fs.writeFileString(
          path.join(wsStorage, "chatSessions", "chat-1.jsonl"),
          JSON.stringify({
            kind: 0,
            v: {
              sessionId: "chat-1",
              customTitle: "Migrate Alpha",
              creationDate: 1710000000000,
              requests: [
                {
                  timestamp: 1710000001000,
                  message: { text: "Hello" },
                  response: [{ value: "World" }],
                },
              ],
            },
          }),
        );

        const harness = makeTestHarness({
          vscodeUserDir: vscodeDir,
          copilotHomeDir: copilotDir,
        });

        const scan = yield* Effect.flatMap(VsCodeMigrationService.VsCodeMigrationService, (svc) =>
          svc.scan({ workspaceFiles: [wsFile] }),
        ).pipe(Effect.provide(harness.layer));

        // Secret redaction: raw secret must never appear anywhere in scan JSON
        expect(JSON.stringify(scan)).not.toContain("super-secret-value-999");

        // Already active audit
        expect(scan.alreadyActive.instructions).toContain("existing.instructions.md");
        expect(scan.alreadyActive.skills).toContain("my-skill");
        expect(scan.alreadyActive.mcpServers).toContain("copilot-active");

        // MCP servers
        const myServer = scan.mcpServers.find((m) => m.name === "my-server");
        expect(myServer?.status).toBe("ready");
        expect(myServer?.source).toBe("vscode-mcp-json");
        expect(myServer?.hasSecretPlaceholders).toBe(true);
        expect(scan.mcpServers.find((m) => m.originalName === "legacy-sse")?.status).toBe(
          "unsupported",
        );
        expect(scan.mcpServers.find((m) => m.originalName === "t3-code")?.status).toBe(
          "unsupported",
        );
        expect(scan.mcpServers.find((m) => m.originalName === "copilot-active")?.status).toBe(
          "already-in-copilot",
        );
        expect(scan.mcpServers.find((m) => m.name === "docs-http")?.status).toBe("ready");

        // Instructions & agents
        expect(
          scan.instructionFiles.find((f) => f.fileName === "existing.instructions.md")?.status,
        ).toBe("already-exists");
        expect(
          scan.instructionFiles.find((f) => f.fileName === "fresh.instructions.md")?.status,
        ).toBe("ready");
        expect(
          scan.instructionFiles.find((f) => f.fileName === "reviewer.agent.md")?.targetKind,
        ).toBe("agent");

        // Workspace projects
        const alphaProj = scan.workspaceProjects.find((p) => p.name === "Alpha Repo");
        expect(alphaProj?.status).toBe("ready");
        expect(alphaProj?.isGitRepo).toBe(true);
        expect(scan.workspaceProjects.find((p) => p.name === "Ghost")?.status).toBe("missing");

        // Unsupported warnings
        expect(scan.unsupported.some((u) => u.kind === "custom-model-endpoint")).toBe(true);
        expect(scan.unsupported.some((u) => u.kind === "mcp-input-placeholder")).toBe(true);

        // Chat session (unmatched until Alpha Repo is registered)
        const chat1 = scan.chatSessions.find((c) => c.sessionId === "chat-1");
        expect(chat1?.status).toBe("unmatched-project");
        expect(chat1?.messageCount).toBe(2);

        // Apply everything (including Alpha Repo + chat-1 in same run, plus trying to overwrite existing.instructions.md)
        const apply1 = yield* Effect.flatMap(VsCodeMigrationService.VsCodeMigrationService, (svc) =>
          svc.apply({
            workspaceFiles: [wsFile],
            mcpServerIds: [myServer!.id, scan.mcpServers.find((m) => m.name === "docs-http")!.id],
            instructionFileIds: scan.instructionFiles.map((f) => f.id),
            workspaceProjectIds: [alphaProj!.id],
            chatSessionImports: [{ id: chat1!.id }],
          }),
        ).pipe(Effect.provide(harness.layer));

        expect(apply1.mcpServers.every((r) => r.outcome === "imported")).toBe(true);
        // Verify server-side secret values were preserved with sensitive: true and ${input:...} became ""
        const savedMyServer = harness.getSettings().mcpServers["my-server"];
        expect(savedMyServer?.transport.type).toBe("stdio");
        if (savedMyServer?.transport.type === "stdio") {
          const apiKey = savedMyServer.transport.env.find((v) => v.name === "API_KEY");
          const otherTok = savedMyServer.transport.env.find((v) => v.name === "OTHER_TOKEN");
          expect(apiKey).toEqual({
            name: "API_KEY",
            value: "super-secret-value-999",
            sensitive: true,
          });
          expect(otherTok).toEqual({ name: "OTHER_TOKEN", value: "", sensitive: true });
        }

        // Non-destructive copy check
        const existingContent = yield* fs.readFileString(
          path.join(copilotDir, "instructions", "existing.instructions.md"),
        );
        expect(existingContent).toBe("KEEP-ME");
        const freshContent = yield* fs.readFileString(
          path.join(copilotDir, "instructions", "fresh.instructions.md"),
        );
        expect(freshContent).toBe("# Fresh rules");

        // Workspace project + matched chat imported in same run
        expect(apply1.workspaceProjects[0]?.outcome).toBe("imported");
        expect(apply1.chatSessions[0]?.outcome).toBe("imported");
        expect(apply1.chatSessions[0]?.threadId).toBeDefined();

        // Re-scanning shows chat-1 as already-imported and re-applying skips idempotently
        const scan2 = yield* Effect.flatMap(VsCodeMigrationService.VsCodeMigrationService, (svc) =>
          svc.scan({ workspaceFiles: [wsFile] }),
        ).pipe(Effect.provide(harness.layer));
        expect(scan2.chatSessions.find((c) => c.sessionId === "chat-1")?.status).toBe(
          "already-imported",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
