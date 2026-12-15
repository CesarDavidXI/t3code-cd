import type { IslandFeedEntry } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useEffect, useRef } from "react";
import * as Effect from "effect/Effect";
import { useAtomValue } from "@effect/atom-react";

import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { useQuietThreadShells } from "../state/entities";
import { environmentPresentations } from "../state/presentation";

const PROVIDER_BADGES: ReadonlyArray<readonly [string, string]> = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["copilot", "Copilot"],
  ["opencode", "OpenCode"],
  ["cursor", "Cursor"],
  ["gemini", "Gemini"],
  ["grok", "Grok"],
  ["kiro", "Kiro"],
];

function formatProviderBadge(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  const matched = PROVIDER_BADGES.find(([needle]) => lower.includes(needle));
  return matched ? matched[1] : raw.slice(0, 24);
}

export function useIslandStatusPublisher(): void {
  const m = useMessages();
  const threads = useQuietThreadShells();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const lastPublished = useRef("");
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const branding = bridge?.getAppBranding();
  const profile = branding?.profile ?? "personal";

  const activeThreads = threads
    .filter((thread) => thread.archivedAt === null)
    .toSorted((left, right) => {
      const rank = (t: (typeof threads)[number]) =>
        t.hasPendingApprovals || t.hasPendingUserInput
          ? 0
          : threadRuntimeIsActive(t.runtime)
            ? 1
            : t.hasActionableProposedPlan
              ? 2
              : 3;
      const rankDiff = rank(left) - rank(right);
      if (rankDiff !== 0) return rankDiff;
      return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    })
    .slice(0, 8);

  const status = {
    sourceId: `c3-${profile}`,
    label: profile === "work" ? m(msg("Work")) : m(msg("Personal")),
    kind: "profile" as const,
    accentColor: profile === "work" ? "#8b5cf6" : "#38bdf8",
    ttlSeconds: 180,
    runningCount: threads.filter((thread) => threadRuntimeIsActive(thread.runtime)).length,
    needsAttention: threads
      .flatMap((thread) => {
        if (!thread.hasPendingApprovals && !thread.hasPendingUserInput) return [];
        const kind: IslandFeedEntry["needsAttention"][number]["kind"] = thread.hasPendingUserInput
          ? "question"
          : "approval";
        return [
          {
            id: thread.id,
            title: thread.title || m(msg("Pending request")),
            detail:
              kind === "question"
                ? m(msg("Waiting for your answer"))
                : m(msg("Waiting for your approval")),
            kind,
          },
        ];
      })
      .slice(0, 32),
    sessions: activeThreads.map((thread) => {
      const sessionStatus = thread.hasPendingApprovals
        ? ("approval" as const)
        : thread.hasPendingUserInput
          ? ("question" as const)
          : threadRuntimeIsActive(thread.runtime)
            ? ("working" as const)
            : thread.hasActionableProposedPlan
              ? ("plan" as const)
              : ("done" as const);
      const provider = formatProviderBadge(
        thread.modelSelection?.instanceId ?? thread.providerInstanceId,
      );
      const detail =
        sessionStatus === "approval"
          ? m(msg("Waiting for approval"))
          : sessionStatus === "question"
            ? m(msg("Waiting for your answer"))
            : sessionStatus === "plan"
              ? m(msg("Plan ready for review"))
              : sessionStatus === "working"
                ? (thread.branch ?? m(msg("Working…")))
                : thread.branch
                  ? `${thread.branch} · ${m(msg("Done"))}`
                  : m(msg("Done, click to jump"));
      return {
        id: thread.id,
        title: thread.title || m(msg("Untitled thread")),
        status: sessionStatus,
        ...(provider === undefined ? {} : { provider }),
        detail,
        updatedAt: thread.updatedAt,
      };
    }),
    quotas: Array.from(presentations.values())
      .flatMap(
        (presentation) =>
          presentation.serverConfig?.providers.flatMap(
            (provider) =>
              provider.usageLimits?.windows.map((quota) => ({
                label: `${provider.displayName ?? provider.driver} ${quota.label}`,
                remainingPercent: Math.max(0, Math.min(100, 100 - quota.usedPercent)),
                ...(quota.resetsAt === undefined ? {} : { resetsAt: quota.resetsAt }),
              })) ?? [],
          ) ?? [],
      )
      .slice(0, 16),
  } satisfies Omit<IslandFeedEntry, "updatedAt">;
  const signature = JSON.stringify(status);

  // Keep the external desktop feed synchronized without adding requests or re-publishing on unrelated renders.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes the memoized in-memory status to the desktop process.
  useEffect(() => {
    const publishIslandStatus = bridge?.publishIslandStatus;
    if (!publishIslandStatus) return;
    const publish = () => {
      const entry: IslandFeedEntry = { ...status, updatedAt: new Date().toISOString() };
      void publishIslandStatus(entry).catch((error: unknown) =>
        Effect.runPromise(Effect.logWarning("Could not publish C3 Dynamic Island status", error)),
      );
    };
    if (signature !== lastPublished.current) {
      lastPublished.current = signature;
      publish();
    }
    const heartbeat = window.setInterval(publish, 60_000);
    return () => window.clearInterval(heartbeat);
  }, [bridge, signature, status]);
}
