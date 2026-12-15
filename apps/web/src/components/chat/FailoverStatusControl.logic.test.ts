import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  eligibleFailoverStandbys,
  failoverLeaseActions,
  failoverLeaseState,
} from "./FailoverStatusControl.logic";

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
      canDisableAutoHotswap: true,
      canMarkFenced: true,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("fencing")).toEqual({
      canDisableAutoHotswap: true,
      canMarkFenced: false,
      canPromoteStandby: true,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("promoted")).toEqual({
      canDisableAutoHotswap: true,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: true,
    });
    expect(failoverLeaseActions("handing_back")).toEqual({
      canDisableAutoHotswap: true,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions("unenrolled")).toEqual({
      canDisableAutoHotswap: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
    expect(failoverLeaseActions(null)).toEqual({
      canDisableAutoHotswap: false,
      canMarkFenced: false,
      canPromoteStandby: false,
      canCompleteHandback: false,
    });
  });
});

describe("failoverLeaseState", () => {
  it("presents the lease lifecycle without hiding the fencing step", () => {
    expect(failoverLeaseState(null)).toBe("off");
    expect(failoverLeaseState("unenrolled")).toBe("off");
    expect(failoverLeaseState("active")).toBe("active_on_source");
    expect(failoverLeaseState("fencing")).toBe("source_fenced");
    expect(failoverLeaseState("promoted")).toBe("promoted_on_standby");
    expect(failoverLeaseState("handing_back")).toBe("handback_pending");
  });
});
