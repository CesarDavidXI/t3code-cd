import { assert, it } from "@effect/vitest";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";

it("uses the Work state directory for glab unless the user overrides it", () => {
  assert.deepStrictEqual(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "glab",
      configDir: "/work/userdata/glab-cli",
      environment: { T3CODE_PROFILE: "work" },
      platform: "win32",
    }),
    { GLAB_CONFIG_DIR: "/work/userdata/glab-cli" },
  );
  assert.isUndefined(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "glab",
      configDir: "/work/userdata/glab-cli",
      environment: { T3CODE_PROFILE: "work", GLAB_CONFIG_DIR: "/custom/glab" },
      platform: "win32",
    }),
  );
  assert.isUndefined(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "glab",
      configDir: "/work/userdata/glab-cli",
      environment: { T3CODE_PROFILE: "work", glab_config_dir: "/custom/glab" },
      platform: "win32",
    }),
  );
  assert.isUndefined(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "glab",
      configDir: "/work/userdata/glab-cli",
      environment: { T3CODE_PROFILE: "work" },
      commandEnvironment: { GLAB_CONFIG_DIR: "/custom/glab" },
      platform: "win32",
    }),
  );
});
it("leaves Personal and non-glab process environments unchanged", () => {
  const personalEnvironment = { GLAB_CONFIG_DIR: "/personal/glab" };
  assert.isUndefined(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "glab",
      configDir: "/work/userdata/glab-cli",
      environment: personalEnvironment,
      platform: "win32",
    }),
  );
  assert.deepStrictEqual(personalEnvironment, { GLAB_CONFIG_DIR: "/personal/glab" });
  assert.isUndefined(
    ServerSourceControlHost.workProfileGlabConfigEnv({
      command: "git",
      configDir: "/work/userdata/glab-cli",
      environment: { T3CODE_PROFILE: "work" },
      platform: "win32",
    }),
  );
});
