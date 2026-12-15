import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AuthSourceControlWriteScope,
  type ScopedThreadRef,
  type VcsCommitGraphEntry,
  type VcsCommitGraphRef,
  type VcsCommitGraphScope,
  type VcsWorkingTreeChange,
} from "@t3tools/contracts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ArrowDownToLineIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudDownloadIcon,
  CloudIcon,
  CloudUploadIcon,
  FileDiffIcon,
  FolderGit2Icon,
  GitBranchIcon,
  MinusIcon,
  PlusIcon,
  TagIcon,
  TargetIcon,
} from "lucide-react";
import { useState } from "react";

import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject, useThreadWorkspace } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useGitStackedAction, useVcsPullAction } from "~/state/sourceControlActions";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { cn, randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { computeGitGraphLayout, type GitGraphRowLayout, visibleCommitRefs } from "./gitGraph.logic";

const GRAPH_PAGE_SIZE = 50;
const ROW_HEIGHT = 24;
const LANE_WIDTH = 14;
const RAIL_LEFT_PADDING = 10;

function laneX(lane: number): number {
  return RAIL_LEFT_PADDING + lane * LANE_WIDTH;
}

function splitFilePath(filePath: string): { readonly name: string; readonly dir: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex === -1) return { name: normalized, dir: "" };
  return {
    name: normalized.slice(slashIndex + 1),
    dir: normalized.slice(0, slashIndex),
  };
}

function statusBadgeClass(status: VcsWorkingTreeChange["status"]): string {
  switch (status) {
    case "A":
    case "?":
      return "text-diff-addition";
    case "D":
      return "text-diff-deletion";
    case "R":
    case "C":
      return "text-info";
    case "U":
      return "text-warning";
    default:
      return "text-warning";
  }
}

function statusBadgeLabel(status: VcsWorkingTreeChange["status"]): string {
  return status === "?" ? "U" : status;
}

function CommitGraphRail({
  row,
  laneCount,
}: {
  readonly row: GitGraphRowLayout;
  readonly laneCount: number;
}) {
  const width = RAIL_LEFT_PADDING * 2 + Math.max(laneCount - 1, 0) * LANE_WIDTH;
  const midY = ROW_HEIGHT / 2;
  const cx = laneX(row.lane);

  return (
    <svg
      width={width}
      height={ROW_HEIGHT}
      viewBox={`0 0 ${width} ${ROW_HEIGHT}`}
      className="shrink-0 overflow-visible"
      aria-hidden="true"
    >
      {row.passThroughLanes.map((segment) => {
        const x = laneX(segment.lane);
        return (
          <line
            key={`pass-${segment.lane}`}
            x1={x}
            y1={0}
            x2={x}
            y2={ROW_HEIGHT}
            stroke={segment.color}
            strokeWidth={1.75}
          />
        );
      })}
      {row.hasTopLine ? (
        <line x1={cx} y1={0} x2={cx} y2={midY} stroke={row.color} strokeWidth={1.75} />
      ) : null}
      {row.topConvergeEdges.map((edge) => {
        const x1 = laneX(edge.fromLane);
        const x2 = laneX(edge.toLane);
        return (
          <path
            key={`top-${edge.fromLane}-${edge.toLane}`}
            d={`M ${x1} 0 C ${x1} ${midY * 0.65}, ${x2} ${midY * 0.35}, ${x2} ${midY}`}
            fill="none"
            stroke={edge.color}
            strokeWidth={1.75}
          />
        );
      })}
      {row.bottomEdges.map((edge) => {
        const x1 = laneX(edge.fromLane);
        const x2 = laneX(edge.toLane);
        if (x1 === x2) {
          return (
            <line
              key={`bottom-${edge.fromLane}-${edge.toLane}`}
              x1={x1}
              y1={midY}
              x2={x2}
              y2={ROW_HEIGHT}
              stroke={edge.color}
              strokeWidth={1.75}
            />
          );
        }
        return (
          <path
            key={`bottom-${edge.fromLane}-${edge.toLane}`}
            d={`M ${x1} ${midY} C ${x1} ${ROW_HEIGHT * 0.85}, ${x2} ${midY + 2}, ${x2} ${ROW_HEIGHT}`}
            fill="none"
            stroke={edge.color}
            strokeWidth={1.75}
          />
        );
      })}
      {row.commit.isHead ? (
        <circle
          cx={cx}
          cy={midY}
          r={4}
          fill="var(--background)"
          stroke={row.color}
          strokeWidth={2}
        />
      ) : (
        <circle cx={cx} cy={midY} r={3.25} fill={row.color} />
      )}
    </svg>
  );
}

function CommitRefPill({ refItem }: { readonly refItem: VcsCommitGraphRef }) {
  const isRemote = refItem.kind === "remote";
  const isTag = refItem.kind === "tag";
  return (
    <span
      className={cn(
        "inline-flex max-w-36 shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-3xs leading-none font-medium",
        isTag
          ? "bg-muted text-muted-foreground"
          : refItem.isCurrent
            ? "bg-info text-info-foreground"
            : isRemote
              ? "bg-info/80 text-info-foreground"
              : "bg-info/15 text-info",
      )}
    >
      {isTag ? (
        <TagIcon className="size-2.5 shrink-0" />
      ) : isRemote ? (
        <CloudIcon className="size-2.5 shrink-0" />
      ) : (
        <TargetIcon className="size-2.5 shrink-0" />
      )}
      <span className="truncate">{refItem.name}</span>
    </span>
  );
}

function ChangeFileRow({
  change,
  staged,
  canWrite,
  busy,
  onToggleStage,
  onOpenDiff,
}: {
  readonly change: VcsWorkingTreeChange;
  readonly staged: boolean;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onToggleStage: (path: string) => void;
  readonly onOpenDiff: () => void;
}) {
  const gt = useGT();
  const { name, dir } = splitFilePath(change.path);
  return (
    <div className="group flex h-6 items-center gap-1.5 px-2 text-xs hover:bg-accent/60">
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            onClick={onOpenDiff}
          />
        }
        label={change.path}
      >
        <span className="truncate text-foreground">{name}</span>
        {dir.length > 0 ? (
          <span className="min-w-0 truncate text-2xs text-muted-foreground/75">{dir}</span>
        ) : null}
      </SharedTooltipTrigger>
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label={gt`Open diff`}
              onClick={onOpenDiff}
            />
          }
          label={gt`Open diff`}
        >
          <FileDiffIcon className="size-3" />
        </SharedTooltipTrigger>
        {canWrite ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                disabled={busy}
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                aria-label={staged ? gt`Unstage file` : gt`Stage file`}
                onClick={() => onToggleStage(change.path)}
              />
            }
            label={staged ? gt`Unstage file` : gt`Stage file`}
          >
            {staged ? <MinusIcon className="size-3" /> : <PlusIcon className="size-3" />}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <span
        className={cn(
          "w-3.5 shrink-0 text-center font-mono text-2xs font-semibold",
          statusBadgeClass(change.status),
        )}
      >
        {statusBadgeLabel(change.status)}
      </span>
    </div>
  );
}

export interface SourceControlPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}

export default function SourceControlPanel({ threadRef, visible }: SourceControlPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const threadWorkspace = useThreadWorkspace(threadRef);
  const project = useProject(
    threadWorkspace
      ? { environmentId: threadRef.environmentId, projectId: threadWorkspace.projectId }
      : null,
  );
  const cwd = threadWorkspace?.worktreePath ?? project?.workspaceRoot ?? null;
  const environmentId = threadRef.environmentId;
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);

  const [changesExpanded, setChangesExpanded] = useState(true);
  const [graphExpanded, setGraphExpanded] = useState(true);
  const [graphScope, setGraphScope] = useState<VcsCommitGraphScope>("all");
  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(null);
  const [extraCommits, setExtraCommits] = useState<ReadonlyArray<VcsCommitGraphEntry>>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<number | null | undefined>(undefined);
  const [busyAction, setBusyAction] = useState<
    "fetch" | "pull" | "push" | "refresh" | "stage" | "loadMore" | null
  >(null);

  const changesQuery = useEnvironmentQuery(
    visible && cwd !== null
      ? vcsEnvironment.workingTreeChanges({ environmentId, input: { cwd } })
      : null,
  );
  const graphQuery = useEnvironmentQuery(
    visible && cwd !== null
      ? vcsEnvironment.commitGraph({
          environmentId,
          input: { cwd, scope: graphScope, limit: GRAPH_PAGE_SIZE },
        })
      : null,
  );

  const runFetch = useAtomCommand(vcsEnvironment.fetch, { reportFailure: false });
  const runRefreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const runStageFiles = useAtomCommand(vcsEnvironment.stageFiles, { reportFailure: false });
  const runUnstageFiles = useAtomCommand(vcsEnvironment.unstageFiles, { reportFailure: false });
  const runLoadCommitGraphPage = useAtomCommand(vcsEnvironment.loadCommitGraphPage, {
    reportFailure: false,
  });
  const pullAction = useVcsPullAction({ environmentId, cwd });
  const stackedAction = useGitStackedAction({ environmentId, cwd });

  const baseCommits = graphQuery.data?.commits ?? [];
  const allCommits =
    extraCommits.length === 0
      ? baseCommits
      : [
          ...baseCommits,
          ...extraCommits.filter((extra) => !baseCommits.some((base) => base.sha === extra.sha)),
        ];
  const nextCursor =
    extraNextCursor !== undefined ? extraNextCursor : (graphQuery.data?.nextCursor ?? null);
  const graphLayout = computeGitGraphLayout(allCommits);
  const repoLabel = graphQuery.data?.repoLabel ?? project?.title ?? "";
  const currentBranch = graphQuery.data?.currentBranch ?? null;

  const stagedChanges = changesQuery.data?.staged ?? [];
  const unstagedChanges = [
    ...(changesQuery.data?.unstaged ?? []),
    ...(changesQuery.data?.untracked ?? []),
  ];
  const totalChangesCount = stagedChanges.length + unstagedChanges.length;

  const reportError = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: errorDisplayMessage(error, messages) ?? String(error),
      }),
    );
  };

  const refreshAll = async () => {
    if (cwd === null) return;
    setBusyAction("refresh");
    setExtraCommits([]);
    setExtraNextCursor(undefined);
    try {
      await runRefreshStatus({ environmentId, input: { cwd } });
      changesQuery.refresh();
      graphQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetch = async () => {
    if (cwd === null || !canWrite) return;
    setBusyAction("fetch");
    try {
      const result = await runFetch({ environmentId, input: { cwd } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Git fetch failed")), squashAtomCommandFailure(result));
        return;
      }
      setExtraCommits([]);
      setExtraNextCursor(undefined);
      graphQuery.refresh();
      changesQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handlePull = async () => {
    if (cwd === null || !canWrite) return;
    setBusyAction("pull");
    try {
      const result = await pullAction.run();
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Git pull failed")), squashAtomCommandFailure(result));
        return;
      }
      setExtraCommits([]);
      setExtraNextCursor(undefined);
      graphQuery.refresh();
      changesQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async () => {
    if (cwd === null || !canWrite) return;
    setBusyAction("push");
    try {
      const result = await stackedAction.run({
        actionId: randomUUID(),
        action: "push",
        threadId: threadRef.threadId,
        ...(threadWorkspace ? { projectId: threadWorkspace.projectId } : {}),
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Git push failed")), squashAtomCommandFailure(result));
        return;
      }
      setExtraCommits([]);
      setExtraNextCursor(undefined);
      graphQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleStage = async (paths?: readonly string[]) => {
    if (cwd === null || !canWrite) return;
    setBusyAction("stage");
    try {
      const result = await runStageFiles({
        environmentId,
        input: paths ? { cwd, paths: [...paths] } : { cwd },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Failed to stage files")), squashAtomCommandFailure(result));
        return;
      }
      changesQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnstage = async (paths?: readonly string[]) => {
    if (cwd === null || !canWrite) return;
    setBusyAction("stage");
    try {
      const result = await runUnstageFiles({
        environmentId,
        input: paths ? { cwd, paths: [...paths] } : { cwd },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Failed to unstage files")), squashAtomCommandFailure(result));
        return;
      }
      changesQuery.refresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoadMore = async () => {
    if (cwd === null || nextCursor === null) return;
    setBusyAction("loadMore");
    try {
      const result = await runLoadCommitGraphPage({
        environmentId,
        input: { cwd, scope: graphScope, limit: GRAPH_PAGE_SIZE, cursor: nextCursor },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportError(messages(msg("Failed to load more commits")), squashAtomCommandFailure(result));
        return;
      }
      if (result._tag === "Success") {
        setExtraCommits((previous) => [...previous, ...result.value.commits]);
        setExtraNextCursor(result.value.nextCursor);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const openWorkingTreeDiff = () => {
    useDiffPanelStore.getState().selectGitScope(threadRef, "unstaged");
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  const openCommitDiff = (sha: string) => {
    useDiffPanelStore.getState().selectCommit(threadRef, sha, null);
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  const toggleGraphScope = () => {
    setGraphScope((current) => (current === "all" ? "current" : "all"));
    setExtraCommits([]);
    setExtraNextCursor(undefined);
  };

  if (cwd === null) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        <T>Open a Git repository thread to inspect Source Control.</T>
      </div>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-col bg-background text-foreground">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
        <span className="text-xs font-semibold tracking-wide text-foreground">
          <T>Source Control</T>
        </span>
        {totalChangesCount > 0 ? (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs font-medium tabular-nums text-muted-foreground">
            {totalChangesCount}
          </span>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex min-w-0 flex-col divide-y divide-border/50">
          {/* Collapsible Changes section */}
          <section className="min-w-0">
            <div className="flex h-7 items-center justify-between gap-1 px-2 hover:bg-accent/40">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-semibold text-foreground"
                aria-expanded={changesExpanded}
                onClick={() => setChangesExpanded((open) => !open)}
              >
                {changesExpanded ? (
                  <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">
                  <T>Changes</T>
                </span>
                {totalChangesCount > 0 ? (
                  <span className="ml-1 rounded-full bg-muted px-1.5 py-px text-3xs font-medium tabular-nums text-muted-foreground">
                    {totalChangesCount}
                  </span>
                ) : null}
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                {canWrite && unstagedChanges.length > 0 ? (
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                        aria-label={gt`Stage all changes`}
                        onClick={() => void handleStage()}
                      />
                    }
                    label={gt`Stage all changes`}
                  >
                    <PlusIcon className="size-3.5" />
                  </SharedTooltipTrigger>
                ) : null}
                {canWrite && stagedChanges.length > 0 ? (
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                        aria-label={gt`Unstage all changes`}
                        onClick={() => void handleUnstage()}
                      />
                    }
                    label={gt`Unstage all changes`}
                  >
                    <MinusIcon className="size-3.5" />
                  </SharedTooltipTrigger>
                ) : null}
              </div>
            </div>

            {changesExpanded ? (
              <div className="pb-1.5">
                {changesQuery.isPending && !changesQuery.data ? (
                  <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                    <Spinner className="size-3" />
                    <T>Loading changes...</T>
                  </div>
                ) : totalChangesCount === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    <T>No working tree changes.</T>
                  </div>
                ) : (
                  <div className="flex flex-col">
                    {stagedChanges.length > 0 ? (
                      <div className="mt-0.5">
                        <div className="flex items-center justify-between px-3 py-0.5 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                          <span>
                            <T>Staged Changes</T>
                          </span>
                          <span className="tabular-nums">{stagedChanges.length}</span>
                        </div>
                        {stagedChanges.map((change) => (
                          <ChangeFileRow
                            key={`staged:${change.path}`}
                            change={change}
                            staged
                            canWrite={canWrite}
                            busy={busyAction !== null}
                            onToggleStage={(filePath) => void handleUnstage([filePath])}
                            onOpenDiff={openWorkingTreeDiff}
                          />
                        ))}
                      </div>
                    ) : null}
                    {unstagedChanges.length > 0 ? (
                      <div className="mt-0.5">
                        {stagedChanges.length > 0 ? (
                          <div className="flex items-center justify-between px-3 py-0.5 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                            <span>
                              <T>Changes</T>
                            </span>
                            <span className="tabular-nums">{unstagedChanges.length}</span>
                          </div>
                        ) : null}
                        {unstagedChanges.map((change) => (
                          <ChangeFileRow
                            key={`unstaged:${change.path}`}
                            change={change}
                            staged={false}
                            canWrite={canWrite}
                            busy={busyAction !== null}
                            onToggleStage={(filePath) => void handleStage([filePath])}
                            onOpenDiff={openWorkingTreeDiff}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </section>

          {/* Collapsible Graph section */}
          <section className="min-w-0">
            <div className="flex h-7 items-center gap-1 px-2 hover:bg-accent/40">
              <button
                type="button"
                className="flex shrink-0 items-center gap-1 text-xs font-semibold text-foreground"
                aria-expanded={graphExpanded}
                onClick={() => setGraphExpanded((open) => !open)}
              >
                {graphExpanded ? (
                  <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span>
                  <T>Graph</T>
                </span>
              </button>

              {repoLabel ? (
                <SharedTooltipTrigger
                  render={
                    <span className="ml-1 flex min-w-0 flex-1 items-center gap-1 truncate text-2xs text-muted-foreground" />
                  }
                  label={repoLabel}
                >
                  <FolderGit2Icon className="size-3 shrink-0" />
                  <span className="truncate">{repoLabel}</span>
                </SharedTooltipTrigger>
              ) : (
                <span className="flex-1" />
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      className="inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                      aria-label={
                        graphScope === "all"
                          ? gt`Showing all branches. Click to show current branch only.`
                          : gt`Showing current branch. Click to show all branches.`
                      }
                      onClick={toggleGraphScope}
                    />
                  }
                  label={
                    graphScope === "all"
                      ? gt`Filter: All refs (click for current branch)`
                      : gt`Filter: Current branch (click for all refs)`
                  }
                >
                  <GitBranchIcon className="size-3 shrink-0" />
                  <span className="max-w-16 truncate">
                    {graphScope === "all" ? <T>All</T> : (currentBranch ?? "HEAD")}
                  </span>
                </SharedTooltipTrigger>

                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={!canWrite || busyAction !== null}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      aria-label={gt`Fetch`}
                      onClick={() => void handleFetch()}
                    />
                  }
                  label={gt`Fetch`}
                >
                  <CloudDownloadIcon
                    className={cn("size-3.5", busyAction === "fetch" && "opacity-60")}
                  />
                </SharedTooltipTrigger>

                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={!canWrite || busyAction !== null}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      aria-label={gt`Pull`}
                      onClick={() => void handlePull()}
                    />
                  }
                  label={gt`Pull`}
                >
                  <ArrowDownToLineIcon
                    className={cn("size-3.5", busyAction === "pull" && "opacity-60")}
                  />
                </SharedTooltipTrigger>

                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={!canWrite || busyAction !== null}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      aria-label={gt`Push`}
                      onClick={() => void handlePush()}
                    />
                  }
                  label={gt`Push`}
                >
                  <CloudUploadIcon
                    className={cn("size-3.5", busyAction === "push" && "opacity-60")}
                  />
                </SharedTooltipTrigger>

                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      aria-label={gt`Refresh`}
                      onClick={() => void refreshAll()}
                    />
                  }
                  label={gt`Refresh`}
                >
                  <RefreshIcon size="sm" refreshing={busyAction === "refresh"} />
                </SharedTooltipTrigger>
              </div>
            </div>

            {graphExpanded ? (
              <div className="pb-2">
                {graphQuery.isPending && allCommits.length === 0 ? (
                  <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                    <Spinner className="size-3" />
                    <T>Loading commit graph...</T>
                  </div>
                ) : graphLayout.rows.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-muted-foreground">
                    <T>No commits found.</T>
                  </div>
                ) : (
                  <div className="flex flex-col">
                    {graphLayout.rows.map((row) => {
                      const isSelected = selectedCommitSha === row.commit.sha;
                      const { visible: pills, overflowCount } = visibleCommitRefs(
                        row.commit.refs,
                        2,
                      );
                      const relativeTime = formatRelativeTimeLabel(
                        row.commit.committedAt,
                        undefined,
                        messages,
                      );
                      return (
                        <div key={row.commit.sha} className="min-w-0">
                          <SharedTooltipTrigger
                            render={
                              <button
                                type="button"
                                className={cn(
                                  "flex h-6 w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs hover:bg-accent/60",
                                  isSelected && "bg-accent/80",
                                )}
                                onClick={() =>
                                  setSelectedCommitSha((current) =>
                                    current === row.commit.sha ? null : row.commit.sha,
                                  )
                                }
                                onDoubleClick={() => openCommitDiff(row.commit.sha)}
                              />
                            }
                            label={
                              <div className="max-w-72 space-y-0.5 text-xs">
                                <div className="font-medium break-words">{row.commit.subject}</div>
                                <div className="text-2xs text-muted-foreground">
                                  {row.commit.shortSha} · {row.commit.authorName} · {relativeTime}
                                </div>
                              </div>
                            }
                            side="left"
                          >
                            <CommitGraphRail row={row} laneCount={graphLayout.laneCount} />
                            <span
                              className={cn(
                                "min-w-0 flex-1 truncate",
                                row.commit.isHead
                                  ? "font-semibold text-foreground"
                                  : "text-foreground/90",
                              )}
                            >
                              {row.commit.subject}
                            </span>
                            {pills.length > 0 ? (
                              <span className="flex shrink-0 items-center gap-1">
                                {pills.map((refItem) => (
                                  <CommitRefPill
                                    key={`${refItem.kind}:${refItem.name}`}
                                    refItem={refItem}
                                  />
                                ))}
                                {overflowCount > 0 ? (
                                  <span className="rounded-full bg-muted px-1 py-0.5 text-3xs leading-none text-muted-foreground">
                                    +{overflowCount}
                                  </span>
                                ) : null}
                              </span>
                            ) : null}
                          </SharedTooltipTrigger>

                          {isSelected ? (
                            <div className="mx-2 my-1 rounded-md border border-border/70 bg-muted/40 p-2 text-xs">
                              <div className="font-medium break-words text-foreground">
                                {row.commit.subject}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                                <span className="font-mono">
                                  <Var>{row.commit.shortSha}</Var> ·{" "}
                                  <Var>{row.commit.authorName}</Var> · <Var>{relativeTime}</Var>
                                </span>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() => openCommitDiff(row.commit.sha)}
                                >
                                  <FileDiffIcon className="size-3" />
                                  <T>View Diff</T>
                                </Button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}

                    {nextCursor !== null ? (
                      <div className="px-3 pt-2">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busyAction === "loadMore"}
                          onClick={() => void handleLoadMore()}
                        >
                          {busyAction === "loadMore" ? (
                            <Spinner className="size-3" />
                          ) : (
                            <T>Load more commits</T>
                          )}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
