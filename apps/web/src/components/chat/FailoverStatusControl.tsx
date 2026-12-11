import { useAtomValue } from "@effect/atom-react";
import {
  FailoverLeaseError,
  type EnvironmentId,
  type FailoverLeaseStatus,
  type ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useState } from "react";

import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useAtomCommand } from "~/state/use-atom-command";
import { failoverEnvironment } from "~/state/failover";
import { toastManager } from "../ui/toast";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { eligibleFailoverStandbys, failoverLeaseActions } from "./FailoverStatusControl.logic";

const FAILOVER_LEASE_DURATION_MS = 5 * 60_000;
const isFailoverLeaseError = Schema.is(FailoverLeaseError);

function statusLabel(status: FailoverLeaseStatus, gt: ReturnType<typeof useGT>) {
  switch (status) {
    case "active":
      return gt("active", { $context: "failover lease status" });
    case "fencing":
      return gt("fencing", { $context: "failover lease status" });
    case "promoted":
      return gt("promoted", { $context: "failover lease status" });
    case "handing_back":
      return gt("handing back", { $context: "failover lease status" });
    case "unenrolled":
      return gt("unenrolled", { $context: "failover lease status" });
  }
}

function badgeVariant(status: FailoverLeaseStatus) {
  switch (status) {
    case "active":
      return "success";
    case "fencing":
    case "handing_back":
      return "warning";
    case "promoted":
    case "unenrolled":
      return "info";
  }
}

interface FailoverStatusControlProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activeProject: EnvironmentProject;
}

export function FailoverStatusControl({
  environmentId,
  threadId,
  activeProject,
}: FailoverStatusControlProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [standbyEnvironmentId, setStandbyEnvironmentId] = useState<string | null>(null);
  const [targetProjectId, setTargetProjectId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { environments } = useEnvironments();
  const projects = useProjects();
  const linksQuery = useEnvironmentQuery(peerLinkEnvironment.names({ environmentId, input: {} }));
  const source = environments.find((environment) => environment.environmentId === environmentId);
  const sourceProfile = source?.serverConfig?.environment.profile ?? "personal";
  const sourceReady = source?.serverConfig !== null && source !== undefined;
  const linkedEnvironmentIds = linksQuery.data?.links.map((link) => link.environmentId) ?? [];
  const standbyCandidates = eligibleFailoverStandbys({
    sourceEnvironmentId: environmentId,
    sourceProfile,
    linkedEnvironmentIds,
    environments: environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      profile: environment.serverConfig?.environment.profile,
      connected: environment.connection.phase === "connected",
    })),
  }).filter((candidate) =>
    projects.some((project) => project.environmentId === candidate.environmentId),
  );
  const standby =
    standbyCandidates.find((candidate) => candidate.environmentId === standbyEnvironmentId) ??
    standbyCandidates[0];
  const targetProjects = standby
    ? projects.filter((project) => project.environmentId === standby.environmentId)
    : [];
  const targetProject =
    targetProjects.find((project) => project.id === targetProjectId) ?? targetProjects[0];
  const leaseQuery = useEnvironmentQuery(
    sourceReady
      ? failoverEnvironment.getLease({ environmentId, input: { threadId, profile: sourceProfile } })
      : null,
  );
  const lease = leaseQuery.data?.status === "unenrolled" ? null : leaseQuery.data;
  const leaseNotFound =
    leaseQuery.failure !== undefined &&
    isFailoverLeaseError(leaseQuery.failure) &&
    leaseQuery.failure.reason === "not_found";
  const actions = failoverLeaseActions(lease?.status ?? null);
  const canEnroll = useAtomValue(failoverEnvironment.enroll.permissionAtom(environmentId));
  const canUnenroll = useAtomValue(failoverEnvironment.unenroll.permissionAtom(environmentId));
  const canMarkFenced = useAtomValue(failoverEnvironment.markFenced.permissionAtom(environmentId));
  const canPromoteStandby = useAtomValue(
    failoverEnvironment.promoteStandby.permissionAtom(environmentId),
  );
  const canCompleteHandback = useAtomValue(
    failoverEnvironment.completeHandback.permissionAtom(environmentId),
  );
  const enroll = useAtomCommand(failoverEnvironment.enroll, { reportFailure: false });
  const unenroll = useAtomCommand(failoverEnvironment.unenroll, { reportFailure: false });
  const markFenced = useAtomCommand(failoverEnvironment.markFenced, { reportFailure: false });
  const promoteStandby = useAtomCommand(failoverEnvironment.promoteStandby, {
    reportFailure: false,
  });
  const completeHandback = useAtomCommand(failoverEnvironment.completeHandback, {
    reportFailure: false,
  });
  const standbyLabel =
    lease === null
      ? null
      : (linksQuery.data?.links.find((link) => link.environmentId === lease.standbyEnvironmentId)
          ?.label ??
        environments.find((environment) => environment.environmentId === lease.standbyEnvironmentId)
          ?.label ??
        lease.standbyEnvironmentId);
  const currentStatusLabel = lease === null ? null : statusLabel(lease.status, gt);

  async function runAction<Input, A, E>(
    command: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: Input;
    }) => Promise<AtomCommandResult<A, E>>,
    input: Input,
    title: string,
  ) {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title,
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
    }
  }

  const enrollThread = () => {
    if (!sourceReady || !standby || !targetProject) return;
    void runAction(
      enroll,
      {
        threadId,
        sourceProfile,
        standbyProfile: sourceProfile,
        sourceEnvironmentId: environmentId,
        standbyEnvironmentId: standby.environmentId,
        sourceProjectId: activeProject.id,
        targetProjectId: targetProject.id,
        leaseDurationMs: FAILOVER_LEASE_DURATION_MS,
      },
      gt("Could not enroll thread for failover"),
    );
  };

  const unenrollThread = () => {
    if (!lease) return;
    void runAction(
      unenroll,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        environmentId: lease.ownerEnvironmentId,
        generation: lease.generation,
      },
      gt("Could not unenroll thread from failover"),
    );
  };

  const fenceSource = () => {
    if (!lease) return;
    void runAction(
      markFenced,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        sourceEnvironmentId: lease.sourceEnvironmentId,
        generation: lease.generation,
        yielded: true,
      },
      gt("Could not mark source fenced"),
    );
  };

  const promote = () => {
    if (!lease) return;
    void runAction(
      promoteStandby,
      { threadId: lease.threadId, profile: lease.profile, generation: lease.generation },
      gt("Could not promote standby"),
    );
  };

  const handback = () => {
    if (!lease) return;
    void runAction(
      completeHandback,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        generation: lease.generation,
        leaseDurationMs: FAILOVER_LEASE_DURATION_MS,
      },
      gt("Could not hand back thread"),
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button aria-label={gt("Thread failover")} size="xs" variant="ghost" />}
      >
        <ShieldCheckIcon aria-hidden />
        {lease === null ? (
          <span>{gt("Failover")}</span>
        ) : (
          <>
            <span className="max-w-28 truncate">
              {gt("Standby: {environment}", { environment: standbyLabel ?? "" })}
            </span>
            <Badge size="sm" variant={badgeVariant(lease.status)}>
              {currentStatusLabel}
            </Badge>
            <span className="sr-only" role="status" aria-atomic="true">
              <T>
                Standby: <Var>{standbyLabel ?? ""}</Var>, status <Var>{currentStatusLabel}</Var>,
                generation <Var>{lease.generation}</Var>
              </T>
            </span>
          </>
        )}
      </PopoverTrigger>
      <PopoverPopup width="sm">
        <div className="grid gap-3 p-3">
          <PopoverTitle>{gt("Thread failover")}</PopoverTitle>
          {leaseQuery.isPending ? (
            <p className="text-muted-foreground text-sm" role="status">
              {gt("Loading failover status…")}
            </p>
          ) : leaseQuery.error && !leaseNotFound ? (
            <p className="text-destructive text-sm" role="alert">
              {gt("Failover status could not be loaded")}
            </p>
          ) : lease ? (
            <>
              <div className="grid gap-1 text-sm">
                <p>{gt("Standby: {environment}", { environment: standbyLabel ?? "" })}</p>
                <p className="flex items-center gap-2">
                  <span>{gt("Status")}</span>
                  <Badge size="sm" variant={badgeVariant(lease.status)}>
                    {currentStatusLabel}
                  </Badge>
                </p>
                <p>{gt("Generation {generation}", { generation: lease.generation })}</p>
              </div>
              {actions.canMarkFenced ? (
                <div className="grid gap-2">
                  <p className="text-muted-foreground text-xs">
                    {gt("Only mark the source fenced after it has been stopped.")}
                  </p>
                  <Button
                    disabled={!canMarkFenced || busy}
                    onClick={fenceSource}
                    size="sm"
                    variant="warning-outline"
                  >
                    {gt("Mark source fenced")}
                  </Button>
                </div>
              ) : null}
              {actions.canPromoteStandby ? (
                <Button disabled={!canPromoteStandby || busy} onClick={promote} size="sm">
                  {gt("Promote standby")}
                </Button>
              ) : null}
              {actions.canCompleteHandback ? (
                <Button disabled={!canCompleteHandback || busy} onClick={handback} size="sm">
                  {gt("Hand back to source")}
                </Button>
              ) : null}
              {actions.canUnenroll ? (
                <Button
                  disabled={!canUnenroll || busy}
                  onClick={unenrollThread}
                  size="sm"
                  variant="destructive-outline"
                >
                  {gt("Unenroll")}
                </Button>
              ) : null}
            </>
          ) : (
            <>
              {standbyCandidates.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {gt("No connected same-profile linked environments with projects are available.")}
                </p>
              ) : (
                <>
                  <label className="grid gap-1.5 text-sm">
                    {gt("Standby environment")}
                    <Select
                      value={standby?.environmentId ?? null}
                      onValueChange={setStandbyEnvironmentId}
                    >
                      <SelectTrigger aria-label={gt("Standby environment")} size="sm">
                        <SelectValue placeholder={gt("Choose an environment")} />
                      </SelectTrigger>
                      <SelectPopup>
                        {standbyCandidates.map((candidate) => (
                          <SelectItem key={candidate.environmentId} value={candidate.environmentId}>
                            {candidate.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>
                  <label className="grid gap-1.5 text-sm">
                    {gt("Standby project")}
                    <Select value={targetProject?.id ?? null} onValueChange={setTargetProjectId}>
                      <SelectTrigger aria-label={gt("Standby project")} size="sm">
                        <SelectValue placeholder={gt("Choose a project")} />
                      </SelectTrigger>
                      <SelectPopup>
                        {targetProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>
                  <Button
                    disabled={!canEnroll || !sourceReady || !standby || !targetProject || busy}
                    onClick={enrollThread}
                    size="sm"
                  >
                    {gt("Enroll thread")}
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
