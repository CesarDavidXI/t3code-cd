import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export class VsCodeMigrationError extends Schema.TaggedError<VsCodeMigrationError>()(
  "VsCodeMigrationError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const VsCodeMigrationScanInput = Schema.Struct({
  vscodeUserDir: Schema.optional(TrimmedNonEmptyString),
  workspaceFiles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type VsCodeMigrationScanInput = typeof VsCodeMigrationScanInput.Type;

export const VsCodeMigrationAlreadyActive = Schema.Struct({
  instructions: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  hooks: Schema.Array(Schema.String),
  mcpServers: Schema.Array(Schema.String),
});
export type VsCodeMigrationAlreadyActive = typeof VsCodeMigrationAlreadyActive.Type;

export const VsCodeMigrationMcpSource = Schema.Literals([
  "vscode-mcp-json",
  "vscode-settings-json",
]);
export type VsCodeMigrationMcpSource = typeof VsCodeMigrationMcpSource.Type;

export const VsCodeMigrationMcpTransportType = Schema.Literals(["stdio", "http", "sse"]);
export type VsCodeMigrationMcpTransportType = typeof VsCodeMigrationMcpTransportType.Type;

export const VsCodeMigrationMcpStatus = Schema.Literals([
  "ready",
  "already-in-c3",
  "already-in-copilot",
  "unsupported",
]);
export type VsCodeMigrationMcpStatus = typeof VsCodeMigrationMcpStatus.Type;

export const VsCodeMigrationMcpServerItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  originalName: TrimmedNonEmptyString,
  source: VsCodeMigrationMcpSource,
  transportType: VsCodeMigrationMcpTransportType,
  summary: Schema.String,
  status: VsCodeMigrationMcpStatus,
  reason: Schema.optional(Schema.String),
  hasSecretPlaceholders: Schema.Boolean,
});
export type VsCodeMigrationMcpServerItem = typeof VsCodeMigrationMcpServerItem.Type;

export const VsCodeMigrationInstructionTargetKind = Schema.Literals(["instruction", "agent"]);
export type VsCodeMigrationInstructionTargetKind = typeof VsCodeMigrationInstructionTargetKind.Type;

export const VsCodeMigrationInstructionStatus = Schema.Literals(["ready", "already-exists"]);
export type VsCodeMigrationInstructionStatus = typeof VsCodeMigrationInstructionStatus.Type;

export const VsCodeMigrationInstructionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  fileName: TrimmedNonEmptyString,
  sourcePath: TrimmedNonEmptyString,
  targetKind: VsCodeMigrationInstructionTargetKind,
  targetPath: TrimmedNonEmptyString,
  status: VsCodeMigrationInstructionStatus,
});
export type VsCodeMigrationInstructionItem = typeof VsCodeMigrationInstructionItem.Type;

export const VsCodeMigrationWorkspaceProjectStatus = Schema.Literals([
  "ready",
  "already-registered",
  "missing",
]);
export type VsCodeMigrationWorkspaceProjectStatus =
  typeof VsCodeMigrationWorkspaceProjectStatus.Type;

export const VsCodeMigrationWorkspaceProjectItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  workspaceFile: TrimmedNonEmptyString,
  isGitRepo: Schema.Boolean,
  status: VsCodeMigrationWorkspaceProjectStatus,
});
export type VsCodeMigrationWorkspaceProjectItem = typeof VsCodeMigrationWorkspaceProjectItem.Type;

export const VsCodeMigrationChatSessionStatus = Schema.Literals([
  "ready",
  "already-imported",
  "empty",
  "unmatched-project",
]);
export type VsCodeMigrationChatSessionStatus = typeof VsCodeMigrationChatSessionStatus.Type;

export const VsCodeMigrationChatSessionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  sourcePath: TrimmedNonEmptyString,
  workspacePath: Schema.optional(Schema.String),
  matchedProjectId: Schema.optional(ProjectId),
  matchedProjectTitle: Schema.optional(Schema.String),
  messageCount: NonNegativeInt,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  status: VsCodeMigrationChatSessionStatus,
});
export type VsCodeMigrationChatSessionItem = typeof VsCodeMigrationChatSessionItem.Type;

export const VsCodeMigrationUnsupportedKind = Schema.Literals([
  "custom-model-endpoint",
  "mcp-input-placeholder",
  "parse-warning",
]);
export type VsCodeMigrationUnsupportedKind = typeof VsCodeMigrationUnsupportedKind.Type;

export const VsCodeMigrationUnsupportedItem = Schema.Struct({
  kind: VsCodeMigrationUnsupportedKind,
  label: TrimmedNonEmptyString,
  detail: TrimmedNonEmptyString,
  sourcePath: Schema.optional(Schema.String),
});
export type VsCodeMigrationUnsupportedItem = typeof VsCodeMigrationUnsupportedItem.Type;

export const VsCodeMigrationScanResult = Schema.Struct({
  vscodeUserDir: Schema.String,
  vscodeFound: Schema.Boolean,
  copilotHomeDir: Schema.String,
  alreadyActive: VsCodeMigrationAlreadyActive,
  mcpServers: Schema.Array(VsCodeMigrationMcpServerItem),
  instructionFiles: Schema.Array(VsCodeMigrationInstructionItem),
  workspaceProjects: Schema.Array(VsCodeMigrationWorkspaceProjectItem),
  chatSessions: Schema.Array(VsCodeMigrationChatSessionItem),
  unsupported: Schema.Array(VsCodeMigrationUnsupportedItem),
});
export type VsCodeMigrationScanResult = typeof VsCodeMigrationScanResult.Type;

export const VsCodeMigrationChatSessionApplySelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  targetProjectId: Schema.optional(ProjectId),
});
export type VsCodeMigrationChatSessionApplySelection =
  typeof VsCodeMigrationChatSessionApplySelection.Type;

export const VsCodeMigrationApplyInput = Schema.Struct({
  vscodeUserDir: Schema.optional(TrimmedNonEmptyString),
  workspaceFiles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  mcpServerIds: Schema.Array(TrimmedNonEmptyString),
  instructionFileIds: Schema.Array(TrimmedNonEmptyString),
  workspaceProjectIds: Schema.Array(TrimmedNonEmptyString),
  chatSessionImports: Schema.optional(Schema.Array(VsCodeMigrationChatSessionApplySelection)),
});
export type VsCodeMigrationApplyInput = typeof VsCodeMigrationApplyInput.Type;

export const VsCodeMigrationOutcome = Schema.Literals(["imported", "skipped", "failed"]);
export type VsCodeMigrationOutcome = typeof VsCodeMigrationOutcome.Type;

export const VsCodeMigrationMcpApplyOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  outcome: VsCodeMigrationOutcome,
  detail: Schema.optional(Schema.String),
});
export type VsCodeMigrationMcpApplyOutcome = typeof VsCodeMigrationMcpApplyOutcome.Type;

export const VsCodeMigrationInstructionApplyOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  targetPath: Schema.String,
  outcome: VsCodeMigrationOutcome,
  detail: Schema.optional(Schema.String),
});
export type VsCodeMigrationInstructionApplyOutcome =
  typeof VsCodeMigrationInstructionApplyOutcome.Type;

export const VsCodeMigrationWorkspaceProjectApplyOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  path: Schema.String,
  outcome: VsCodeMigrationOutcome,
  detail: Schema.optional(Schema.String),
});
export type VsCodeMigrationWorkspaceProjectApplyOutcome =
  typeof VsCodeMigrationWorkspaceProjectApplyOutcome.Type;

export const VsCodeMigrationChatSessionApplyOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  threadId: Schema.optional(ThreadId),
  outcome: VsCodeMigrationOutcome,
  detail: Schema.optional(Schema.String),
});
export type VsCodeMigrationChatSessionApplyOutcome =
  typeof VsCodeMigrationChatSessionApplyOutcome.Type;

export const VsCodeMigrationApplyResult = Schema.Struct({
  mcpServers: Schema.Array(VsCodeMigrationMcpApplyOutcome),
  instructionFiles: Schema.Array(VsCodeMigrationInstructionApplyOutcome),
  workspaceProjects: Schema.Array(VsCodeMigrationWorkspaceProjectApplyOutcome),
  chatSessions: Schema.Array(VsCodeMigrationChatSessionApplyOutcome),
});
export type VsCodeMigrationApplyResult = typeof VsCodeMigrationApplyResult.Type;
