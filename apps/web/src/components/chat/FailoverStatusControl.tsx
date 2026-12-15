import { useAtomValue } from "@effect/atom-react";
import { FailoverLeaseError, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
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
import {
  eligibleFailoverStandbys,
  failoverLeaseActions,
  failoverLeaseState,
} from "./FailoverStatusControl.logic";

const FAILOVER_LEASE_DURATION_MS = 5 * 60_000;
const isFailoverLeaseError = Schema.is(FailoverLeaseError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

function statusLabel(state: ReturnType<typeof failoverLeaseState>, gt: ReturnType<typeof useGT>) {
  switch (state) {
    case "off":
      return gt({ context: "failover lease status" })`Off`;
    case "active_on_source":
      return gt({ context: "failover lease status" })`Active on source`;
    case "source_fenced":
      return gt({ context: "failover lease status" })`Source fenced`;
    case "promoted_on_standby":
      return gt({ context: "failover lease status" })`Promoted on standby`;
    case "handback_pending":
      return gt({ context: "failover lease status" })`Handback pending`;
  }
}

function badgeVariant(state: ReturnType<typeof failoverLeaseState>) {
  switch (state) {
    case "active_on_source":
      return "success";
    case "source_fenced":
    case "handback_pending":
      return "warning";
    case "off":
    case "promoted_on_standby":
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
  const leaseState = failoverLeaseState(lease?.status ?? null);
  const leaseNotFound =
    leaseQuery.failure !== undefined &&
    isFailoverLeaseError(leaseQuery.failure) &&
    leaseQuery.failure.reason === "not_found";
  const actions = failoverLeaseActions(lease?.status ?? null);
  const canEnroll = useAtomValue(failoverEnvironment.enroll.permissionAtom(environmentId));
  const canDisableAutoHotswap = useAtomValue(
    failoverEnvironment.unenroll.permissionAtom(lease?.ownerEnvironmentId ?? environmentId),
  );
  const canMarkFenced = useAtomValue(failoverEnvironment.markFenced.permissionAtom(environmentId));
  const canPromoteStandby = useAtomValue(
    failoverEnvironment.promoteStandby.permissionAtom(lease?.standbyEnvironmentId ?? environmentId),
  );
  const canCompleteHandback = useAtomValue(
    failoverEnvironment.completeHandback.permissionAtom(
      lease?.standbyEnvironmentId ?? environmentId,
    ),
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
  const currentStatusLabel = statusLabel(leaseState, gt);

  async function runAction<Input, A, E>(
    command: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: Input;
    }) => Promise<AtomCommandResult<A, E>>,
    targetEnvironmentId: EnvironmentId,
    input: Input,
    title: string,
  ) {
    setBusy(true);
    const result = await command({ environmentId: targetEnvironmentId, input });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title,
        description:
          targetEnvironmentId !== environmentId && isEnvironmentRpcUnavailableError(error)
            ? gt`The standby environment is unreachable. Reconnect it and try again.`
            : gt`${{
                details: error instanceof Error ? error.message : gt`An error occurred.`,
              }} Check the failover state and environment connection, then try again.`,
      });
    } else if (result._tag === "Success" && targetEnvironmentId !== environmentId) {
      leaseQuery.refresh();
    }
  }

  const enrollThread = () => {
    if (!sourceReady || !standby || !targetProject) return;
    void runAction(
      enroll,
      environmentId,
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
      gt`Could not enroll thread for failover`,
    );
  };

  const unenrollThread = () => {
    if (!lease) return;
    void runAction(
      unenroll,
      lease.ownerEnvironmentId,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        environmentId: lease.ownerEnvironmentId,
        generation: lease.generation,
      },
      gt`Could not disable auto-hotswap`,
    );
  };

  const fenceSource = () => {
    if (!lease) return;
    void runAction(
      markFenced,
      lease.sourceEnvironmentId,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        sourceEnvironmentId: lease.sourceEnvironmentId,
        generation: lease.generation,
        yielded: true,
      },
      gt`Could not mark source fenced`,
    );
  };

  const promote = () => {
    if (!lease) return;
    void runAction(
      promoteStandby,
      lease.standbyEnvironmentId,
      { threadId: lease.threadId, profile: lease.profile, generation: lease.generation },
      gt`Could not promote standby`,
    );
  };

  const handback = () => {
    if (!lease) return;
    void runAction(
      completeHandback,
      lease.standbyEnvironmentId,
      {
        threadId: lease.threadId,
        profile: lease.profile,
        generation: lease.generation,
        leaseDurationMs: FAILOVER_LEASE_DURATION_MS,
      },
      gt`Could not hand back thread`,
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button aria-label={gt`Thread failover`} size="xs" variant="ghost" />}
      >
        <ShieldCheckIcon aria-hidden />
        <span>{gt`Failover`}</span>
        {lease !== null ? (
          <span className="max-w-28 truncate">
            {gt`Standby: ${{ environment: standbyLabel ?? "" }}`}
          </span>
        ) : null}
        <Badge size="sm" variant={badgeVariant(leaseState)}>
          {currentStatusLabel}
        </Badge>
        <span className="sr-only" role="status" aria-atomic="true">
          {gt`Failover status: ${{ status: currentStatusLabel }}`}
        </span>
      </PopoverTrigger>
      <PopoverPopup width="sm">
        <div className="grid gap-3 p-3">
          <PopoverTitle>{gt`Thread failover`}</PopoverTitle>
          {leaseQuery.isPending ? (
            <p className="text-muted-foreground text-sm" role="status">
              {gt`Loading failover status…`}
            </p>
          ) : leaseQuery.error && !leaseNotFound ? (
            <div className="grid gap-2 text-sm" role="alert">
              <p className="text-destructive">{gt`Failover status could not be loaded`}</p>
              <Button onClick={leaseQuery.refresh} size="xs" variant="outline">
                {gt`Retry`}
              </Button>
            </div>
          ) : (
            <>
              <div className="grid gap-1 text-sm">
                <p className="flex items-center gap-2">
                  <span>{gt`Status`}</span>
                  <Badge size="sm" variant={badgeVariant(leaseState)}>
                    {currentStatusLabel}
                  </Badge>
                </p>
                {lease ? (
                  <>
                    <p>{gt`Standby: ${{ environment: standbyLabel ?? "" }}`}</p>
                    <p>{gt`Generation ${{ generation: lease.generation }}`}</p>
                    {lease.lastSnapshotHash === null ? null : (
                      <p className="truncate">
                        {gt`Last snapshot hash: ${{ hash: lease.lastSnapshotHash }}`}
                      </p>
                    )}
                    <p>
                      {gt`Lease expires: ${{
                        timestamp: DateTime.formatIso(lease.leaseExpiresAt),
                      }}`}
                    </p>
                  </>
                ) : null}
              </div>
              {lease ? (
                <>
                  {actions.canMarkFenced ? (
                    <div className="grid gap-2">
                      <p className="text-muted-foreground text-xs">
                        {gt`Only mark the source fenced after it has been stopped.`}
                      </p>
                      <Button
                        disabled={!canMarkFenced || busy}
                        onClick={fenceSource}
                        size="sm"
                        variant="warning-outline"
                      >
                        {gt`Mark source fenced`}
                      </Button>
                    </div>
                  ) : null}
                  {actions.canPromoteStandby ? (
                    <Button disabled={!canPromoteStandby || busy} onClick={promote} size="sm">
                      {gt`Promote standby`}
                    </Button>
                  ) : null}
                  {actions.canCompleteHandback ? (
                    <Button disabled={!canCompleteHandback || busy} onClick={handback} size="sm">
                      {gt`Hand back to source`}
                    </Button>
                  ) : null}
                  {actions.canDisableAutoHotswap ? (
                    <Button
                      disabled={!canDisableAutoHotswap || busy}
                      onClick={unenrollThread}
                      size="sm"
                      variant="destructive-outline"
                    >
                      {gt`Disable auto-hotswap`}
                    </Button>
                  ) : null}
                </>
              ) : (
                <>
                  {standbyCandidates.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                      {gt`No connected same-profile linked environments with projects are available.`}
                    </p>
                  ) : (
                    <>
                      <label className="grid gap-1.5 text-sm">
                        {gt`Standby environment`}
                        <Select
                          value={standby?.environmentId ?? null}
                          onValueChange={setStandbyEnvironmentId}
                        >
                          <SelectTrigger aria-label={gt`Standby environment`} size="sm">
                            <SelectValue placeholder={gt`Choose an environment`} />
                          </SelectTrigger>
                          <SelectPopup>
                            {standbyCandidates.map((candidate) => (
                              <SelectItem
                                key={candidate.environmentId}
                                value={candidate.environmentId}
                              >
                                {candidate.label}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </label>
                      <label className="grid gap-1.5 text-sm">
                        {gt`Standby project`}
                        <Select
                          value={targetProject?.id ?? null}
                          onValueChange={setTargetProjectId}
                        >
                          <SelectTrigger aria-label={gt`Standby project`} size="sm">
                            <SelectValue placeholder={gt`Choose a project`} />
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
                        {gt`Enroll thread`}
                      </Button>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
