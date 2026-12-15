import * as NodeOS from "node:os";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  McpServerName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  VsCodeMigrationError,
  defaultInstanceIdForDriver,
  mcpServerTransportSummary,
  resolveProviderInstanceEnabled,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
  type ModelSelection,
  type ServerSettings as ServerSettingsValue,
  type VsCodeMigrationAlreadyActive,
  type VsCodeMigrationApplyInput,
  type VsCodeMigrationApplyResult,
  type VsCodeMigrationChatSessionApplyOutcome,
  type VsCodeMigrationChatSessionItem,
  type VsCodeMigrationInstructionApplyOutcome,
  type VsCodeMigrationInstructionItem,
  type VsCodeMigrationMcpApplyOutcome,
  type VsCodeMigrationMcpServerItem,
  type VsCodeMigrationMcpSource,
  type VsCodeMigrationScanInput,
  type VsCodeMigrationScanResult,
  type VsCodeMigrationUnsupportedItem,
  type VsCodeMigrationWorkspaceProjectApplyOutcome,
  type VsCodeMigrationWorkspaceProjectItem,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  discoverVsCodeChatSessions,
  type ParsedVsCodeChatSession,
} from "./VsCodeChatSessionParser.ts";

const VSCODE_IMPORT_ENVIRONMENT_ID = EnvironmentId.make("vscode-import");
const VSCODE_IMPORT_HANDOFF_ID = "vscode-migration";
const SENSITIVE_VAR_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i;
const INPUT_PLACEHOLDER_PATTERN = /\$\{input:[^}]+\}/;
const RESERVED_MCP_NAMES = new Set(["t3-code", "t3-code-direct"]);
const decodeMcpServerName = Schema.decodeUnknownOption(McpServerName);

export interface VsCodeMigrationServiceOptions {
  readonly defaultVsCodeUserDir?: string;
  readonly copilotHomeDir?: string;
}

export class VsCodeMigrationService extends Context.Service<
  VsCodeMigrationService,
  {
    readonly scan: (
      input: VsCodeMigrationScanInput,
    ) => Effect.Effect<VsCodeMigrationScanResult, VsCodeMigrationError>;
    readonly apply: (
      input: VsCodeMigrationApplyInput,
    ) => Effect.Effect<VsCodeMigrationApplyResult, VsCodeMigrationError>;
  }
>()("t3/vscodeMigration/VsCodeMigrationService") {}

interface ScannedMcpServer {
  readonly item: VsCodeMigrationMcpServerItem;
  readonly config?: McpServerConfig;
}

interface InternalScanState {
  readonly result: VsCodeMigrationScanResult;
  readonly mcpById: ReadonlyMap<string, ScannedMcpServer>;
  readonly instructionsById: ReadonlyMap<string, VsCodeMigrationInstructionItem>;
  readonly workspaceProjectsById: ReadonlyMap<string, VsCodeMigrationWorkspaceProjectItem>;
  readonly chatSessionsById: ReadonlyMap<
    string,
    {
      readonly item: VsCodeMigrationChatSessionItem;
      readonly parsed: ParsedVsCodeChatSession;
    }
  >;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function defaultVsCodeUserDirForPlatform(path: Path.Path, platform: NodeJS.Platform): string {
  const home = NodeOS.homedir();
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    return path.join(appData, "Code", "User");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Code", "User");
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(xdgConfig, "Code", "User");
}

function isSafeBasename(fileName: string): boolean {
  if (fileName.length === 0 || fileName === "." || fileName === "..") return false;
  return !fileName.includes("/") && !fileName.includes("\\") && !fileName.includes("..");
}

function sanitizeMcpServerName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
}

function parseJsoncStrict(
  text: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string } {
  const errors: Array<ParseError> = [];
  const value: unknown = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    return { ok: false, reason: `Malformed JSONC (${errors.length} syntax issue(s))` };
  }
  return { ok: true, value };
}

function parseMcpVariables(
  record: unknown,
  serverLabel: string,
  sourcePath: string,
  unsupported: Array<VsCodeMigrationUnsupportedItem>,
): { readonly variables: Array<McpServerVariable>; readonly hasSecretPlaceholders: boolean } {
  const variables: Array<McpServerVariable> = [];
  let hasSecretPlaceholders = false;
  if (!isRecord(record)) return { variables, hasSecretPlaceholders };
  for (const [name, rawVal] of Object.entries(record)) {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) continue;
    const strVal =
      typeof rawVal === "string"
        ? rawVal
        : typeof rawVal === "number" || typeof rawVal === "boolean"
          ? String(rawVal)
          : undefined;
    if (strVal === undefined) continue;
    if (INPUT_PLACEHOLDER_PATTERN.test(strVal)) {
      hasSecretPlaceholders = true;
      variables.push({ name: trimmedName, value: "", sensitive: true });
      unsupported.push({
        kind: "mcp-input-placeholder",
        label: `${serverLabel} (${trimmedName})`,
        detail:
          "Uses a VS Code ${input:...} prompt. After importing, fill in this secret in Settings → Tools.",
        sourcePath,
      });
    } else if (SENSITIVE_VAR_PATTERN.test(trimmedName)) {
      variables.push({ name: trimmedName, value: strVal, sensitive: true });
    } else {
      variables.push({ name: trimmedName, value: strVal, sensitive: false });
    }
  }
  return { variables, hasSecretPlaceholders };
}

function parseVsCodeMcpEntry(input: {
  readonly originalName: string;
  readonly entry: unknown;
  readonly source: VsCodeMigrationMcpSource;
  readonly sourcePath: string;
  readonly c3Names: ReadonlySet<string>;
  readonly copilotNames: ReadonlySet<string>;
  readonly unsupported: Array<VsCodeMigrationUnsupportedItem>;
}): ScannedMcpServer | undefined {
  if (!isRecord(input.entry)) return undefined;

  const rawLower = input.originalName.trim().toLowerCase();
  const sanitized = sanitizeMcpServerName(input.originalName);
  const decodedName = decodeMcpServerName(sanitized);
  const id = `mcp:${input.source}:${input.originalName}`;

  const rawType = typeof input.entry.type === "string" ? input.entry.type.toLowerCase() : undefined;
  const command = typeof input.entry.command === "string" ? input.entry.command.trim() : undefined;
  const url =
    typeof input.entry.url === "string"
      ? input.entry.url.trim()
      : typeof input.entry.serverUrl === "string"
        ? input.entry.serverUrl.trim()
        : typeof input.entry.httpUrl === "string"
          ? input.entry.httpUrl.trim()
          : undefined;

  if (rawType === "sse") {
    return {
      item: {
        id,
        name: Option.isSome(decodedName) ? decodedName.value : sanitized,
        originalName: input.originalName,
        source: input.source,
        transportType: "sse",
        summary: url ?? "(sse)",
        status: "unsupported",
        reason: "SSE transport is not supported by C3 Code; use Streamable HTTP or stdio.",
        hasSecretPlaceholders: false,
      },
    };
  }

  let transportType: "stdio" | "http";
  let transport: McpServerTransport | undefined;
  let summary = "";
  let unsupportedReason: string | undefined;
  let hasSecretPlaceholders = false;

  if (command !== undefined && command.length > 0) {
    transportType = "stdio";
    const args = Array.isArray(input.entry.args)
      ? input.entry.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    summary = [command, ...args].join(" ");
    if (
      INPUT_PLACEHOLDER_PATTERN.test(command) ||
      args.some((arg) => INPUT_PLACEHOLDER_PATTERN.test(arg))
    ) {
      unsupportedReason = "Contains VS Code ${input:...} placeholder in command or args.";
    } else {
      const parsedVars = parseMcpVariables(
        input.entry.env,
        input.originalName,
        input.sourcePath,
        input.unsupported,
      );
      hasSecretPlaceholders = parsedVars.hasSecretPlaceholders;
      transport = { type: "stdio", command, args, env: parsedVars.variables };
    }
  } else if (url !== undefined && url.length > 0) {
    transportType = "http";
    summary = url;
    if (INPUT_PLACEHOLDER_PATTERN.test(url)) {
      unsupportedReason = "Contains VS Code ${input:...} placeholder in URL.";
    } else {
      const parsedVars = parseMcpVariables(
        input.entry.headers,
        input.originalName,
        input.sourcePath,
        input.unsupported,
      );
      hasSecretPlaceholders = parsedVars.hasSecretPlaceholders;
      transport = { type: "http", url, headers: parsedVars.variables };
    }
  } else {
    return undefined;
  }

  if (RESERVED_MCP_NAMES.has(rawLower) || RESERVED_MCP_NAMES.has(sanitized)) {
    unsupportedReason = `"${input.originalName}" is reserved for C3 Code.`;
  } else if (Option.isNone(decodedName)) {
    unsupportedReason = `Server name "${input.originalName}" cannot be converted to a valid MCP server key.`;
  }

  if (unsupportedReason !== undefined || transport === undefined || Option.isNone(decodedName)) {
    return {
      item: {
        id,
        name: Option.isSome(decodedName) ? decodedName.value : sanitized,
        originalName: input.originalName,
        source: input.source,
        transportType,
        summary,
        status: "unsupported",
        reason: unsupportedReason ?? "Unsupported MCP server configuration.",
        hasSecretPlaceholders,
      },
    };
  }

  const validName = decodedName.value;
  const alreadyInC3 = input.c3Names.has(validName);
  const alreadyInCopilot =
    input.copilotNames.has(validName) || input.copilotNames.has(input.originalName);

  const status = alreadyInC3 ? "already-in-c3" : alreadyInCopilot ? "already-in-copilot" : "ready";

  const reason =
    status === "already-in-c3"
      ? "Already registered in C3 Code settings."
      : status === "already-in-copilot"
        ? "Already active via ~/.copilot/mcp-config.json."
        : undefined;

  return {
    item: {
      id,
      name: validName,
      originalName: input.originalName,
      source: input.source,
      transportType,
      summary: mcpServerTransportSummary(transport),
      status,
      ...(reason !== undefined ? { reason } : {}),
      hasSecretPlaceholders,
    },
    config: {
      enabled: input.entry.disabled !== true && input.entry.enabled !== false,
      transport,
    },
  };
}

function collectInstructionLocationDirs(rawLocations: unknown): Array<string> {
  const dirs: Array<string> = [];
  if (Array.isArray(rawLocations)) {
    for (const item of rawLocations) {
      if (typeof item === "string" && item.trim().length > 0) {
        dirs.push(item.trim());
      }
    }
  } else if (isRecord(rawLocations)) {
    for (const [key, enabled] of Object.entries(rawLocations)) {
      if (enabled !== true) continue;
      const trimmed = key.trim();
      if (trimmed.length === 0) continue;
      dirs.push(trimmed);
    }
  }
  return dirs;
}

function pickImportModelSelection(settings: ServerSettingsValue): ModelSelection {
  // Prefer an enabled Copilot instance (ACP or built-in) when present.
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    if (!resolveProviderInstanceEnabled(instance)) continue;
    if (instance.driver === "copilot" || instanceId.toLowerCase().includes("copilot")) {
      return {
        instanceId: ProviderInstanceId.make(instanceId),
        model: DEFAULT_MODEL,
      };
    }
  }
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    if (resolveProviderInstanceEnabled(instance)) {
      return {
        instanceId: ProviderInstanceId.make(instanceId),
        model: DEFAULT_MODEL,
      };
    }
  }
  return {
    instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("copilot")),
    model: DEFAULT_MODEL,
  };
}

export const make = Effect.fn("VsCodeMigrationService.make")(function* (
  options?: VsCodeMigrationServiceOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const crypto = yield* Digest.Digest;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectService = yield* ProjectService.ProjectService;
  const threadImport = yield* ThreadImportService.ThreadImportService;
  const threadManagement = yield* ThreadManagement.ThreadManagementService;

  const copilotHomeDir = options?.copilotHomeDir ?? path.join(NodeOS.homedir(), ".copilot");
  const defaultVsCodeUserDir =
    options?.defaultVsCodeUserDir ?? defaultVsCodeUserDirForPlatform(path, platform);

  const deterministicThreadId = (sessionId: string) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${VSCODE_IMPORT_ENVIRONMENT_ID}\n${sessionId}\n${VSCODE_IMPORT_HANDOFF_ID}`,
        ),
      )
      .pipe(
        Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
        Effect.orDie,
      );

  const readDirSorted = (dirPath: string) =>
    fs.readDirectory(dirPath).pipe(
      Effect.map((entries) => [...entries].sort((a, b) => a.localeCompare(b))),
      Effect.orElseSucceed(() => [] as Array<string>),
    );

  const scanInternal = Effect.fn("VsCodeMigrationService.scanInternal")(function* (
    input: VsCodeMigrationScanInput,
  ) {
    const vscodeUserDir = input.vscodeUserDir ?? defaultVsCodeUserDir;
    let vscodeFound = false;

    const dirStat = yield* fs.stat(vscodeUserDir).pipe(Effect.orElseSucceed(() => undefined));
    if (input.vscodeUserDir !== undefined) {
      if (dirStat === undefined || dirStat.type !== "Directory") {
        return yield* new VsCodeMigrationError({
          message: `VS Code User directory does not exist: ${vscodeUserDir}`,
        });
      }
      vscodeFound = true;
    } else {
      vscodeFound = dirStat !== undefined && dirStat.type === "Directory";
    }

    // Validate caller-supplied .code-workspace paths.
    const explicitWorkspaceFiles: Array<string> = [];
    for (const wsFile of input.workspaceFiles ?? []) {
      if (!wsFile.toLowerCase().endsWith(".code-workspace")) {
        return yield* new VsCodeMigrationError({
          message: `Workspace file must end with .code-workspace: ${wsFile}`,
        });
      }
      const wsStat = yield* fs.stat(wsFile).pipe(Effect.orElseSucceed(() => undefined));
      if (wsStat === undefined || wsStat.type !== "File") {
        return yield* new VsCodeMigrationError({
          message: `Workspace file does not exist: ${wsFile}`,
        });
      }
      explicitWorkspaceFiles.push(path.resolve(wsFile));
    }

    const currentSettings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VsCodeMigrationError({
            message: "Failed to read C3 Code server settings.",
            cause,
          }),
      ),
    );
    const existingProjects = yield* projectService.listShells().pipe(
      Effect.mapError(
        (cause) =>
          new VsCodeMigrationError({
            message: "Failed to list C3 Code projects.",
            cause,
          }),
      ),
    );
    const existingProjectByNormalizedPath = new Map(
      existingProjects.map((project) => [
        normalizeProjectPathForComparison(project.workspaceRoot),
        project,
      ]),
    );

    // 1. Audit ~/.copilot/ + C3 Code already-active items.
    const copilotInstructions = yield* readDirSorted(path.join(copilotHomeDir, "instructions"));
    const copilotAgents = yield* readDirSorted(path.join(copilotHomeDir, "agents"));
    const copilotSkills = yield* readDirSorted(path.join(copilotHomeDir, "skills"));
    const copilotHooks = yield* readDirSorted(path.join(copilotHomeDir, "hooks"));

    const copilotMcpNames = new Set<string>();
    const copilotMcpPath = path.join(copilotHomeDir, "mcp-config.json");
    const copilotMcpText = yield* fs
      .readFileString(copilotMcpPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (copilotMcpText !== undefined) {
      const parsed = parseJsoncStrict(copilotMcpText);
      if (parsed.ok && isRecord(parsed.value) && isRecord(parsed.value.mcpServers)) {
        for (const name of Object.keys(parsed.value.mcpServers)) {
          copilotMcpNames.add(name);
        }
      }
    }

    const c3McpNames = new Set(Object.keys(currentSettings.mcpServers));
    const allActiveMcpNames = [...new Set([...copilotMcpNames, ...c3McpNames])].sort((a, b) =>
      a.localeCompare(b),
    );

    const alreadyActive: VsCodeMigrationAlreadyActive = {
      instructions: copilotInstructions,
      agents: copilotAgents,
      skills: copilotSkills,
      hooks: copilotHooks,
      mcpServers: allActiveMcpNames,
    };

    const unsupported: Array<VsCodeMigrationUnsupportedItem> = [];
    const mcpById = new Map<string, ScannedMcpServer>();
    const mcpServers: Array<VsCodeMigrationMcpServerItem> = [];
    const instructionsById = new Map<string, VsCodeMigrationInstructionItem>();
    const instructionFiles: Array<VsCodeMigrationInstructionItem> = [];
    const workspaceProjectsById = new Map<string, VsCodeMigrationWorkspaceProjectItem>();
    const workspaceProjects: Array<VsCodeMigrationWorkspaceProjectItem> = [];
    const chatSessionsById = new Map<
      string,
      {
        readonly item: VsCodeMigrationChatSessionItem;
        readonly parsed: ParsedVsCodeChatSession;
      }
    >();
    const chatSessions: Array<VsCodeMigrationChatSessionItem> = [];

    if (!vscodeFound && explicitWorkspaceFiles.length === 0) {
      return {
        result: {
          vscodeUserDir,
          vscodeFound,
          copilotHomeDir,
          alreadyActive,
          mcpServers,
          instructionFiles,
          workspaceProjects,
          chatSessions,
          unsupported,
        },
        mcpById,
        instructionsById,
        workspaceProjectsById,
        chatSessionsById,
      } satisfies InternalScanState;
    }

    // 2. Parse VS Code settings.json and mcp.json.
    let settingsObj: Record<string, unknown> = {};
    const settingsJsonPath = path.join(vscodeUserDir, "settings.json");
    if (vscodeFound) {
      const settingsText = yield* fs
        .readFileString(settingsJsonPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (settingsText !== undefined) {
        const parsed = parseJsoncStrict(settingsText);
        if (!parsed.ok) {
          unsupported.push({
            kind: "parse-warning",
            label: "settings.json",
            detail: parsed.reason,
            sourcePath: settingsJsonPath,
          });
        } else if (isRecord(parsed.value)) {
          settingsObj = parsed.value;
        }
      }
    }

    const seenMcpNames = new Set<string>();
    const addMcpRecords = (
      serversObj: unknown,
      source: VsCodeMigrationMcpSource,
      sourcePath: string,
    ) => {
      if (!isRecord(serversObj)) return;
      for (const [originalName, entry] of Object.entries(serversObj)) {
        const dedupeKey = sanitizeMcpServerName(originalName) || originalName.toLowerCase();
        if (seenMcpNames.has(dedupeKey)) continue;
        const parsed = parseVsCodeMcpEntry({
          originalName,
          entry,
          source,
          sourcePath,
          c3Names: c3McpNames,
          copilotNames: copilotMcpNames,
          unsupported,
        });
        if (parsed === undefined) continue;
        seenMcpNames.add(dedupeKey);
        mcpById.set(parsed.item.id, parsed);
        mcpServers.push(parsed.item);
      }
    };

    // mcp.json takes precedence over settings.json mcp.servers.
    if (vscodeFound) {
      const mcpJsonPath = path.join(vscodeUserDir, "mcp.json");
      const mcpText = yield* fs
        .readFileString(mcpJsonPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (mcpText !== undefined) {
        const parsed = parseJsoncStrict(mcpText);
        if (!parsed.ok) {
          unsupported.push({
            kind: "parse-warning",
            label: "mcp.json",
            detail: parsed.reason,
            sourcePath: mcpJsonPath,
          });
        } else if (isRecord(parsed.value)) {
          addMcpRecords(parsed.value.servers, "vscode-mcp-json", mcpJsonPath);
        }
      }

      if (isRecord(settingsObj.mcp)) {
        addMcpRecords(settingsObj.mcp.servers, "vscode-settings-json", settingsJsonPath);
      }
    }

    // 3. Collect .code-workspace files (caller-supplied + any directly in vscodeUserDir).
    const workspaceFileSet = new Set<string>(explicitWorkspaceFiles);
    if (vscodeFound) {
      const userDirEntries = yield* readDirSorted(vscodeUserDir);
      for (const entry of userDirEntries) {
        if (!entry.toLowerCase().endsWith(".code-workspace")) continue;
        const full = path.resolve(path.join(vscodeUserDir, entry));
        const st = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => undefined));
        if (st?.type === "File") {
          workspaceFileSet.add(full);
        }
      }
    }

    const extraInstructionDirs: Array<string> = [];
    const seenWorkspacePaths = new Set<string>();
    for (const wsFile of workspaceFileSet) {
      const wsText = yield* fs.readFileString(wsFile).pipe(Effect.orElseSucceed(() => undefined));
      if (wsText === undefined) continue;
      const parsed = parseJsoncStrict(wsText);
      if (!parsed.ok) {
        unsupported.push({
          kind: "parse-warning",
          label: path.basename(wsFile),
          detail: parsed.reason,
          sourcePath: wsFile,
        });
        continue;
      }
      if (!isRecord(parsed.value)) continue;

      const wsDir = path.dirname(wsFile);
      if (isRecord(parsed.value.settings)) {
        for (const loc of collectInstructionLocationDirs(
          parsed.value.settings["chat.instructionsFilesLocations"],
        )) {
          extraInstructionDirs.push(path.isAbsolute(loc) ? loc : path.resolve(wsDir, loc));
        }
      }

      if (Array.isArray(parsed.value.folders)) {
        for (const folder of parsed.value.folders) {
          if (!isRecord(folder) || typeof folder.path !== "string") continue;
          const rawFolderPath = folder.path.trim();
          if (rawFolderPath.length === 0) continue;
          const resolvedPath = path.resolve(wsDir, rawFolderPath);
          const normalized = normalizeProjectPathForComparison(resolvedPath);
          if (seenWorkspacePaths.has(normalized)) continue;
          seenWorkspacePaths.add(normalized);

          const folderStat = yield* fs
            .stat(resolvedPath)
            .pipe(Effect.orElseSucceed(() => undefined));
          const exists = folderStat !== undefined && folderStat.type === "Directory";
          const isGitRepo = exists
            ? yield* fs
                .exists(path.join(resolvedPath, ".git"))
                .pipe(Effect.orElseSucceed(() => false))
            : false;
          const alreadyRegistered = existingProjectByNormalizedPath.has(normalized);
          const status = !exists ? "missing" : alreadyRegistered ? "already-registered" : "ready";
          const name =
            typeof folder.name === "string" && folder.name.trim().length > 0
              ? folder.name.trim()
              : path.basename(resolvedPath) || resolvedPath;
          const item: VsCodeMigrationWorkspaceProjectItem = {
            id: `project:${normalized}`,
            name,
            path: resolvedPath,
            workspaceFile: wsFile,
            isGitRepo,
            status,
          };
          workspaceProjectsById.set(item.id, item);
          workspaceProjects.push(item);
        }
      }
    }

    // 4. Scan instructions & agents from prompts/ and chat.instructionsFilesLocations.
    const instructionDirs: Array<string> = [];
    if (vscodeFound) {
      instructionDirs.push(path.join(vscodeUserDir, "prompts"));
      for (const loc of collectInstructionLocationDirs(
        settingsObj["chat.instructionsFilesLocations"],
      )) {
        instructionDirs.push(path.isAbsolute(loc) ? loc : path.resolve(vscodeUserDir, loc));
      }
    }
    instructionDirs.push(...extraInstructionDirs);

    const seenTargetPaths = new Set<string>();
    const visitedInstructionDirs = new Set<string>();
    for (const dir of instructionDirs) {
      const normDir = normalizeProjectPathForComparison(dir);
      if (visitedInstructionDirs.has(normDir)) continue;
      visitedInstructionDirs.add(normDir);
      const dirEntries = yield* readDirSorted(dir);
      for (const fileName of dirEntries) {
        if (!isSafeBasename(fileName)) continue;
        const lower = fileName.toLowerCase();
        let targetKind: "instruction" | "agent" | undefined;
        if (lower.endsWith(".instructions.md")) {
          targetKind = "instruction";
        } else if (lower.endsWith(".agent.md")) {
          targetKind = "agent";
        }
        if (targetKind === undefined) continue;

        const sourcePath = path.join(dir, fileName);
        const srcStat = yield* fs.stat(sourcePath).pipe(Effect.orElseSucceed(() => undefined));
        if (srcStat?.type !== "File") continue;

        const targetDir =
          targetKind === "instruction"
            ? path.join(copilotHomeDir, "instructions")
            : path.join(copilotHomeDir, "agents");
        const targetPath = path.join(targetDir, fileName);
        const normTarget = normalizeProjectPathForComparison(targetPath);
        if (seenTargetPaths.has(normTarget)) continue;
        seenTargetPaths.add(normTarget);

        // Skip if sourcePath IS already targetPath (e.g. ~/.copilot/instructions listed in VS Code).
        if (normalizeProjectPathForComparison(sourcePath) === normTarget) continue;

        const targetExists = yield* fs.exists(targetPath).pipe(Effect.orElseSucceed(() => false));
        const item: VsCodeMigrationInstructionItem = {
          id: `instruction:${targetKind}:${fileName}`,
          fileName,
          sourcePath,
          targetKind,
          targetPath,
          status: targetExists ? "already-exists" : "ready",
        };
        instructionsById.set(item.id, item);
        instructionFiles.push(item);
      }
    }

    // 5. Detect custom model endpoints in chatLanguageModels.json.
    if (vscodeFound) {
      const modelsJsonPath = path.join(vscodeUserDir, "chatLanguageModels.json");
      const modelsText = yield* fs
        .readFileString(modelsJsonPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (modelsText !== undefined) {
        const parsed = parseJsoncStrict(modelsText);
        if (!parsed.ok) {
          unsupported.push({
            kind: "parse-warning",
            label: "chatLanguageModels.json",
            detail: parsed.reason,
            sourcePath: modelsJsonPath,
          });
        } else {
          const entries: Array<Record<string, unknown>> = Array.isArray(parsed.value)
            ? parsed.value.filter(isRecord)
            : isRecord(parsed.value)
              ? Object.entries(parsed.value).map(([k, v]) =>
                  isRecord(v) ? { name: k, ...v } : { name: k },
                )
              : [];
          for (const entry of entries) {
            const vendor =
              typeof entry.vendor === "string" ? entry.vendor.toLowerCase() : undefined;
            const entryId = typeof entry.id === "string" ? entry.id : undefined;
            const isCustom =
              (vendor !== undefined && vendor !== "copilot" && vendor !== "github-copilot") ||
              (entryId !== undefined && entryId.toLowerCase().startsWith("customendpoint/")) ||
              typeof entry.url === "string";
            if (!isCustom) continue;
            const label =
              (typeof entry.name === "string" && entry.name.trim()) ||
              (typeof entry.id === "string" && entry.id.trim()) ||
              (typeof entry.vendor === "string" && entry.vendor.trim()) ||
              "Custom model endpoint";
            unsupported.push({
              kind: "custom-model-endpoint",
              label,
              detail:
                "Custom VS Code chatLanguageModels.json endpoints are not read by GitHub Copilot CLI and cannot be imported automatically.",
              sourcePath: modelsJsonPath,
            });
          }
        }
      }
    }

    // 6. Discover Copilot chat sessions.
    if (vscodeFound) {
      const parsedSessions = yield* discoverVsCodeChatSessions(vscodeUserDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      for (const parsed of parsedSessions) {
        const id = `chat:${parsed.sessionId}`;
        if (chatSessionsById.has(id)) continue;

        const targetThreadId = yield* deterministicThreadId(parsed.sessionId);
        const existingThread = yield* threadManagement
          .getThreadShell(targetThreadId)
          .pipe(Effect.orElseSucceed(() => null));

        const matchedProject =
          parsed.workspacePath !== undefined
            ? existingProjectByNormalizedPath.get(
                normalizeProjectPathForComparison(parsed.workspacePath),
              )
            : undefined;

        const status =
          existingThread !== null
            ? "already-imported"
            : parsed.messages.length === 0
              ? "empty"
              : matchedProject !== undefined
                ? "ready"
                : "unmatched-project";

        const item: VsCodeMigrationChatSessionItem = {
          id,
          sessionId: parsed.sessionId,
          title: parsed.title,
          sourcePath: parsed.sourcePath,
          ...(parsed.workspacePath !== undefined ? { workspacePath: parsed.workspacePath } : {}),
          ...(matchedProject !== undefined
            ? {
                matchedProjectId: matchedProject.id,
                matchedProjectTitle: matchedProject.title,
              }
            : {}),
          messageCount: parsed.messages.length,
          createdAt: parsed.createdAt,
          updatedAt: parsed.updatedAt,
          status,
        };
        chatSessionsById.set(id, { item, parsed });
        chatSessions.push(item);
      }
    }

    return {
      result: {
        vscodeUserDir,
        vscodeFound,
        copilotHomeDir,
        alreadyActive,
        mcpServers,
        instructionFiles,
        workspaceProjects,
        chatSessions,
        unsupported,
      },
      mcpById,
      instructionsById,
      workspaceProjectsById,
      chatSessionsById,
    } satisfies InternalScanState;
  });

  const scan: VsCodeMigrationService["Service"]["scan"] = Effect.fn("VsCodeMigrationService.scan")(
    function* (input) {
      const state = yield* scanInternal(input);
      return state.result;
    },
  );

  const apply: VsCodeMigrationService["Service"]["apply"] = Effect.fn(
    "VsCodeMigrationService.apply",
  )(function* (input) {
    const state = yield* scanInternal({
      ...(input.vscodeUserDir !== undefined ? { vscodeUserDir: input.vscodeUserDir } : {}),
      ...(input.workspaceFiles !== undefined ? { workspaceFiles: input.workspaceFiles } : {}),
    });

    const mcpOutcomes: Array<VsCodeMigrationMcpApplyOutcome> = [];
    const instructionOutcomes: Array<VsCodeMigrationInstructionApplyOutcome> = [];
    const projectOutcomes: Array<VsCodeMigrationWorkspaceProjectApplyOutcome> = [];
    const chatOutcomes: Array<VsCodeMigrationChatSessionApplyOutcome> = [];

    // 1. Apply MCP servers (re-read server-side, never overwrite existing C3 Code entries).
    const currentSettings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VsCodeMigrationError({
            message: "Failed to read C3 Code settings before applying migration.",
            cause,
          }),
      ),
    );
    const nextMcpServers: Record<string, McpServerConfig> = { ...currentSettings.mcpServers };
    const pendingMcpImports: Array<{ readonly id: string; readonly name: string }> = [];

    for (const id of input.mcpServerIds) {
      const scanned = state.mcpById.get(id);
      if (scanned === undefined) {
        mcpOutcomes.push({
          id,
          name: id,
          outcome: "failed",
          detail: "MCP server not found in scan.",
        });
        continue;
      }
      if (scanned.item.status !== "ready" || scanned.config === undefined) {
        mcpOutcomes.push({
          id,
          name: scanned.item.name,
          outcome: "skipped",
          detail: scanned.item.reason ?? `Status is ${scanned.item.status}.`,
        });
        continue;
      }
      if (Object.hasOwn(nextMcpServers, scanned.item.name)) {
        mcpOutcomes.push({
          id,
          name: scanned.item.name,
          outcome: "skipped",
          detail: "Already registered in C3 Code settings.",
        });
        continue;
      }
      nextMcpServers[scanned.item.name] = scanned.config;
      pendingMcpImports.push({ id, name: scanned.item.name });
    }

    if (pendingMcpImports.length > 0) {
      const updateExit = yield* serverSettings
        .updateSettings({ mcpServers: nextMcpServers })
        .pipe(Effect.exit);
      if (updateExit._tag === "Success") {
        for (const imported of pendingMcpImports) {
          mcpOutcomes.push({ id: imported.id, name: imported.name, outcome: "imported" });
        }
      } else {
        for (const imported of pendingMcpImports) {
          mcpOutcomes.push({
            id: imported.id,
            name: imported.name,
            outcome: "failed",
            detail: "Failed to save MCP servers to C3 Code settings.",
          });
        }
      }
    }

    // 2. Copy instruction & agent files non-destructively (COPYFILE_EXCL).
    for (const id of input.instructionFileIds) {
      const item = state.instructionsById.get(id);
      if (item === undefined) {
        instructionOutcomes.push({
          id,
          targetPath: "",
          outcome: "failed",
          detail: "Instruction file not found in scan.",
        });
        continue;
      }
      if (!isSafeBasename(item.fileName)) {
        instructionOutcomes.push({
          id,
          targetPath: item.targetPath,
          outcome: "failed",
          detail: "Unsafe filename.",
        });
        continue;
      }
      if (item.status === "already-exists") {
        instructionOutcomes.push({
          id,
          targetPath: item.targetPath,
          outcome: "skipped",
          detail: "File already exists in ~/.copilot/.",
        });
        continue;
      }

      const copyResult = yield* fs
        .makeDirectory(path.dirname(item.targetPath), { recursive: true })
        .pipe(
          Effect.andThen(fs.readFile(item.sourcePath)),
          Effect.andThen((bytes) => fs.writeFile(item.targetPath, bytes, { flag: "wx" })),
          Effect.exit,
        );

      if (copyResult._tag === "Success") {
        instructionOutcomes.push({
          id,
          targetPath: item.targetPath,
          outcome: "imported",
        });
      } else {
        const errStr = String(copyResult.cause);
        if (errStr.includes("AlreadyExists") || errStr.includes("EEXIST")) {
          instructionOutcomes.push({
            id,
            targetPath: item.targetPath,
            outcome: "skipped",
            detail: "File already exists in ~/.copilot/.",
          });
        } else {
          instructionOutcomes.push({
            id,
            targetPath: item.targetPath,
            outcome: "failed",
            detail: "Could not copy file.",
          });
        }
      }
    }

    // 3. Register workspace projects BEFORE chat sessions so newly registered repos can receive chats.
    const newlyRegisteredProjectByNormalizedPath = new Map<string, ProjectId>();
    for (const id of input.workspaceProjectIds) {
      const item = state.workspaceProjectsById.get(id);
      if (item === undefined) {
        projectOutcomes.push({
          id,
          name: id,
          path: "",
          outcome: "failed",
          detail: "Workspace project not found in scan.",
        });
        continue;
      }
      if (item.status !== "ready") {
        projectOutcomes.push({
          id,
          name: item.name,
          path: item.path,
          outcome: "skipped",
          detail:
            item.status === "already-registered"
              ? "Project is already registered in C3 Code."
              : "Folder does not exist on disk.",
        });
        continue;
      }

      const newProjectId = ProjectId.make(yield* random.uuidV4());
      const createExit = yield* projectService
        .create({
          commandId: CommandId.make(`vscode-migration:project:${yield* random.uuidV4()}`),
          projectId: newProjectId,
          title: item.name,
          workspaceRoot: item.path,
        })
        .pipe(Effect.exit);

      if (createExit._tag === "Success") {
        newlyRegisteredProjectByNormalizedPath.set(
          normalizeProjectPathForComparison(item.path),
          createExit.value.id,
        );
        projectOutcomes.push({
          id,
          name: item.name,
          path: item.path,
          outcome: "imported",
        });
      } else {
        const errMsg = String(createExit.cause);
        if (errMsg.includes("ProjectConflictError")) {
          projectOutcomes.push({
            id,
            name: item.name,
            path: item.path,
            outcome: "skipped",
            detail: "Project is already registered in C3 Code.",
          });
        } else {
          projectOutcomes.push({
            id,
            name: item.name,
            path: item.path,
            outcome: "failed",
            detail: "Failed to register project.",
          });
        }
      }
    }

    // 4. Import selected chat sessions idempotently via ThreadImportService.
    const modelSelection = pickImportModelSelection(currentSettings);
    for (const selection of input.chatSessionImports ?? []) {
      const entry = state.chatSessionsById.get(selection.id);
      if (entry === undefined) {
        chatOutcomes.push({
          id: selection.id,
          title: selection.id,
          outcome: "failed",
          detail: "Chat session not found in scan.",
        });
        continue;
      }
      const { item, parsed } = entry;
      if (item.status === "already-imported") {
        chatOutcomes.push({
          id: item.id,
          title: item.title,
          outcome: "skipped",
          detail: "Already imported.",
        });
        continue;
      }
      if (parsed.messages.length === 0) {
        chatOutcomes.push({
          id: item.id,
          title: item.title,
          outcome: "skipped",
          detail: "Chat session has no messages.",
        });
        continue;
      }

      const matchedNewProjectId =
        parsed.workspacePath !== undefined
          ? newlyRegisteredProjectByNormalizedPath.get(
              normalizeProjectPathForComparison(parsed.workspacePath),
            )
          : undefined;
      const targetProjectId =
        selection.targetProjectId ?? matchedNewProjectId ?? item.matchedProjectId;
      if (targetProjectId === undefined) {
        chatOutcomes.push({
          id: item.id,
          title: item.title,
          outcome: "skipped",
          detail: "No target project selected.",
        });
        continue;
      }

      const importExit = yield* threadImport
        .importThread({
          source: {
            environmentId: VSCODE_IMPORT_ENVIRONMENT_ID,
            threadId: ThreadId.make(parsed.sessionId),
            handoffId: VSCODE_IMPORT_HANDOFF_ID,
          },
          projectId: targetProjectId,
          title: parsed.title,
          modelSelection,
          messages: parsed.messages,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          linkOrigin: undefined,
        })
        .pipe(Effect.exit);

      if (importExit._tag === "Success") {
        chatOutcomes.push({
          id: item.id,
          title: item.title,
          threadId: importExit.value.threadId,
          outcome: importExit.value.created ? "imported" : "skipped",
          ...(importExit.value.created ? {} : { detail: "Already imported." }),
        });
      } else {
        chatOutcomes.push({
          id: item.id,
          title: item.title,
          outcome: "failed",
          detail: "Failed to import chat session.",
        });
      }
    }

    return {
      mcpServers: mcpOutcomes,
      instructionFiles: instructionOutcomes,
      workspaceProjects: projectOutcomes,
      chatSessions: chatOutcomes,
    } satisfies VsCodeMigrationApplyResult;
  });

  return { scan, apply };
});

export const layer = Layer.effect(VsCodeMigrationService, make());

export const layerWithOptions = (options: VsCodeMigrationServiceOptions) =>
  Layer.effect(VsCodeMigrationService, make(options));
