import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { WorkProfileBadge } from "./WorkProfileBadge";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ProjectEnvironmentBadge(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly profileByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ExecutionEnvironmentDescriptor["profile"]
  >;
}) {
  const gt = useGT();
  const remoteMembers = props.group.memberProjects
    .filter((member) => member.environmentId !== props.primaryEnvironmentId)
    .map((member) => ({
      ...member,
      environmentLabel: member.environmentLabel ?? gt("Remote", { $context: "machine location" }),
    }))
    .sort((a, b) => a.environmentLabel.localeCompare(b.environmentLabel));
  const first = remoteMembers[0];
  if (!first) return null;
  const labels = remoteMembers
    .map((member) => member.environmentLabel)
    .filter((label, index, all) => all.indexOf(label) === index)
    .join(", ");
  const alsoHere = remoteMembers.length < props.group.memberProjects.length;
  const hasWorkEnvironment = remoteMembers.some(
    (member) => props.profileByEnvironmentId.get(member.environmentId) === "work",
  );
  const description = alsoHere
    ? hasWorkEnvironment
      ? gt("Also on {labels}, including Work", { labels })
      : gt("Also on {labels}", { labels })
    : hasWorkEnvironment
      ? gt("On {labels}, including Work", { labels })
      : gt("On {labels}", { labels });
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={description}
          className="inline-flex shrink-0 items-center text-muted-foreground"
        />
      }
      label={description}
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.machineByEnvironmentId.get(first.environmentId) ?? "server"}
        className="size-3.5"
      />
      {hasWorkEnvironment ? <WorkProfileBadge /> : null}
    </SharedTooltipTrigger>
  );
}
