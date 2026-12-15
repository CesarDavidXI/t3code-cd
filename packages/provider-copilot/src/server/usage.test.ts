import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { describe, expect, it } from "@effect/vitest";
import { copilotUsageFormat, observeCopilotTurnUsage, probeCopilotQuota } from "./usage.ts";

type Quotas = Awaited<ReturnType<CopilotClient["rpc"]["account"]["getQuota"]>>["quotaSnapshots"];

const checkedAt = "2026-11-27T12:00:00.000Z";
const quota = {
  isUnlimitedEntitlement: false,
  entitlementRequests: 100,
  usedRequests: 25,
  usageAllowedWithExhaustedQuota: false,
  remainingPercentage: 75,
  overage: 0,
  overageAllowedWithExhaustedQuota: false,
  resetDate: "2026-12-01",
};

describe("Copilot transcript usage", () => {
  it("counts cache reads and writes once and keeps reasoning within output tokens", () => {
    const records = copilotUsageFormat.parseLine(
      JSON.stringify({
        id: "event-1",
        timestamp: checkedAt,
        sessionId: "event-session",
        type: "assistant.usage",
        data: {
          responseModel: "gpt-4.1",
          model: "ignored-fallback",
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheWriteTokens: 10,
          reasoningTokens: 30,
        },
      }),
      undefined,
      "C:\\Users\\test\\.copilot\\session-state\\folder-session\\events.jsonl",
    );

    expect(records).toEqual([
      {
        provider: "copilot",
        timestampMs: 1795780800000,
        model: "gpt-4.1",
        sessionId: "event-session",
        totals: {
          uncachedInputTokens: 70,
          cachedInputTokens: 20,
          cacheCreationTokens: 10,
          outputTokens: 50,
          reasoningTokens: 30,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: "event-1",
      },
    ]);
  });

  it("uses the events.jsonl parent folder when an event omits its session ID", () => {
    const records = copilotUsageFormat.parseLine(
      JSON.stringify({
        id: "event-2",
        timestamp: checkedAt,
        type: "assistant.usage",
        data: { model: "gpt-4.1", inputTokens: 12, outputTokens: 4 },
      }),
      undefined,
      "C:\\Users\\test\\.copilot\\session-state\\folder-session\\events.jsonl",
    );

    expect(records[0]).toMatchObject({
      sessionId: "folder-session",
      dedupeKey: "event-2",
    });
  });

  it("ignores malformed JSON and non-usage events", () => {
    expect(
      copilotUsageFormat.parseLine(
        "{",
        undefined,
        "C:\\Users\\test\\.copilot\\session-state\\folder-session\\events.jsonl",
      ),
    ).toEqual([]);
    expect(
      copilotUsageFormat.parseLine(
        JSON.stringify({ type: "session.started", data: {} }),
        undefined,
        "C:\\Users\\test\\.copilot\\session-state\\folder-session\\events.jsonl",
      ),
    ).toEqual([]);
  });
});

describe("Copilot usage", () => {
  it("shows finite request quotas and excludes unlimited or unknown quotas", async () => {
    const quotaSnapshots: Quotas = {
      premium_interactions: quota,
      chat: { ...quota, isUnlimitedEntitlement: true },
      completions: { ...quota, remainingPercentage: Number.NaN },
      unknown: quota,
    };
    expect(await probeCopilotQuota(checkedAt, async () => ({ quotaSnapshots }))).toEqual({
      checkedAt,
      windows: [
        {
          id: "premium_interactions",
          kind: "monthly",
          label: "Included Copilot quota",
          usedPercent: 25,
          resetsAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      externalUsage: { label: "GitHub Copilot usage", url: "https://github.com/settings/copilot" },
    });
  });

  it("keeps the billing link available when quotas are missing or fail to load", async () => {
    const missing = await probeCopilotQuota(checkedAt, async () => ({ quotaSnapshots: {} }));
    const error = await probeCopilotQuota(checkedAt, async () => {
      throw new Error("RPC failed");
    });
    expect(missing).toMatchObject({ windows: [], unavailable: { reason: "unsupported" } });
    expect(error).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    expect(error.externalUsage).toEqual(missing.externalUsage);
  });

  it("uses the latest context and counts model calls without adding subagent usage", () => {
    const handlers = new Map<string, (event: object) => void>();
    const session = {
      on(type: string, handler: (event: object) => void) {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      },
    } as unknown as Pick<CopilotSession, "on">;
    const usage = observeCopilotTurnUsage(session, () => true);
    const recordCall = handlers.get("assistant.usage")!;
    recordCall({
      data: { model: "first", inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 },
    });
    recordCall({ data: { model: "second", inputTokens: 200, outputTokens: 30 } });
    recordCall({
      agentId: "child",
      data: { model: "first", inputTokens: 1000, outputTokens: 500 },
    });
    const recordContext = handlers.get("session.usage_info")!;
    recordContext({ timestamp: checkedAt, data: { currentTokens: 200, tokenLimit: 1000 } });
    recordContext({ timestamp: checkedAt, data: { currentTokens: 350, tokenLimit: 1000 } });
    expect(usage.snapshot(true)).toEqual({
      tokenUsage: { usedTokens: 350, maxTokens: 1000, updatedAt: checkedAt },
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 300,
        outputTokens: 50,
        cachedInputTokens: 50,
        hasSubagents: true,
        models: ["first", "second"],
      },
    });
    expect(usage.snapshot(false).turnTokenUsage?.usageStatus).toBe("partial");
    usage.dispose();
    expect(handlers.size).toBe(0);
  });
});
