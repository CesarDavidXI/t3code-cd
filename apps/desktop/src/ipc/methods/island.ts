import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as IslandWindow from "../../island/IslandWindow.ts";
import * as IslandFeedStore from "../../island/IslandFeedStore.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

export class IslandFeedWriteError extends Schema.TaggedError<IslandFeedWriteError>()(
  "IslandFeedWriteError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not publish C3 Dynamic Island status.";
  }
}

export const publishIslandStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PUBLISH_ISLAND_STATUS_CHANNEL,
  payload: IslandFeedStore.IslandFeedEntry,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.island.publishStatus")(function* (entry) {
    yield* Effect.tryPromise({
      try: () => IslandFeedStore.writeFeed({ ...entry, pid: process.pid }),
      catch: (cause) => new IslandFeedWriteError({ cause }),
    });
  }),
});

export const getIslandEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_ISLAND_ENABLED_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.island.getEnabled")(function* () {
    const island = yield* IslandWindow.IslandWindow;
    return yield* island.isEnabled;
  }),
});

export const setIslandEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_ISLAND_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.island.setEnabled")(function* (enabled) {
    const island = yield* IslandWindow.IslandWindow;
    return yield* island.setEnabled(enabled);
  }),
});

export const toggleIsland = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TOGGLE_ISLAND_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.island.toggle")(function* () {
    const island = yield* IslandWindow.IslandWindow;
    return yield* island.toggle;
  }),
});
