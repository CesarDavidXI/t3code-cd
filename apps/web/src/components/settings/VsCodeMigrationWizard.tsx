import type {
  EnvironmentId,
  ProjectId,
  VsCodeMigrationApplyResult,
  VsCodeMigrationOutcome,
  VsCodeMigrationScanResult,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  buildApplyInput,
  countSelectedItems,
  initialSelectionFromScan,
  parseWorkspaceFilePaths,
  setChatSessionTargetProject,
  summarizeApplyResult,
  toggleSelectionId,
  totalAlreadyActiveCount,
  type VsCodeMigrationSelectionState,
  type VsCodeMigrationWizardStep,
} from "./vscodeMigrationWizard.logic";

interface VsCodeMigrationWizardProps {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}

function outcomeBadgeVariant(outcome: VsCodeMigrationOutcome) {
  if (outcome === "imported") return "success" as const;
  if (outcome === "skipped") return "secondary" as const;
  return "error" as const;
}

function extractFailureMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.length > 0) return squashed.message;
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.length > 0
  ) {
    return squashed.message;
  }
  const pretty = Cause.pretty(cause);
  return pretty.length > 0 ? pretty : fallback;
}

export function VsCodeMigrationWizard({ environmentId, onClose }: VsCodeMigrationWizardProps) {
  const gt = useGT();
  const { groups } = useSettingsScope();
  const canApply = useAtomValue(
    serverEnvironment.vscodeApplyMigration.permissionAtom(environmentId),
  );
  const runScanCommand = useAtomCommand(serverEnvironment.vscodeScanMigration, {
    reportFailure: false,
  });
  const runApplyCommand = useAtomCommand(serverEnvironment.vscodeApplyMigration, {
    reportFailure: false,
  });

  const availableProjects: Array<{ readonly id: ProjectId; readonly label: string }> = [];
  for (const group of groups) {
    const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
    for (const member of local) {
      availableProjects.push({
        id: member.id,
        label:
          local.length > 1 ? `${group.displayName} (${member.workspaceRoot})` : group.displayName,
      });
    }
  }

  const [step, setStep] = useState<VsCodeMigrationWizardStep>("scan");
  const [customUserDir, setCustomUserDir] = useState("");
  const [workspaceFilesText, setWorkspaceFilesText] = useState("");
  const [showCustomPaths, setShowCustomPaths] = useState(false);
  const [showAlreadyActive, setShowAlreadyActive] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<VsCodeMigrationScanResult | null>(null);
  const [selection, setSelection] = useState<VsCodeMigrationSelectionState>({
    mcpServerIds: new Set(),
    instructionFileIds: new Set(),
    workspaceProjectIds: new Set(),
    chatSessionIds: new Set(),
    chatTargetProjects: {},
  });
  const [applyResult, setApplyResult] = useState<VsCodeMigrationApplyResult | null>(null);
  const initialScanStarted = useRef(false);

  const runScan = async (overrides?: {
    readonly vscodeUserDir?: string;
    readonly workspaceFiles?: ReadonlyArray<string>;
  }) => {
    setStep("scan");
    setScanError(null);
    const dir = (overrides?.vscodeUserDir ?? customUserDir).trim();
    const wsFiles = overrides?.workspaceFiles ?? parseWorkspaceFilePaths(workspaceFilesText);
    const result = await runScanCommand({
      environmentId,
      input: {
        ...(dir.length > 0 ? { vscodeUserDir: dir } : {}),
        ...(wsFiles.length > 0 ? { workspaceFiles: [...wsFiles] } : {}),
      },
    });
    if (result._tag === "Failure") {
      setScanError(extractFailureMessage(result.cause, gt`Could not scan VS Code configuration.`));
      setStep("review");
      return;
    }
    setScanResult(result.value);
    setSelection(initialSelectionFromScan(result.value));
    setStep("review");
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Kick off the initial VS Code environment scan when the wizard mounts.
  useEffect(() => {
    if (initialScanStarted.current) return;
    initialScanStarted.current = true;
    void (async () => {
      const result = await runScanCommand({ environmentId, input: {} });
      if (result._tag === "Failure") {
        setScanError(
          extractFailureMessage(result.cause, gt`Could not scan VS Code configuration.`),
        );
        setStep("review");
        return;
      }
      setScanResult(result.value);
      setSelection(initialSelectionFromScan(result.value));
      setStep("review");
    })();
  }, [environmentId, gt, runScanCommand]);

  const handleApply = async () => {
    if (scanResult === null || !canApply) return;
    setStep("applying");
    const input = buildApplyInput({
      vscodeUserDir: customUserDir,
      workspaceFiles: parseWorkspaceFilePaths(workspaceFilesText),
      selection,
    });
    const result = await runApplyCommand({ environmentId, input });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`VS Code import failed`,
        description: extractFailureMessage(result.cause, gt`Could not apply migration.`),
      });
      setStep("review");
      return;
    }
    setApplyResult(result.value);
    setStep("results");
    const summary = summarizeApplyResult(result.value);
    toastManager.add({
      type: summary.failed > 0 ? "warning" : "success",
      title: gt`VS Code import finished`,
      description: gt`${summary.imported} imported, ${summary.skipped} skipped, ${summary.failed} failed.`,
    });
  };

  const selectedCount = countSelectedItems(selection);
  const alreadyActiveCount = scanResult ? totalAlreadyActiveCount(scanResult.alreadyActive) : 0;
  const busy = step === "scan" || step === "applying";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import from VS Code</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Scan your local VS Code &amp; Copilot setup and bring over MCP servers, instructions,
              workspace repositories, and chat history without modifying VS Code files.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {step === "scan" ? (
              <div className="flex flex-col items-center justify-center gap-3 py-10 text-sm text-muted-foreground">
                <Spinner />
                <span>
                  <T>Scanning VS Code User config and ~/.copilot/…</T>
                </span>
              </div>
            ) : null}

            {step === "applying" ? (
              <div className="flex flex-col items-center justify-center gap-3 py-10 text-sm text-muted-foreground">
                <Spinner />
                <span>
                  <T>Applying selected items…</T>
                </span>
              </div>
            ) : null}

            {step === "review" ? (
              <div className="space-y-4">
                {/* Custom paths / Rescan bar */}
                <div className="rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      className="flex items-center gap-1.5 text-xs font-medium text-foreground"
                      onClick={() => setShowCustomPaths((v) => !v)}
                    >
                      {showCustomPaths ? (
                        <ChevronDownIcon className="size-3.5" />
                      ) : (
                        <ChevronRightIcon className="size-3.5" />
                      )}
                      <span>
                        <T>
                          Source:{" "}
                          <Var>
                            <span className="font-mono text-muted-foreground">
                              {scanResult?.vscodeUserDir ??
                                (customUserDir || gt`Default VS Code profile`)}
                            </span>
                          </Var>
                        </T>
                      </span>
                    </button>
                    <Button size="xs" variant="outline" onClick={() => void runScan()}>
                      <RefreshCwIcon aria-hidden />
                      <T>Rescan</T>
                    </Button>
                  </div>

                  {showCustomPaths ? (
                    <div className="mt-3 space-y-2.5 border-t border-border pt-3">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">
                          <T>Custom VS Code User directory (optional)</T>
                        </label>
                        <Input
                          size="sm"
                          font="mono"
                          value={customUserDir}
                          onChange={(e) => setCustomUserDir(e.target.value)}
                          placeholder={scanResult?.vscodeUserDir ?? gt`Leave blank for OS default`}
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">
                          <T>.code-workspace file paths (optional, one per line)</T>
                        </label>
                        <Textarea
                          size="sm"
                          rows={2}
                          value={workspaceFilesText}
                          onChange={(e) => setWorkspaceFilesText(e.target.value)}
                          placeholder={gt`C:\\Dev\\my-team.code-workspace`}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>

                {scanError !== null ? (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                    {scanError}
                  </div>
                ) : null}

                {scanResult !== null && !scanResult.vscodeFound ? (
                  <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
                    <T>
                      VS Code User directory was not found at{" "}
                      <Var>
                        <span className="font-mono">{scanResult.vscodeUserDir}</span>
                      </Var>
                      . Expand Source above to point to a custom profile folder or add
                      `.code-workspace` files.
                    </T>
                  </div>
                ) : null}

                {/* Already Active in C3 Code */}
                {scanResult !== null ? (
                  <div className="rounded-lg border border-border p-3">
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium"
                      onClick={() => setShowAlreadyActive((v) => !v)}
                    >
                      <span className="flex items-center gap-2">
                        <CheckCircle2Icon className="size-4 text-success" />
                        <span>
                          <T>Already active in C3 Code (~/.copilot/ &amp; settings)</T>
                        </span>
                      </span>
                      <span className="flex items-center gap-1.5">
                        <Badge variant="success" size="sm">
                          <T>
                            <Var>{alreadyActiveCount}</Var> active
                          </T>
                        </Badge>
                        {showAlreadyActive ? (
                          <ChevronDownIcon className="size-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRightIcon className="size-3.5 text-muted-foreground" />
                        )}
                      </span>
                    </button>
                    {showAlreadyActive ? (
                      <div className="mt-2.5 grid gap-1.5 border-t border-border pt-2.5 text-xs text-muted-foreground">
                        <div>
                          <span className="font-medium text-foreground">
                            <T>Instructions:</T>
                          </span>{" "}
                          {scanResult.alreadyActive.instructions.join(", ") || gt`None`}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">
                            <T>Agents:</T>
                          </span>{" "}
                          {scanResult.alreadyActive.agents.join(", ") || gt`None`}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">
                            <T>Skills:</T>
                          </span>{" "}
                          {scanResult.alreadyActive.skills.join(", ") || gt`None`}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">
                            <T>Hooks:</T>
                          </span>{" "}
                          {scanResult.alreadyActive.hooks.join(", ") || gt`None`}
                        </div>
                        <div>
                          <span className="font-medium text-foreground">
                            <T>MCP Servers:</T>
                          </span>{" "}
                          {scanResult.alreadyActive.mcpServers.join(", ") || gt`None`}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* MCP Servers */}
                {scanResult !== null && scanResult.mcpServers.length > 0 ? (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>
                        MCP Servers (<Var>{scanResult.mcpServers.length}</Var>)
                      </T>
                    </h4>
                    <div className="divide-y divide-border rounded-lg border border-border">
                      {scanResult.mcpServers.map((item) => {
                        const ready = item.status === "ready";
                        const checked = selection.mcpServerIds.has(item.id);
                        return (
                          <label key={item.id} className="flex items-start gap-2.5 p-2.5 text-xs">
                            <Checkbox
                              checked={checked}
                              disabled={!ready}
                              onCheckedChange={() =>
                                setSelection((prev) => ({
                                  ...prev,
                                  mcpServerIds: toggleSelectionId(prev.mcpServerIds, item.id),
                                }))
                              }
                            />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {item.name || item.originalName}
                                </span>
                                <Badge variant="outline" size="sm">
                                  {item.transportType}
                                </Badge>
                                {item.hasSecretPlaceholders ? (
                                  <Badge variant="warning" size="sm">
                                    <T>Needs secret</T>
                                  </Badge>
                                ) : null}
                                {!ready ? (
                                  <Badge
                                    variant={item.status === "unsupported" ? "error" : "secondary"}
                                    size="sm"
                                  >
                                    {item.status}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="truncate font-mono text-2xs text-muted-foreground">
                                {item.summary}
                              </div>
                              {item.reason ? (
                                <div className="text-2xs text-muted-foreground">{item.reason}</div>
                              ) : null}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Instructions & Agents */}
                {scanResult !== null && scanResult.instructionFiles.length > 0 ? (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>
                        Instructions &amp; Agents (<Var>{scanResult.instructionFiles.length}</Var>)
                      </T>
                    </h4>
                    <div className="divide-y divide-border rounded-lg border border-border">
                      {scanResult.instructionFiles.map((item) => {
                        const ready = item.status === "ready";
                        const checked = selection.instructionFileIds.has(item.id);
                        return (
                          <label key={item.id} className="flex items-start gap-2.5 p-2.5 text-xs">
                            <Checkbox
                              checked={checked}
                              disabled={!ready}
                              onCheckedChange={() =>
                                setSelection((prev) => ({
                                  ...prev,
                                  instructionFileIds: toggleSelectionId(
                                    prev.instructionFileIds,
                                    item.id,
                                  ),
                                }))
                              }
                            />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">{item.fileName}</span>
                                <Badge variant="outline" size="sm">
                                  {item.targetKind}
                                </Badge>
                                {!ready ? (
                                  <Badge variant="secondary" size="sm">
                                    <T>already-exists</T>
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="truncate font-mono text-2xs text-muted-foreground">
                                → {item.targetPath}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Workspace Projects */}
                {scanResult !== null && scanResult.workspaceProjects.length > 0 ? (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>
                        Workspace Projects (<Var>{scanResult.workspaceProjects.length}</Var>)
                      </T>
                    </h4>
                    <div className="divide-y divide-border rounded-lg border border-border">
                      {scanResult.workspaceProjects.map((item) => {
                        const ready = item.status === "ready";
                        const checked = selection.workspaceProjectIds.has(item.id);
                        return (
                          <label key={item.id} className="flex items-start gap-2.5 p-2.5 text-xs">
                            <Checkbox
                              checked={checked}
                              disabled={!ready}
                              onCheckedChange={() =>
                                setSelection((prev) => ({
                                  ...prev,
                                  workspaceProjectIds: toggleSelectionId(
                                    prev.workspaceProjectIds,
                                    item.id,
                                  ),
                                }))
                              }
                            />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">{item.name}</span>
                                {item.isGitRepo ? (
                                  <Badge variant="outline" size="sm">
                                    <FolderGit2Icon className="size-3" />
                                    <T>Git</T>
                                  </Badge>
                                ) : null}
                                {!ready ? (
                                  <Badge
                                    variant={item.status === "missing" ? "error" : "secondary"}
                                    size="sm"
                                  >
                                    {item.status}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="truncate font-mono text-2xs text-muted-foreground">
                                {item.path}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Copilot Chat Sessions */}
                {scanResult !== null && scanResult.chatSessions.length > 0 ? (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>
                        Copilot Chat Sessions (<Var>{scanResult.chatSessions.length}</Var>)
                      </T>
                    </h4>
                    <div className="divide-y divide-border rounded-lg border border-border">
                      {scanResult.chatSessions.map((item) => {
                        const targetProjectId =
                          selection.chatTargetProjects[item.id] ?? item.matchedProjectId;
                        const selectable =
                          item.status === "ready" ||
                          (item.status === "unmatched-project" && targetProjectId !== undefined);
                        const checked = selection.chatSessionIds.has(item.id);
                        return (
                          <div key={item.id} className="flex items-start gap-2.5 p-2.5 text-xs">
                            <Checkbox
                              checked={checked}
                              disabled={!selectable}
                              onCheckedChange={() =>
                                setSelection((prev) => ({
                                  ...prev,
                                  chatSessionIds: toggleSelectionId(prev.chatSessionIds, item.id),
                                }))
                              }
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">{item.title}</span>
                                <Badge variant="outline" size="sm">
                                  <T>
                                    <Var>{item.messageCount}</Var> msgs
                                  </T>
                                </Badge>
                                {item.status === "already-imported" || item.status === "empty" ? (
                                  <Badge variant="secondary" size="sm">
                                    {item.status}
                                  </Badge>
                                ) : null}
                              </div>
                              {item.matchedProjectTitle ? (
                                <div className="text-2xs text-muted-foreground">
                                  <T>
                                    Matched project: <Var>{item.matchedProjectTitle}</Var>
                                  </T>
                                </div>
                              ) : item.status === "unmatched-project" ? (
                                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                  <span className="text-2xs text-muted-foreground">
                                    <T>Target project:</T>
                                  </span>
                                  <Select
                                    value={targetProjectId ?? ""}
                                    onValueChange={(value) => {
                                      const nextId =
                                        typeof value === "string" && value.length > 0
                                          ? (value as ProjectId)
                                          : undefined;
                                      setSelection((prev) =>
                                        setChatSessionTargetProject(prev, item.id, nextId),
                                      );
                                    }}
                                  >
                                    <SelectTrigger size="sm" className="w-56">
                                      <SelectValue placeholder={gt`Choose a project…`} />
                                    </SelectTrigger>
                                    <SelectPopup>
                                      {availableProjects.map((project) => (
                                        <SelectItem key={project.id} value={project.id}>
                                          {project.label}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                </div>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Needs Manual Attention */}
                {scanResult !== null && scanResult.unsupported.length > 0 ? (
                  <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
                    <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                      <AlertTriangleIcon className="size-4 text-warning" />
                      <span>
                        <T>
                          Needs Manual Attention (<Var>{scanResult.unsupported.length}</Var>)
                        </T>
                      </span>
                    </div>
                    <ul className="space-y-1.5 text-xs text-muted-foreground">
                      {scanResult.unsupported.map((item) => (
                        <li key={`${item.kind}-${item.label}-${item.detail}`}>
                          <span className="font-medium text-foreground">{item.label}:</span>{" "}
                          {item.detail}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            {step === "results" && applyResult !== null ? (
              <div className="space-y-3 text-xs">
                {(
                  [
                    [
                      gt`MCP Servers`,
                      applyResult.mcpServers.map((r) => ({
                        key: r.id,
                        label: r.name,
                        outcome: r.outcome,
                        detail: r.detail,
                      })),
                    ],
                    [
                      gt`Instructions & Agents`,
                      applyResult.instructionFiles.map((r) => ({
                        key: r.id,
                        label: r.targetPath || r.id,
                        outcome: r.outcome,
                        detail: r.detail,
                      })),
                    ],
                    [
                      gt`Workspace Projects`,
                      applyResult.workspaceProjects.map((r) => ({
                        key: r.id,
                        label: r.name,
                        outcome: r.outcome,
                        detail: r.detail,
                      })),
                    ],
                    [
                      gt`Copilot Chat Sessions`,
                      applyResult.chatSessions.map((r) => ({
                        key: r.id,
                        label: r.title,
                        outcome: r.outcome,
                        detail: r.detail,
                      })),
                    ],
                  ] as const
                )
                  .filter(([, rows]) => rows.length > 0)
                  .map(([heading, rows]) => (
                    <div key={heading} className="space-y-1.5">
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {heading}
                      </h4>
                      <div className="divide-y divide-border rounded-lg border border-border">
                        {rows.map((row) => (
                          <div
                            key={row.key}
                            className="flex items-center justify-between gap-2 p-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-foreground">
                                {row.label}
                              </div>
                              {row.detail ? (
                                <div className="text-2xs text-muted-foreground">{row.detail}</div>
                              ) : null}
                            </div>
                            <Badge variant={outcomeBadgeVariant(row.outcome)} size="sm">
                              {row.outcome}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {step === "results" ? (
            <DialogClose render={<Button variant="default" size="sm" />}>
              <T>Done</T>
            </DialogClose>
          ) : (
            <>
              <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
                <T>Cancel</T>
              </DialogClose>
              <Button
                size="sm"
                variant="default"
                disabled={busy || !canApply || selectedCount === 0}
                onClick={() => void handleApply()}
              >
                {selectedCount > 0 ? (
                  <T>
                    Import (<Var>{selectedCount}</Var>)
                  </T>
                ) : (
                  <T>Import</T>
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
