import { ProjectId, type VsCodeMigrationScanResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildApplyInput,
  countSelectedItems,
  initialSelectionFromScan,
  parseWorkspaceFilePaths,
  setChatSessionTargetProject,
  summarizeApplyResult,
  toggleSelectionId,
  totalAlreadyActiveCount,
} from "./vscodeMigrationWizard.logic";

const SAMPLE_SCAN: VsCodeMigrationScanResult = {
  vscodeUserDir: "C:\\Users\\dev\\AppData\\Roaming\\Code\\User",
  vscodeFound: true,
  copilotHomeDir: "C:\\Users\\dev\\.copilot",
  alreadyActive: {
    instructions: ["a.instructions.md"],
    agents: ["b.agent.md"],
    skills: ["skill-1"],
    hooks: [],
    mcpServers: ["existing-mcp"],
  },
  mcpServers: [
    {
      id: "mcp:vscode-mcp-json:one",
      name: "one",
      originalName: "one",
      source: "vscode-mcp-json",
      transportType: "stdio",
      summary: "npx one",
      status: "ready",
      hasSecretPlaceholders: false,
    },
    {
      id: "mcp:vscode-mcp-json:sse",
      name: "sse",
      originalName: "sse",
      source: "vscode-mcp-json",
      transportType: "sse",
      summary: "https://example.com/sse",
      status: "unsupported",
      reason: "SSE unsupported",
      hasSecretPlaceholders: false,
    },
  ],
  instructionFiles: [
    {
      id: "instruction:instruction:new.instructions.md",
      fileName: "new.instructions.md",
      sourcePath: "/src/new.instructions.md",
      targetKind: "instruction",
      targetPath: "/dst/new.instructions.md",
      status: "ready",
    },
  ],
  workspaceProjects: [
    {
      id: "project:/repo/a",
      name: "Repo A",
      path: "/repo/a",
      workspaceFile: "/ws.code-workspace",
      isGitRepo: true,
      status: "ready",
    },
  ],
  chatSessions: [
    {
      id: "chat:matched",
      sessionId: "matched",
      title: "Matched Chat",
      sourcePath: "/chat/matched.jsonl",
      matchedProjectId: ProjectId.make("proj-1"),
      matchedProjectTitle: "Project 1",
      messageCount: 4,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      status: "ready",
    },
    {
      id: "chat:unmatched",
      sessionId: "unmatched",
      title: "Empty Window Chat",
      sourcePath: "/chat/unmatched.jsonl",
      messageCount: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      status: "unmatched-project",
    },
  ],
  unsupported: [],
};

describe("vscodeMigrationWizard.logic", () => {
  it("pre-selects only ready items and leaves unmatched chats unchecked until a project is picked", () => {
    const initial = initialSelectionFromScan(SAMPLE_SCAN);
    expect([...initial.mcpServerIds]).toEqual(["mcp:vscode-mcp-json:one"]);
    expect([...initial.instructionFileIds]).toEqual([
      "instruction:instruction:new.instructions.md",
    ]);
    expect([...initial.workspaceProjectIds]).toEqual(["project:/repo/a"]);
    expect([...initial.chatSessionIds]).toEqual(["chat:matched"]);
    expect(countSelectedItems(initial)).toBe(4);
    expect(totalAlreadyActiveCount(SAMPLE_SCAN.alreadyActive)).toBe(4);

    const withTarget = setChatSessionTargetProject(
      initial,
      "chat:unmatched",
      ProjectId.make("proj-2"),
    );
    expect(withTarget.chatSessionIds.has("chat:unmatched")).toBe(true);
    expect(withTarget.chatTargetProjects["chat:unmatched"]).toBe("proj-2");

    const toggled = {
      ...withTarget,
      mcpServerIds: toggleSelectionId(withTarget.mcpServerIds, "mcp:vscode-mcp-json:one"),
    };
    expect(toggled.mcpServerIds.size).toBe(0);

    const applyInput = buildApplyInput({
      vscodeUserDir: "  C:\\custom\\User  ",
      workspaceFiles: parseWorkspaceFilePaths(" C:\\a.code-workspace \n\n C:\\b.code-workspace "),
      selection: toggled,
    });
    expect(applyInput.vscodeUserDir).toBe("C:\\custom\\User");
    expect(applyInput.workspaceFiles).toEqual(["C:\\a.code-workspace", "C:\\b.code-workspace"]);
    expect(applyInput.chatSessionImports).toEqual([
      { id: "chat:matched", targetProjectId: "proj-1" },
      { id: "chat:unmatched", targetProjectId: "proj-2" },
    ]);
  });

  it("summarizes apply outcomes across all categories", () => {
    const summary = summarizeApplyResult({
      mcpServers: [{ id: "1", name: "a", outcome: "imported" }],
      instructionFiles: [{ id: "2", targetPath: "/x", outcome: "skipped" }],
      workspaceProjects: [{ id: "3", name: "p", path: "/p", outcome: "failed" }],
      chatSessions: [{ id: "4", title: "c", outcome: "imported" }],
    });
    expect(summary).toEqual({ imported: 2, skipped: 1, failed: 1 });
  });
});
