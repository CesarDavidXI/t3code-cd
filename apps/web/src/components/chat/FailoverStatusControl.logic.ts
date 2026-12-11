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
    canUnenroll: status === "active",
    canMarkFenced: status === "active",
    canPromoteStandby: status === "fencing",
    canCompleteHandback: status === "promoted",
  };
}
