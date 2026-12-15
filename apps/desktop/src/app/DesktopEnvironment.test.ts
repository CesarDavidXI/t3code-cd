import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  it.effect("isolates the work profile's state, identity, and branding", () =>
    Effect.gen(function* () {
      const personal = yield* makeEnvironment();
      const work = yield* makeEnvironment({}, { T3CODE_PROFILE: "work" });

      assert.equal(personal.displayName, "C3 Code");
      assert.equal(personal.appUserModelId, "com.t3tools.c3code");
      assert.equal(personal.baseDir, "/Users/alice/.t3");
      assert.equal(work.profile, "work");
      assert.equal(work.displayName, "C3 Code (Work)");
      assert.equal(work.branding.profile, "work");
      assert.equal(work.appUserModelId, "com.t3tools.c3code.work");
      assert.equal(work.baseDir, "/Users/alice/.t3-work");
      assert.equal(work.stateDir, "/Users/alice/.t3-work/userdata");
      assert.equal(work.activeProfileFileName, "t3code-active-profile");
    }),
  );

  it.effect("strips OTLP export endpoints on the work profile", () =>
    Effect.gen(function* () {
      const work = yield* makeEnvironment(
        {},
        {
          T3CODE_PROFILE: "work",
          T3CODE_OTLP_TRACES_URL: "https://collector:4318/v1/traces",
          T3CODE_OTLP_METRICS_URL: "https://collector:4318/v1/metrics",
          T3CODE_OTLP_LOGS_URL: "https://collector:4318/v1/logs",
        },
      );

      assert.equal(work.otlpTracesUrl._tag, "None");
      assert.equal(work.otlpMetricsUrl._tag, "None");
      assert.equal(work.otlpLogsUrl._tag, "None");
      assert.equal(work.otlpHeaders._tag, "None");
    }),
  );
});
