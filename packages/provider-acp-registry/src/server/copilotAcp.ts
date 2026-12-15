// oxlint-disable effecttsgo/node-builtin-import -- Native executable discovery is a synchronous host-boundary lookup.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterExtensionContext,
  AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpRegistrySettings } from "../settings.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function resolveCopilotNativeBinary(
  command: string,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string {
  if (platform !== "win32" || !/copilot\.cmd$/i.test(command)) return command;
  const nativeBinary = NodePath.join(
    NodePath.dirname(command),
    "node_modules",
    "@github",
    "copilot",
    "node_modules",
    "@github",
    `copilot-win32-${architecture}`,
    "copilot.exe",
  );
  return NodeFS.existsSync(nativeBinary) ? nativeBinary : command;
}

export function isCopilotAcpAgent(settings: AcpRegistrySettings): boolean {
  return settings.source === "local"
    ? /^copilot(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "github-copilot-cli";
}

export function isLegacyCopilotLogin(method: AcpSchema.AuthMethod): boolean {
  const terminal = record(method._meta?.["terminal-auth"]);
  return (
    method.type === undefined &&
    method.id === "copilot-login" &&
    Array.isArray(terminal?.args) &&
    terminal.args.length === 1 &&
    terminal.args[0] === "login"
  );
}

export function copilotLauncherArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const acpFlag = args.indexOf("--acp");
  return acpFlag < 0 ? [] : args.slice(0, acpFlag);
}

// The opt-in raw feed identifies each chunk by the preceding assistant.*_delta task call id.

const COPILOT_META_KEY = "github.com/copilot";
const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";

export const copilotClientCapabilitiesMeta = {
  [COPILOT_META_KEY]: {
    events: [
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "assistant.message_delta",
      "assistant.reasoning_delta",
      "session.compaction_complete",
      "assistant.turn_start",
      "assistant.idle",
      "assistant.usage",
      "session.usage_info",
      "tool.execution_start",
    ],
  },
};

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

/** Copilot keeps failing every prompt with these until its process is replaced. */
const COPILOT_LOST_SESSION_MARKERS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];

export function isCopilotLostSessionError(error: unknown): boolean {
  if (!isAcpRequestError(error) || error.method !== "session/prompt" || error.code !== -32603) {
    return false;
  }
  // Older Copilot reports the cause in data.details; its native ACP layer (1.0.105) in the message.
  return [error.errorMessage, record(error.data)?.details].some(
    (text) =>
      typeof text === "string" &&
      COPILOT_LOST_SESSION_MARKERS.some((marker) => text.includes(marker)),
  );
}

const CopilotSessionEvent = Schema.Struct({
  sessionId: Schema.String,
  type: Schema.String,
  agentId: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.Unknown),
  checkpoint: Schema.optionalKey(Schema.Unknown),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

function nonNegativeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readCopilotUsageInfo(data: Record<string, unknown>) {
  const currentTokens = nonNegativeCount(data.currentTokens);
  if (currentTokens === undefined) return undefined;
  const tokenLimit = nonNegativeCount(data.tokenLimit);
  return {
    usedTokens: currentTokens,
    ...(tokenLimit !== undefined && tokenLimit > 0 ? { maxTokens: tokenLimit } : {}),
  };
}

export function readCopilotAssistantUsage(data: Record<string, unknown>) {
  const reportedModel = [data.responseModel, data.model].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  const inputTokens = nonNegativeCount(data.inputTokens);
  const outputTokens = nonNegativeCount(data.outputTokens);
  const cachedReadTokens = nonNegativeCount(data.cacheReadTokens);
  const cachedWriteTokens = nonNegativeCount(data.cacheWriteTokens);
  const thoughtTokens = nonNegativeCount(data.reasoningTokens);
  const billing = record(data.copilotUsage);
  const nanoCredits = nonNegativeCount(billing?.totalNanoAiu);
  return {
    ...(reportedModel === undefined ? {} : { model: reportedModel.trim() }),
    ...(inputTokens === undefined || outputTokens === undefined
      ? {}
      : {
          tokens: {
            totalTokens: inputTokens + outputTokens,
            inputTokens,
            outputTokens,
            ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
            ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
            ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
          },
        }),
    ...(nanoCredits === undefined
      ? {}
      : {
          credits: {
            nanoCredits,
            status:
              (billing?.aiCreditsStatus ?? data.aiCreditsStatus) === "complete"
                ? ("complete" as const)
                : ("partial" as const),
          },
        }),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const childSessionId = (taskToolCallId: string) => `copilot-task:${taskToolCallId}`;

// Copilot's tool_call reports MCP calls and glob/grep as kind "read" under a flattened title.
type CopilotToolIdentity =
  | { readonly kind: "mcp"; readonly server: string; readonly tool: string }
  | { readonly kind: "search" };

const COPILOT_SEARCH_TOOLS = new Set(["glob", "grep", "rg"]);

interface CopilotSessionAttribution {
  delta: { readonly kind: string; readonly text: string; readonly task?: string } | undefined;
  readonly taskByAgentId: Map<string, string>;
  readonly toolIdentityByCallId: Map<string, CopilotToolIdentity>;
}

function copilotToolIdentity(data: Record<string, unknown>): CopilotToolIdentity | undefined {
  const server = typeof data.mcpServerName === "string" ? data.mcpServerName.trim() : "";
  const tool = typeof data.mcpToolName === "string" ? data.mcpToolName.trim() : "";
  if (server.length > 0 && tool.length > 0) return { kind: "mcp", server, tool };
  return typeof data.toolName === "string" && COPILOT_SEARCH_TOOLS.has(data.toolName)
    ? { kind: "search" }
    : undefined;
}

function readCopilotSubagentModel(data: Record<string, unknown>): string | undefined {
  return [data.model, data.firstDispatchedModel]
    .find((value): value is string => typeof value === "string" && value.trim() !== "")
    ?.trim();
}

export function makeCopilotSubagentRouting() {
  const sessions = new Map<string, CopilotSessionAttribution>();
  const session = (sessionId: string) => {
    let current = sessions.get(sessionId);
    if (current === undefined) {
      current = { delta: undefined, taskByAgentId: new Map(), toolIdentityByCallId: new Map() };
      sessions.set(sessionId, current);
    }
    return current;
  };
  const release = (sessionId: string, current: CopilotSessionAttribution) => {
    if (
      current.delta === undefined &&
      current.taskByAgentId.size === 0 &&
      current.toolIdentityByCallId.size === 0
    ) {
      sessions.delete(sessionId);
    }
  };

  const registerExtensions = (context: AcpAdapterExtensionContext) =>
    context.runtime.handleExtNotification(COPILOT_SESSION_EVENT, CopilotSessionEvent, (event) => {
      const data = event.data ?? {};
      switch (event.type) {
        case "assistant.usage": {
          if (event.checkpoint) return Effect.void;
          const usage = readCopilotAssistantUsage(data);
          if (event.agentId !== undefined) {
            const task = sessions.get(event.sessionId)?.taskByAgentId.get(event.agentId);
            return task !== undefined && usage.model !== undefined
              ? context.reportSubagentModel({
                  sessionId: event.sessionId,
                  childSessionId: childSessionId(task),
                  model: usage.model,
                })
              : Effect.void;
          }
          return context.reportTurnUsage({
            sessionId: event.sessionId,
            ...(typeof event.id === "string" ? { eventId: event.id } : {}),
            ...usage,
          });
        }
        case "session.usage_info": {
          if (event.agentId !== undefined) return Effect.void;
          const usage = readCopilotUsageInfo(data);
          if (usage === undefined) return Effect.void;
          return context.reportContextUsage({
            sessionId: event.sessionId,
            usage,
          });
        }
        case "assistant.message_delta":
        case "assistant.reasoning_delta": {
          if (typeof data.deltaContent !== "string") return Effect.void;
          const current = session(event.sessionId);
          // Copilot 1.0.114+ names a subagent's deltas only by agentId, without parentToolCallId.
          const task =
            typeof data.parentToolCallId === "string"
              ? data.parentToolCallId
              : event.agentId === undefined
                ? undefined
                : current.taskByAgentId.get(event.agentId);
          current.delta = {
            kind: event.type,
            text: data.deltaContent,
            ...(task === undefined ? {} : { task }),
          };
          return Effect.void;
        }
        case "subagent.started": {
          if (typeof data.toolCallId !== "string") return Effect.void;
          if (event.agentId !== undefined) {
            session(event.sessionId).taskByAgentId.set(event.agentId, data.toolCallId);
          }
          const model = readCopilotSubagentModel(data);
          return model === undefined
            ? Effect.void
            : context.reportSubagentModel({
                sessionId: event.sessionId,
                childSessionId: childSessionId(data.toolCallId),
                model,
              });
        }
        case "tool.execution_start": {
          const identity = copilotToolIdentity(data);
          if (identity !== undefined && typeof data.toolCallId === "string") {
            session(event.sessionId).toolIdentityByCallId.set(data.toolCallId, identity);
          }
          return Effect.void;
        }
        case "subagent.completed":
        case "subagent.failed": {
          const current = sessions.get(event.sessionId);
          if (current !== undefined && event.agentId !== undefined) {
            current.taskByAgentId.delete(event.agentId);
            release(event.sessionId, current);
          }
          if (typeof data.toolCallId !== "string") return Effect.void;
          const targetChildSessionId = childSessionId(data.toolCallId);
          const model = readCopilotSubagentModel(data);
          // Background tasks end only here; their tool call settles at launch.
          const finish = context.finishSubagent({
            sessionId: event.sessionId,
            childSessionId: targetChildSessionId,
            status: event.type === "subagent.failed" ? "failed" : "completed",
            result: typeof data.error === "string" ? data.error : null,
          });
          return model === undefined
            ? finish
            : context
                .reportSubagentModel({
                  sessionId: event.sessionId,
                  childSessionId: targetChildSessionId,
                  model,
                })
                .pipe(Effect.andThen(finish));
        }
        // Copilot sends no ACP compaction_update; agentId marks a subagent's own compaction.
        // Older Copilot builds report a successful compaction without `outcome`.
        case "session.compaction_complete": {
          if (
            event.agentId !== undefined ||
            data.success !== true ||
            (data.outcome !== undefined && data.outcome !== "applied")
          ) {
            return Effect.void;
          }
          return context.markSessionCompacted(event.sessionId);
        }
        // Copilot holds session/prompt while an attached async shell runs (github/copilot-cli#5293).
        case "assistant.turn_start":
        case "assistant.idle": {
          if (event.agentId !== undefined || data.aborted === true) return Effect.void;
          return context.reportForegroundWork({
            sessionId: event.sessionId,
            state: event.type === "assistant.idle" ? "idle" : "running",
          });
        }
        default:
          return Effect.void;
      }
    });

  const normalizeSessionUpdate = (
    notification: AcpSchema.SessionNotification,
  ): AcpSchema.SessionNotification => {
    const update = notification.update;
    const current = sessions.get(notification.sessionId);
    if (current === undefined) return notification;
    let task: string | undefined;
    let normalized = notification;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk"
    ) {
      const delta = current.delta;
      current.delta = undefined;
      release(notification.sessionId, current);
      const kind =
        update.sessionUpdate === "agent_message_chunk"
          ? "assistant.message_delta"
          : "assistant.reasoning_delta";
      if (
        delta?.kind === kind &&
        update.content.type === "text" &&
        update.content.text === delta.text
      ) {
        task = delta.task;
      }
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const agentId = record(record(update._meta)?.[COPILOT_META_KEY])?.agentId;
      task = typeof agentId === "string" ? current.taskByAgentId.get(agentId) : undefined;
      const identity = current.toolIdentityByCallId.get(update.toolCallId);
      if (identity !== undefined) {
        if (update.status === "completed" || update.status === "failed") {
          current.toolIdentityByCallId.delete(update.toolCallId);
          release(notification.sessionId, current);
        }
        normalized = {
          ...notification,
          update:
            identity.kind === "search"
              ? { ...update, kind: "search" }
              : {
                  ...update,
                  _meta: { ...update._meta, serverId: identity.server, toolName: identity.tool },
                },
        };
      }
    }
    return task === undefined ? normalized : { ...normalized, sessionId: childSessionId(task) };
  };

  return { registerExtensions, normalizeSessionUpdate };
}

export function extractCopilotSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const input = record(tool.data.rawInput);
  if (typeof input?.agent_type !== "string" || typeof input.prompt !== "string") return undefined;
  const output = record(tool.data.rawOutput)?.content;
  const background = input.mode === "background";
  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status === "completed" && !background
        ? "completed"
        : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: childSessionId(tool.toolCallId),
    prompt: input.prompt,
    title: typeof input.description === "string" ? input.description : null,
    model: typeof input.model === "string" ? input.model : null,
    status,
    result: status !== "running" && typeof output === "string" ? output : null,
  };
}
