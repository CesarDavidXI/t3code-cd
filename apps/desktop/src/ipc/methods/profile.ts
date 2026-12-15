// oxlint-disable effecttsgo/node-builtin-import -- Spawning a detached peer profile process requires Node's child_process.spawn with unref().
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";

import { DesktopProfileIdSchema, DesktopProfileSwitchResultSchema } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopProfile from "../../app/DesktopProfile.ts";
import * as ElectronProtocol from "../../electron/ElectronProtocol.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const switchProfile = makeIpcMethod({
  channel: IpcChannels.SWITCH_PROFILE_CHANNEL,
  payload: DesktopProfileIdSchema,
  result: DesktopProfileSwitchResultSchema,
  handler: Effect.fn("desktop.ipc.profile.switchProfile")(function* (targetProfile) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const currentProfile = DesktopProfile.toDesktopProfileId(environment.profile);
    if (targetProfile === currentProfile) {
      return { switched: false, profile: currentProfile };
    }
    DesktopProfile.writeActiveProfile(
      environment.appDataDirectory,
      targetProfile,
      environment.activeProfileFileName,
    );
    if (environment.isDevelopment) {
      const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- An inherited override would win over the file on relaunch.
      delete process.env.T3CODE_PROFILE;
      yield* lifecycle.relaunch(`switch-profile:${targetProfile}`);
      return { switched: true, profile: targetProfile };
    }

    // Launch (or focus, via Electron's per-userData single-instance lock) the target profile
    // side-by-side so switching never restarts or interrupts active agents in the current profile.
    const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
    const execPath = yield* HostProcess.ExecutablePath;
    const args = (yield* HostProcess.Arguments)
      .slice(1)
      .filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix));
    const currentEnv = yield* HostProcess.Environment;
    yield* Effect.sync(() => {
      const child = NodeChildProcess.spawn(execPath, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...currentEnv,
          T3CODE_PROFILE: targetProfile,
        },
      });
      child.unref();
    });
    return { switched: true, profile: targetProfile };
  }),
});
