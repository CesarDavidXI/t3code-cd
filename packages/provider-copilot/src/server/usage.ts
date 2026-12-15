import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import type {
  OrchestrationV2ProviderTurn,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

type QuotaResult = Awaited<ReturnType<CopilotClient["rpc"]["account"]["getQuota"]>>;

const externalUsage = {
  label: "GitHub Copilot usage",
  url: "https://github.com/settings/copilot",
};
const quotaLabels = {
  premium_interactions: "Included Copilot quota",
  chat: "Chat requests",
  completions: "Completions",
};

export async function probeCopilotQuota(
  checkedAt: string,
  load: () => Promise<QuotaResult>,
): Promise<ServerProviderUsageLimits> {
  try {
    const { quotaSnapshots } = await load();
    const windows: ServerProviderUsageWindow[] = [];
    for (const [id, label] of Object.entries(quotaLabels)) {
      const quota = quotaSnapshots?.[id];
      if (quota === undefined || quota.isUnlimitedEntitlement || quota.entitlementRequests <= 0) {
        continue;
      }
      const remaining = quota.remainingPercentage;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
      const reset = quota.resetDate ? DateTime.make(quota.resetDate) : Option.none();
      windows.push({
        id,
        label,
        kind: "monthly",
        usedPercent: 100 - remaining,
        ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
      });
    }
    return {
      ...(windows.length > 0
        ? makeUsageLimits({ checkedAt, windows })
        : makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: "GitHub did not report a finite request quota for this account.",
          })),
      externalUsage,
    };
  } catch {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "The Copilot SDK could not load account quotas.",
      }),
      externalUsage,
    };
  }
}

function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type TurnUsage = Pick<OrchestrationV2ProviderTurn, "tokenUsage" | "turnTokenUsage">;
const tokenFields = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  cacheReadTokens: "cachedInputTokens",
  cacheWriteTokens: "cacheCreationTokens",
  reasoningTokens: "reasoningTokens",
} as const;

export function observeCopilotTurnUsage(
  session: Pick<CopilotSession, "on">,
  isCurrent: () => boolean,
) {
  let tokenUsage: TurnUsage["tokenUsage"];
  const counts: Partial<Record<(typeof tokenFields)[keyof typeof tokenFields], number>> = {};
  const seen = new Set<string>();
  const models = new Set<string>();
  let hasSubagents = false;
  let missingTotals = false;

  const unsubscribeContext = session.on("session.usage_info", (event) => {
    if (!isCurrent() || event.checkpoint || event.agentId) return;
    const usedTokens = tokenCount(event.data.currentTokens);
    if (usedTokens === undefined) return;
    const maxTokens = tokenCount(event.data.tokenLimit);
    tokenUsage = {
      usedTokens,
      ...(maxTokens ? { maxTokens } : {}),
      updatedAt: event.timestamp,
    };
  });
  const unsubscribeUsage = session.on("assistant.usage", (event) => {
    if (!isCurrent() || event.checkpoint) return;
    if (event.agentId) {
      hasSubagents = true;
      return;
    }
    if (event.id && seen.has(event.id)) return;
    if (event.id) seen.add(event.id);
    const { data } = event;
    const model = data.model?.trim();
    if (model) models.add(model);
    if (tokenCount(data.inputTokens) === undefined || tokenCount(data.outputTokens) === undefined) {
      missingTotals = true;
    }
    for (const source of Object.keys(tokenFields) as Array<keyof typeof tokenFields>) {
      const value = tokenCount(data[source]);
      const target = tokenFields[source];
      if (value !== undefined) counts[target] = (counts[target] ?? 0) + value;
    }
  });

  return {
    snapshot(completed: boolean): TurnUsage {
      const { inputTokens, outputTokens } = counts;
      const common = {
        ...counts,
        usageScope: "main_agent" as const,
        hasSubagents,
        ...(models.size > 0 ? { models: [...models] } : {}),
      };
      return {
        ...(tokenUsage ? { tokenUsage } : {}),
        turnTokenUsage:
          completed && !missingTotals && inputTokens !== undefined && outputTokens !== undefined
            ? { ...common, usageStatus: "complete", inputTokens, outputTokens }
            : {
                ...common,
                usageStatus: Object.keys(counts).length > 0 ? "partial" : "unavailable",
              },
      };
    },
    dispose() {
      unsubscribeContext();
      unsubscribeUsage();
    },
  };
}
