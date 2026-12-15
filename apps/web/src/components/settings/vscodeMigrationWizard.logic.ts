import type {
  ProjectId,
  VsCodeMigrationAlreadyActive,
  VsCodeMigrationApplyInput,
  VsCodeMigrationApplyResult,
  VsCodeMigrationScanResult,
} from "@t3tools/contracts";

export type VsCodeMigrationWizardStep = "scan" | "review" | "applying" | "results";

export interface VsCodeMigrationSelectionState {
  readonly mcpServerIds: ReadonlySet<string>;
  readonly instructionFileIds: ReadonlySet<string>;
  readonly workspaceProjectIds: ReadonlySet<string>;
  readonly chatSessionIds: ReadonlySet<string>;
  readonly chatTargetProjects: Readonly<Record<string, ProjectId>>;
}

export function initialSelectionFromScan(
  scan: VsCodeMigrationScanResult,
): VsCodeMigrationSelectionState {
  const chatTargetProjects: Record<string, ProjectId> = {};
  const chatSessionIds = new Set<string>();
  for (const session of scan.chatSessions) {
    if (session.matchedProjectId !== undefined) {
      chatTargetProjects[session.id] = session.matchedProjectId;
    }
    if (session.status === "ready") {
      chatSessionIds.add(session.id);
    }
  }
  return {
    mcpServerIds: new Set(
      scan.mcpServers.filter((item) => item.status === "ready").map((item) => item.id),
    ),
    instructionFileIds: new Set(
      scan.instructionFiles.filter((item) => item.status === "ready").map((item) => item.id),
    ),
    workspaceProjectIds: new Set(
      scan.workspaceProjects.filter((item) => item.status === "ready").map((item) => item.id),
    ),
    chatSessionIds,
    chatTargetProjects,
  };
}

export function toggleSelectionId(current: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(current);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

export function setChatSessionTargetProject(
  state: VsCodeMigrationSelectionState,
  chatId: string,
  projectId: ProjectId | undefined,
): VsCodeMigrationSelectionState {
  const nextTargets = { ...state.chatTargetProjects };
  const nextChatIds = new Set(state.chatSessionIds);
  if (projectId === undefined) {
    delete nextTargets[chatId];
    nextChatIds.delete(chatId);
  } else {
    nextTargets[chatId] = projectId;
    nextChatIds.add(chatId);
  }
  return {
    ...state,
    chatSessionIds: nextChatIds,
    chatTargetProjects: nextTargets,
  };
}

export function countSelectedItems(state: VsCodeMigrationSelectionState): number {
  return (
    state.mcpServerIds.size +
    state.instructionFileIds.size +
    state.workspaceProjectIds.size +
    state.chatSessionIds.size
  );
}

export function parseWorkspaceFilePaths(raw: string): Array<string> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function buildApplyInput(input: {
  readonly vscodeUserDir?: string;
  readonly workspaceFiles: ReadonlyArray<string>;
  readonly selection: VsCodeMigrationSelectionState;
}): VsCodeMigrationApplyInput {
  const trimmedDir = input.vscodeUserDir?.trim();
  const chatSessionImports = [...input.selection.chatSessionIds].map((id) => {
    const targetProjectId = input.selection.chatTargetProjects[id];
    return targetProjectId !== undefined ? { id, targetProjectId } : { id };
  });
  return {
    ...(trimmedDir ? { vscodeUserDir: trimmedDir } : {}),
    ...(input.workspaceFiles.length > 0 ? { workspaceFiles: [...input.workspaceFiles] } : {}),
    mcpServerIds: [...input.selection.mcpServerIds],
    instructionFileIds: [...input.selection.instructionFileIds],
    workspaceProjectIds: [...input.selection.workspaceProjectIds],
    ...(chatSessionImports.length > 0 ? { chatSessionImports } : {}),
  };
}

export function summarizeApplyResult(result: VsCodeMigrationApplyResult): {
  readonly imported: number;
  readonly skipped: number;
  readonly failed: number;
} {
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const all = [
    ...result.mcpServers,
    ...result.instructionFiles,
    ...result.workspaceProjects,
    ...result.chatSessions,
  ];
  for (const item of all) {
    if (item.outcome === "imported") imported += 1;
    else if (item.outcome === "skipped") skipped += 1;
    else failed += 1;
  }
  return { imported, skipped, failed };
}

export function totalAlreadyActiveCount(alreadyActive: VsCodeMigrationAlreadyActive): number {
  return (
    alreadyActive.instructions.length +
    alreadyActive.agents.length +
    alreadyActive.skills.length +
    alreadyActive.hooks.length +
    alreadyActive.mcpServers.length
  );
}
