import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { describe, expect, it } from "@effect/vitest";
import { observeCopilotTurnUsage, probeCopilotQuota } from "./usage.ts";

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
