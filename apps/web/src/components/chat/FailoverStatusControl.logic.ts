import {
  environmentProfilesMatch,
  type EnvironmentId,
  type FailoverLeaseStatus,
  type FailoverProfile,
} from "@t3tools/contracts";

export interface FailoverStandbyCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly profile?: FailoverProfile | undefined;
  readonly connected: boolean;
}

export function eligibleFailoverStandbys(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceProfile?: FailoverProfile | undefined;
  readonly linkedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly environments: ReadonlyArray<FailoverStandbyCandidate>;
}): ReadonlyArray<FailoverStandbyCandidate> {
  const linked = new Set(input.linkedEnvironmentIds);
  return input.environments.filter(
    (environment) =>
      environment.environmentId !== input.sourceEnvironmentId &&
      environment.connected &&
      linked.has(environment.environmentId) &&
      environmentProfilesMatch(input.sourceProfile, environment.profile),
  );
}

export function failoverLeaseActions(status: FailoverLeaseStatus | null) {
  return {
    canDisableAutoHotswap: status !== null && status !== "unenrolled",
    canMarkFenced: status === "active",
    canPromoteStandby: status === "fencing",
    canCompleteHandback: status === "promoted",
  };
}

export function failoverLeaseState(status: FailoverLeaseStatus | null) {
  switch (status) {
    case "active":
      return "active_on_source";
    case "fencing":
      return "source_fenced";
    case "promoted":
      return "promoted_on_standby";
    case "handing_back":
      return "handback_pending";
    case "unenrolled":
    case null:
      return "off";
  }
}
