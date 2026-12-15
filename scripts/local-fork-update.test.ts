import { describe, expect, it } from "vite-plus/test";

import {
  createForkUpdateBuildArguments,
  parseBundledPublicConfig,
  parsePackagedBuildMetadata,
  resourceMonitorBinariesMatch,
  serverBundleMatchesPublicConfig,
  shouldInstallDependencies,
  shouldSkipUpstreamMerge,
  validateForkUpdatePreflight,
} from "./local-fork-update.ts";

describe("local fork updater", () => {
  it("allows a clean main checkout when the resource monitor is unchanged", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: false,
        resourceMonitorChanged: false,
        resourceMonitorBinaryMatchesInstalled: true,
      }),
    ).toBeUndefined();
  });

  it("rejects a checkout that is not clean main or changes the Windows resource monitor", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "feature",
        hasTrackedChanges: false,
        resourceMonitorChanged: false,
        resourceMonitorBinaryMatchesInstalled: true,
      }),
    ).toMatch(/main/);
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: true,
        resourceMonitorChanged: false,
        resourceMonitorBinaryMatchesInstalled: true,
      }),
    ).toMatch(/tracked changes/);
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: false,
        resourceMonitorChanged: true,
        resourceMonitorBinaryMatchesInstalled: true,
      }),
    ).toMatch(/resource-monitor/);
  });

  it("refuses a cached resource monitor that differs from the installed binary", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "main",
        hasTrackedChanges: false,
        resourceMonitorChanged: false,
        resourceMonitorBinaryMatchesInstalled: false,
      }),
    ).toMatch(/resource-monitor binary/);
    expect(resourceMonitorBinariesMatch(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(resourceMonitorBinariesMatch(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(
      false,
    );
  });

  it("reads packaged source provenance and rejects missing commit hashes", () => {
    expect(
      parsePackagedBuildMetadata('{"version":"0.1.0","t3codeCommitHash":"123456789abc"}'),
    ).toEqual({ version: "0.1.0", commitHash: "123456789abc" });
    expect(() =>
      parsePackagedBuildMetadata('{"version":"0.1.0","t3codeCommitHash":"unknown"}'),
    ).toThrow(/source commit/);
  });

  it("passes the installed Nightly version to the artifact builder", () => {
    const version = "0.1.13-nightly.20261127.1707";
    const args = createForkUpdateBuildArguments(version, "C:\\artifacts");
    const versionFlag = args.indexOf("--build-version");

    expect(versionFlag).toBeGreaterThanOrEqual(0);
    expect(args[versionFlag + 1]).toBe(version);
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
      hostedAppUrl: undefined,
    });
  });

  it("recovers the hosted app override from the web bundle", () => {
    expect(
      parseBundledPublicConfig(
        'const env={VITE_HOSTED_APP_URL:"https://preview.example.test"};function k(){return{clerkPublishableKey:D("pk_test_demo"),clerkJwtTemplate:D("t3-relay"),clerkCliOAuthClientId:D("oauthapp_123"),relayUrl:c("https://relay.example"),relayTracing:{tracesUrl:D("https://client.example"),tracesDataset:D("client"),tracesToken:D("client-token")}}}',
      ).hostedAppUrl,
    ).toBe("https://preview.example.test");
  });

  it("requires server Connect bundles to contain the active public settings", () => {
    const config = parseBundledPublicConfig(
      'const env={VITE_HOSTED_APP_URL:"https://preview.example.test"};function k(){return{clerkPublishableKey:D("pk_test_demo"),clerkJwtTemplate:D("t3-relay"),clerkCliOAuthClientId:D("oauthapp_123"),relayUrl:c("https://relay.example"),relayTracing:{tracesUrl:D("https://client.example"),tracesDataset:D("client"),tracesToken:D("client-token")}}}',
    );
    expect(
      serverBundleMatchesPublicConfig(
        config,
        '"pk_test_demo" "oauthapp_123" "https://relay.example" "https://client.example" "client" "client-token"',
      ),
    ).toBe(true);
    expect(serverBundleMatchesPublicConfig(config, '"pk_test_demo" "oauthapp_123"')).toBe(false);
  });

  it("retries dependency installation when a previous run left it pending", () => {
    expect(shouldInstallDependencies("", true)).toBe(true);
    expect(shouldInstallDependencies("packages/shared/package.json", false)).toBe(true);
    expect(shouldInstallDependencies("apps/web/src/main.tsx", false)).toBe(false);
  });

  it("falls back to local main only when merge-base finds no common ancestor", () => {
    expect(shouldSkipUpstreamMerge(1)).toBe(true);
    expect(shouldSkipUpstreamMerge(0)).toBe(false);
    expect(shouldSkipUpstreamMerge(128)).toBe(false);
  });

  it("recovers the CLI OAuth client ID from legacy bundles", () => {
    expect(
      parseBundledPublicConfig(
        'function V0(){return io(`oauthapp_123`)}function W0(e){let n=V0();return Go({authorizationEndpoint:`${eo(t)}/oauth/authorize`,clientId:n})}function k(){return{clerkPublishableKey:D("pk_test_demo"),clerkJwtTemplate:D("t3-relay"),relayUrl:c("https://relay.example"),relayTracing:{tracesUrl:D("https://client.example"),tracesDataset:D("client"),tracesToken:D("client-token")}}}',
      ).clerkCliOAuthClientId,
    ).toBe("oauthapp_123");
  });

  it("recovers Connect config from split resolveConnectConfig bundles", () => {
    expect(
      parseBundledPublicConfig(
        "function zKt(){let e=SG(`pk_live_split`),t=SG(`t3-relay`),n=SG(`https://relay.t3.codes`);if(!e&&!t&&!n&&typeof window<`u`){let e=window.desktopBridge?.connectConfig;if(e)return e}return{clerkPublishableKey:e,clerkJwtTemplate:t,relayUrl:n}}function CG(){let{clerkPublishableKey:e,clerkJwtTemplate:t,relayUrl:n}=zKt();return{clerkPublishableKey:e,clerkJwtTemplate:t,clerkCliOAuthClientId:SG(`oauthapp_split`),relayUrl:dht(n??``),relayTracing:{tracesUrl:RKt(`https://traces.example`),tracesDataset:SG(`ds`),tracesToken:SG(`tok`)}}}",
      ),
    ).toEqual({
      clerkPublishableKey: "pk_live_split",
      clerkJwtTemplate: "t3-relay",
      clerkCliOAuthClientId: "oauthapp_split",
      relayUrl: "https://relay.t3.codes",
      mobileOtlpTracesUrl: undefined,
      mobileOtlpTracesDataset: undefined,
      mobileOtlpTracesToken: undefined,
      relayClientOtlpTracesUrl: "https://traces.example",
      relayClientOtlpTracesDataset: "ds",
      relayClientOtlpTracesToken: "tok",
      hostedAppUrl: undefined,
    });
  });

  it("allows dirty checkouts and resource-monitor rebuilds when opted in", () => {
    expect(
      validateForkUpdatePreflight({
        branch: "feature",
        hasTrackedChanges: true,
        resourceMonitorChanged: true,
        resourceMonitorBinaryMatchesInstalled: false,
        allowDirty: true,
        allowNonMainBranch: true,
        canRebuildResourceMonitor: true,
      }),
    ).toBeUndefined();
  });

  it("fails closed when the packaged config cannot be parsed completely", () => {
    expect(() => parseBundledPublicConfig("export const config = {};")).toThrow(
      /clerkPublishableKey/,
    );
  });
});
