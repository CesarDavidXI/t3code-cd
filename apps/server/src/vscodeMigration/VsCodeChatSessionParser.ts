import { IsoDateTime, type OrchestratorMcpImportedMessage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { parse as parseJsonc } from "jsonc-parser";

const MAX_MESSAGE_CHARS = 200_000;
const MAX_IMPORTED_MESSAGES = 2_000;
const FALLBACK_TITLE_MAX_CHARS = 80;
const MAX_TITLE_CHARS = 512;

const SKIPPED_RESPONSE_KINDS = new Set([
  "thinking",
  "progressTaskSerialized",
  "progressMessage",
  "toolInvocationSerialized",
  "prepareToolInvocation",
  "confirmation",
  "elicitation",
  "codeblockUri",
  "textEditGroup",
  "notebookEditGroup",
  "inlineReference",
  "treeData",
  "command",
  "warning",
  "extensions",
]);

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ParsedVsCodeChatSession {
  readonly sessionId: string;
  readonly title: string;
  readonly sourcePath: string;
  readonly workspacePath?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSafePathKey = (key: unknown): key is string | number =>
  (typeof key === "string" && !FORBIDDEN_PATH_KEYS.has(key)) ||
  (typeof key === "number" && Number.isInteger(key) && key >= 0);

/**
 * Decodes a VS Code `file://` URI from `workspace.json` into a local path on Windows or POSIX.
 */
export function parseVsCodeFileUri(uri: string): string | undefined {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return undefined;
  let rest = trimmed.slice("file://".length);
  if (rest.toLowerCase().startsWith("localhost/")) {
    rest = rest.slice("localhost".length);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return undefined;
  }
  // Windows drive URI: /c:/Dev/foo or /C:/Dev/foo
  const winDriveMatch = /^\/([A-Za-z]:)(?:\/(.*))?$/.exec(decoded);
  if (winDriveMatch) {
    const drive = winDriveMatch[1]!.toUpperCase();
    const tail = (winDriveMatch[2] ?? "").replaceAll("/", "\\");
    return tail.length > 0 ? `${drive}\\${tail}` : `${drive}\\`;
  }
  if (decoded.startsWith("/")) {
    return decoded;
  }
  return undefined;
}

function setAtKeyPath(
  root: Record<string, unknown>,
  keys: ReadonlyArray<string | number>,
  value: unknown,
): void {
  if (keys.length === 0) return;
  let current: unknown = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i]!;
    const nextKey = keys[i + 1]!;
    if (Array.isArray(current)) {
      const idx = typeof key === "number" ? key : Number(key);
      if (!Number.isInteger(idx) || idx < 0) return;
      if (current[idx] === undefined || current[idx] === null || typeof current[idx] !== "object") {
        current[idx] = typeof nextKey === "number" ? [] : {};
      }
      current = current[idx];
    } else if (isRecord(current)) {
      const prop = String(key);
      if (FORBIDDEN_PATH_KEYS.has(prop)) return;
      const existing = current[prop];
      if (existing === undefined || existing === null || typeof existing !== "object") {
        current[prop] = typeof nextKey === "number" ? [] : {};
      }
      current = current[prop];
    } else {
      return;
    }
  }
  const lastKey = keys[keys.length - 1]!;
  if (Array.isArray(current)) {
    const idx = typeof lastKey === "number" ? lastKey : Number(lastKey);
    if (Number.isInteger(idx) && idx >= 0) {
      current[idx] = value;
    }
  } else if (isRecord(current)) {
    const prop = String(lastKey);
    if (!FORBIDDEN_PATH_KEYS.has(prop)) {
      current[prop] = value;
    }
  }
}

function getOrCreateArrayAtKeyPath(
  root: Record<string, unknown>,
  keys: ReadonlyArray<string | number>,
): Array<unknown> | undefined {
  if (keys.length === 0) return undefined;
  let current: unknown = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i]!;
    const nextKey = keys[i + 1]!;
    if (Array.isArray(current)) {
      const idx = typeof key === "number" ? key : Number(key);
      if (!Number.isInteger(idx) || idx < 0) return undefined;
      if (current[idx] === undefined || current[idx] === null || typeof current[idx] !== "object") {
        current[idx] = typeof nextKey === "number" ? [] : {};
      }
      current = current[idx];
    } else if (isRecord(current)) {
      const prop = String(key);
      if (FORBIDDEN_PATH_KEYS.has(prop)) return undefined;
      const existing = current[prop];
      if (existing === undefined || existing === null || typeof existing !== "object") {
        current[prop] = typeof nextKey === "number" ? [] : {};
      }
      current = current[prop];
    } else {
      return undefined;
    }
  }
  const lastKey = keys[keys.length - 1]!;
  if (Array.isArray(current)) {
    const idx = typeof lastKey === "number" ? lastKey : Number(lastKey);
    if (!Number.isInteger(idx) || idx < 0) return undefined;
    if (!Array.isArray(current[idx])) {
      current[idx] = [];
    }
    return current[idx] as Array<unknown>;
  }
  if (isRecord(current)) {
    const prop = String(lastKey);
    if (FORBIDDEN_PATH_KEYS.has(prop)) return undefined;
    if (!Array.isArray(current[prop])) {
      current[prop] = [];
    }
    return current[prop] as Array<unknown>;
  }
  return undefined;
}

/**
 * Replays VS Code's 3-op append-only JSONL chat session log:
 * - `kind: 0`: snapshot replacement (`v`)
 * - `kind: 1`: set value `v` at key path `k`
 * - `kind: 2`: push or splice array at key path `k` (with optional index `i`)
 */
export function replayVsCodeChatSessionJsonl(text: string): Record<string, unknown> {
  let state: Record<string, unknown> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const kind = parsed.kind;
    if (kind === 0) {
      if (isRecord(parsed.v)) {
        state = structuredClone(parsed.v);
      }
      continue;
    }
    if (kind === 1) {
      if (!Array.isArray(parsed.k) || !parsed.k.every(isSafePathKey)) continue;
      setAtKeyPath(state, parsed.k, structuredClone(parsed.v));
      continue;
    }
    if (kind === 2) {
      if (!Array.isArray(parsed.k) || !parsed.k.every(isSafePathKey)) continue;
      const target = getOrCreateArrayAtKeyPath(state, parsed.k);
      if (target === undefined) continue;
      const items = Array.isArray(parsed.v)
        ? structuredClone(parsed.v)
        : parsed.v === undefined
          ? []
          : [structuredClone(parsed.v)];
      if (typeof parsed.i === "number" && Number.isInteger(parsed.i) && parsed.i >= 0) {
        target.splice(parsed.i, target.length - parsed.i, ...items);
      } else {
        target.push(...items);
      }
    }
  }
  return state;
}

function toIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const dt = DateTime.make(value);
    if (Option.isSome(dt)) return DateTime.formatIso(dt.value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const dt = DateTime.make(value);
    if (Option.isSome(dt)) return DateTime.formatIso(dt.value);
  }
  return fallbackIso;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function extractUserText(request: Record<string, unknown>): string {
  const message = request.message;
  if (typeof message === "string") return message.trim();
  if (!isRecord(message)) return "";
  if (typeof message.text === "string" && message.text.trim().length > 0) {
    return message.text.trim();
  }
  if (Array.isArray(message.parts)) {
    const joined = message.parts
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
    if (joined.length > 0) return joined;
  }
  return "";
}

function extractAssistantText(request: Record<string, unknown>): string {
  const response = request.response;
  if (typeof response === "string") return response.trim();
  const parts = Array.isArray(response)
    ? response
    : isRecord(response) && Array.isArray(response.value)
      ? response.value
      : isRecord(response)
        ? [response]
        : [];
  const chunks: Array<string> = [];
  let hadNonMarkdownGap = false;
  for (const part of parts) {
    if (typeof part === "string") {
      if (part.length > 0) {
        if (hadNonMarkdownGap && chunks.length > 0) chunks.push("\n\n");
        chunks.push(part);
        hadNonMarkdownGap = false;
      }
      continue;
    }
    if (!isRecord(part)) continue;
    const kind = typeof part.kind === "string" ? part.kind : undefined;
    if (kind !== undefined && SKIPPED_RESPONSE_KINDS.has(kind)) {
      hadNonMarkdownGap = true;
      continue;
    }
    if (kind !== undefined && kind !== "markdownContent" && kind !== "markdownVuln") {
      hadNonMarkdownGap = true;
      continue;
    }
    const text =
      typeof part.value === "string"
        ? part.value
        : isRecord(part.value) && typeof part.value.value === "string"
          ? part.value.value
          : undefined;
    if (text !== undefined && text.length > 0) {
      if (hadNonMarkdownGap && chunks.length > 0) chunks.push("\n\n");
      chunks.push(text);
      hadNonMarkdownGap = false;
    }
  }
  return chunks.join("").trim();
}

function deriveTitle(
  state: Record<string, unknown>,
  messages: ReadonlyArray<OrchestratorMcpImportedMessage>,
): string {
  if (typeof state.customTitle === "string" && state.customTitle.trim().length > 0) {
    return truncateText(state.customTitle.trim(), MAX_TITLE_CHARS);
  }
  const firstUser = messages.find((m) => m.role === "user");
  if (firstUser !== undefined) {
    const collapsed = firstUser.text.replace(/\s+/g, " ").trim();
    if (collapsed.length > 0) {
      return collapsed.length <= FALLBACK_TITLE_MAX_CHARS
        ? collapsed
        : `${collapsed.slice(0, FALLBACK_TITLE_MAX_CHARS - 1).trimEnd()}…`;
    }
  }
  return "VS Code Chat";
}

export function parseVsCodeChatSessionContent(input: {
  readonly text: string;
  readonly sourcePath: string;
  readonly fallbackSessionId: string;
  readonly workspacePath?: string;
  readonly fallbackTimestampIso: string;
}): ParsedVsCodeChatSession {
  const state = replayVsCodeChatSessionJsonl(input.text);
  const sessionId =
    typeof state.sessionId === "string" && state.sessionId.trim().length > 0
      ? state.sessionId.trim()
      : input.fallbackSessionId;
  const createdAt = toIsoTimestamp(state.creationDate, input.fallbackTimestampIso);
  let updatedAt = toIsoTimestamp(state.lastMessageDate, createdAt);

  const rawRequests = Array.isArray(state.requests) ? state.requests : [];
  const extracted: Array<OrchestratorMcpImportedMessage> = [];
  for (const rawRequest of rawRequests) {
    if (!isRecord(rawRequest)) continue;
    const reqTs = toIsoTimestamp(rawRequest.timestamp, updatedAt);
    if (reqTs > updatedAt) updatedAt = reqTs;

    const userText = extractUserText(rawRequest);
    if (userText.length > 0) {
      extracted.push({
        role: "user",
        text: truncateText(userText, MAX_MESSAGE_CHARS),
        createdAt: IsoDateTime.make(reqTs),
      });
    }
    const assistantText = extractAssistantText(rawRequest);
    if (assistantText.length > 0) {
      extracted.push({
        role: "assistant",
        text: truncateText(assistantText, MAX_MESSAGE_CHARS),
        createdAt: IsoDateTime.make(reqTs),
      });
    }
  }

  const messages =
    extracted.length <= MAX_IMPORTED_MESSAGES
      ? extracted
      : extracted.slice(extracted.length - MAX_IMPORTED_MESSAGES);

  const title = deriveTitle(state, messages);

  return {
    sessionId,
    title,
    sourcePath: input.sourcePath,
    ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
    createdAt,
    updatedAt,
    messages,
  };
}

/**
 * Discovers and parses all VS Code Copilot chat sessions under `<vscodeUserDir>`:
 * - `workspaceStorage/<hash>/chatSessions/*.jsonl` (mapped via sibling `workspace.json`)
 * - `globalStorage/emptyWindowChatSessions/*.jsonl`
 */
export const discoverVsCodeChatSessions = Effect.fn(
  "VsCodeChatSessionParser.discoverVsCodeChatSessions",
)(function* (vscodeUserDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions: Array<ParsedVsCodeChatSession> = [];

  const readSessionFile = Effect.fn("VsCodeChatSessionParser.readSessionFile")(function* (
    filePath: string,
    workspacePath?: string,
  ) {
    const text = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) return;
    const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => undefined));
    const fallbackTimestampIso =
      stat?.mtime._tag === "Some" ? stat.mtime.value.toISOString() : "1970-01-01T00:00:00.000Z";
    const fallbackSessionId = path.basename(filePath, ".jsonl");
    sessions.push(
      parseVsCodeChatSessionContent({
        text,
        sourcePath: filePath,
        fallbackSessionId,
        ...(workspacePath !== undefined ? { workspacePath } : {}),
        fallbackTimestampIso,
      }),
    );
  });

  // 1. workspaceStorage/*/chatSessions/*.jsonl
  const workspaceStorageDir = path.join(vscodeUserDir, "workspaceStorage");
  const wsEntries = yield* fs
    .readDirectory(workspaceStorageDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  for (const hashDir of wsEntries) {
    const storageEntryDir = path.join(workspaceStorageDir, hashDir);
    const chatSessionsDir = path.join(storageEntryDir, "chatSessions");
    const chatFiles = yield* fs
      .readDirectory(chatSessionsDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const jsonlFiles = chatFiles.filter((name) => name.endsWith(".jsonl"));
    if (jsonlFiles.length === 0) continue;

    // Resolve workspace folder from sibling workspace.json when available.
    let workspacePath: string | undefined;
    const wsJsonPath = path.join(storageEntryDir, "workspace.json");
    const wsJsonText = yield* fs
      .readFileString(wsJsonPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (wsJsonText !== undefined) {
      const parsed: unknown = parseJsonc(wsJsonText);
      if (isRecord(parsed)) {
        if (typeof parsed.folder === "string") {
          workspacePath = parseVsCodeFileUri(parsed.folder);
        } else if (typeof parsed.workspace === "string") {
          const wsFile = parseVsCodeFileUri(parsed.workspace);
          if (wsFile !== undefined) {
            workspacePath = path.dirname(wsFile);
          }
        }
      }
    }

    for (const fileName of jsonlFiles) {
      yield* readSessionFile(path.join(chatSessionsDir, fileName), workspacePath);
    }
  }

  // 2. globalStorage/emptyWindowChatSessions/*.jsonl
  const emptyWindowDir = path.join(vscodeUserDir, "globalStorage", "emptyWindowChatSessions");
  const emptyFiles = yield* fs
    .readDirectory(emptyWindowDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  for (const fileName of emptyFiles) {
    if (!fileName.endsWith(".jsonl")) continue;
    yield* readSessionFile(path.join(emptyWindowDir, fileName));
  }

  // Sort newest-first by updatedAt, then createdAt.
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions;
});
