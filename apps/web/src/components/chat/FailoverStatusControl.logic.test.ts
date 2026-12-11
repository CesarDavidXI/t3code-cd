import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { eligibleFailoverStandbys, failoverLeaseActions } from "./FailoverStatusControl.logic";

const sourceEnvironmentId = EnvironmentId.make("source");
const standbyEnvironmentId = EnvironmentId.make("standby");

describe("eligibleFailoverStandbys", () => {
  it("only returns connected linked environments with the same profile", () => {
    const result = eligibleFailoverStandbys({
      sourceEnvironmentId,
      sourceProfile: "work",
      linkedEnvironmentIds: [
        standbyEnvironmentId,
        EnvironmentId.make("different-profile"),
        EnvironmentId.make("offline"),
      ],
      environments: [
        {
          environmentId: sourceEnvironmentId,
          label: "Source",
          profile: "work",
          connected: true,
        },
        {
          environmentId: standbyEnvironmentId,
          label: "Standby",
          profile: "work",
          connected: true,
        },
        {
          environmentId: EnvironmentId.make("different-profile"),
          label: "Personal",
          profile: "personal",
          connected: true,
        },
        {
          environmentId: EnvironmentId.make("offline"),
          label: "Offline",
          profile: "work",
          connected: false,
        },
        {
          environmentId: EnvironmentId.make("unlinked"),
          label: "Unlinked",
          profile: "work",
          connected: true,
        },
      ],
    });

    expect(result.map((environment) => environment.environmentId)).toEqual([standbyEnvironmentId]);
  });
});

describe("failoverLeaseActions", () => {
  it("only offers actions valid for the current lease state", () => {
    expect(failoverLeaseActions("active")).toEqual({
      canUnenroll: true,
      canMarkFenced: true,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("fencing")).toEqual({
      canUnenroll: false,
      canMarkFenced: false,
      canPromoteStandby: true,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("promoted")).toEqual({
      canUnenroll: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: true,
    });
    expect(failoverLeaseActions("handing_back")).toEqual({
      canUnenroll: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("unenrolled")).toEqual({
      canUnenroll: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions(null)).toEqual({
      canUnenroll: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
  });
});
