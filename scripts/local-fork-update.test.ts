import { describe, expect, it } from "vite-plus/test";

import { parseBundledPublicConfig, validateForkUpdatePreflight } from "./local-fork-update.ts";

describe("local fork updater", () => {
  it("allows a clean main checkout when the resource monitor is unchanged", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: false,
        resourceMonitorChanged: false,
      }),
    ).toBeUndefined();
  });

  it("rejects a checkout that is not clean main or changes the Windows resource monitor", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "feature",
        hasTrackedChanges: false,
        resourceMonitorChanged: false,
      }),
    ).toMatch(/main/);
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: true,
        resourceMonitorChanged: false,
      }),
    ).toMatch(/tracked changes/);
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: false,
        resourceMonitorChanged: true,
      }),
    ).toMatch(/resource-monitor/);
  });

  it("recovers every public Connect field from the packaged static config", () => {
    expect(
      parseBundledPublicConfig(
        'const unrelated={clerkJwtTemplate:D("ignored")};function k(){return{clerkPublishableKey:D("pk_test_demo"),clerkJwtTemplate:D("t3-relay"),clerkCliOAuthClientId:D("oauthapp_123"),relayUrl:c("https://relay.example"),relayTracing:{tracesUrl:D("https://client.example"),tracesDataset:D("client"),tracesToken:D("client-token")}}}',
      ),
    ).toEqual({
      clerkPublishableKey: "pk_test_demo",
      clerkJwtTemplate: "t3-relay",
      clerkCliOAuthClientId: "oauthapp_123",
      relayUrl: "https://relay.example",
      mobileOtlpTracesUrl: undefined,
      mobileOtlpTracesDataset: undefined,
      mobileOtlpTracesToken: undefined,
      relayClientOtlpTracesUrl: "https://client.example",
      relayClientOtlpTracesDataset: "client",
      relayClientOtlpTracesToken: "client-token",
    });
  });

  it("recovers the CLI OAuth client ID from legacy bundles", () => {
    expect(
      parseBundledPublicConfig(
        'function V0(){return io(`oauthapp_123`)}function W0(e){let n=V0();return Go({authorizationEndpoint:`${eo(t)}/oauth/authorize`,clientId:n})}function k(){return{clerkPublishableKey:D("pk_test_demo"),clerkJwtTemplate:D("t3-relay"),relayUrl:c("https://relay.example"),relayTracing:{tracesUrl:D("https://client.example"),tracesDataset:D("client"),tracesToken:D("client-token")}}}',
      ).clerkCliOAuthClientId,
    ).toBe("oauthapp_123");
  });

  it("fails closed when the packaged config cannot be parsed completely", () => {
    expect(() => parseBundledPublicConfig("export const config = {};")).toThrow(
      /clerkPublishableKey/,
    );
  });
});
