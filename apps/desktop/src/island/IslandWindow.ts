// oxlint-disable effecttsgo/node-builtin-import -- The shared owner lock and feed watch use Node filesystem APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import * as IslandFeedStore from "./IslandFeedStore.ts";
import { islandRendererHtml } from "./islandRendererHtml.ts";

const LOCK_FILE = "window.lock";
const ENABLED_FILE = "window.enabled";
const COMPACT_SIZE = { width: 296, height: 34 } as const;
const EXPANDED_SIZE = { width: 416, height: 376 } as const;

export class IslandWindow extends Context.Service<
  IslandWindow,
  {
    readonly start: (sourceId: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly isEnabled: Effect.Effect<boolean>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<boolean>;
    readonly toggle: Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/island/IslandWindow") {}

async function acquireOwnerLock(path: string): Promise<NodeFSP.FileHandle | undefined> {
  const open = () => NodeFSP.open(path, "wx", 0o600);
  try {
    const handle = await open();
    await handle.writeFile(String(process.pid));
    return handle;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  let ownerPid: number | undefined;
  try {
    const value = Number(await NodeFSP.readFile(path, "utf8"));
    if (Number.isInteger(value) && value > 0) ownerPid = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (ownerPid !== undefined) {
    try {
      process.kill(ownerPid, 0);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return undefined;
    }
  }
  await NodeFSP.rm(path, { force: true });
  try {
    const handle = await open();
    await handle.writeFile(String(process.pid));
    return handle;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
}

const make = Effect.fn("desktop.island.window.make")(function* () {
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const directory = IslandFeedStore.islandDirectory();
  const lockPath = NodePath.join(directory, LOCK_FILE);
  const enabledPath = NodePath.join(directory, ENABLED_FILE);
  let island: Electron.BrowserWindow | undefined;
  let expanded = false;
  let lock: NodeFSP.FileHandle | undefined;
  let feedWatcher: { readonly close: () => void } | undefined;
  let directoryWatcher: NodeFS.FSWatcher | undefined;
  let debounceGeneration = 0;
  let syncQueue = Promise.resolve();

  const isEnabled = async () => {
    try {
      return (await NodeFSP.readFile(enabledPath, "utf8")).trim() === "true";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };

  const setEnabled = async (enabled: boolean) => {
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${enabledPath}.${process.pid}.tmp`;
    await NodeFSP.writeFile(temporary, String(enabled), { encoding: "utf8", mode: 0o600 });
    await NodeFSP.rename(temporary, enabledPath);
  };

  const focusMainWindow = () => {
    const main = Electron.BrowserWindow.getAllWindows().find((candidate) => candidate !== island);
    if (main && !main.isDestroyed()) {
      main.show();
      main.focus();
    }
  };

  const requestProfileFocus = (pid: number) => {
    if (pid === process.pid) {
      focusMainWindow();
      return;
    }
    const requestPath = NodePath.join(directory, `focus-${pid}.request`);
    void NodeFSP.writeFile(requestPath, String(pid), { encoding: "utf8", mode: 0o600 }).catch(
      (error: unknown) =>
        runPromise(Effect.logWarning("Could not request profile window focus", error)),
    );
  };

  const handleFocusRequest = async () => {
    const requestPath = NodePath.join(directory, `focus-${process.pid}.request`);
    try {
      const requestedPid = await NodeFSP.readFile(requestPath, "utf8");
      if (requestedPid !== String(process.pid)) return;
      await NodeFSP.rm(requestPath, { force: true });
      focusMainWindow();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };

  const setExpanded = (nextExpanded: boolean) => {
    if (!island || island.isDestroyed()) return;
    expanded = nextExpanded;
    const workArea = Electron.screen.getPrimaryDisplay().workArea;
    const size = expanded ? EXPANDED_SIZE : COMPACT_SIZE;
    void island.webContents.executeJavaScript(`window.setIslandExpanded?.(${expanded})`);
    island.setFocusable(expanded);
    island.setBounds({
      x: workArea.x + Math.round((workArea.width - size.width) / 2),
      y: workArea.y,
      ...size,
    });
    island.showInactive();
  };

  const routeIslandUrl = (rawUrl: string) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    if (url.protocol !== "c3island:") return;
    if (url.hostname === "toggle") {
      setExpanded(!expanded);
    } else if (url.hostname === "expand") {
      setExpanded(true);
    } else if (url.hostname === "collapse") {
      setExpanded(false);
    } else if (url.hostname === "hide") {
      void setEnabled(false).then(queueSync);
    } else if (url.hostname === "focus") {
      setExpanded(false);
      const pid = Number(url.searchParams.get("pid"));
      if (Number.isInteger(pid) && pid > 0) requestProfileFocus(pid);
      else focusMainWindow();
    } else if (url.hostname === "open") {
      const target = url.searchParams.get("url");
      if (!target) {
        focusMainWindow();
        return;
      }
      try {
        const external = new URL(target);
        if (external.protocol === "https:" || external.protocol === "c3code:") {
          void Electron.shell.openExternal(external.href);
        }
      } catch {
        return;
      }
    }
  };

  const updateIsland = (feeds: ReadonlyArray<IslandFeedStore.ActiveIslandFeedEntry>) => {
    if (!island || island.isDestroyed()) return;
    const encoded = JSON.stringify(feeds);
    void island.webContents.executeJavaScript(`window.updateIsland(${encoded})`).then(
      () => island?.showInactive(),
      (error: unknown) =>
        runPromise(Effect.logWarning("Could not update C3 Dynamic Island", error)),
    );
  };

  const createWindow = async () => {
    const workArea = Electron.screen.getPrimaryDisplay().workArea;
    island = new Electron.BrowserWindow({
      ...COMPACT_SIZE,
      x: workArea.x + Math.round((workArea.width - COMPACT_SIZE.width) / 2),
      y: workArea.y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      show: false,
      hasShadow: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    island.setAlwaysOnTop(true);
    island.webContents.setWindowOpenHandler(({ url }) => {
      routeIslandUrl(url);
      return { action: "deny" };
    });
    island.on("closed", () => {
      island = undefined;
      expanded = false;
    });
    await island.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(islandRendererHtml())}`,
    );
    island.showInactive();
    void IslandFeedStore.readActiveFeeds().then(updateIsland, (error: unknown) =>
      runPromise(Effect.logWarning("Could not read C3 Dynamic Island feeds", error)),
    );
    feedWatcher = await IslandFeedStore.watchFeeds(updateIsland, (error) => {
      void runPromise(Effect.logWarning("C3 Dynamic Island feed update failed", error));
    });
  };

  const releaseOwner = async () => {
    feedWatcher?.close();
    feedWatcher = undefined;
    if (island && !island.isDestroyed()) island.close();
    island = undefined;
    const handle = lock;
    lock = undefined;
    if (!handle) return;
    await handle.close();
    const ownerPid = await NodeFSP.readFile(lockPath, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    if (ownerPid === String(process.pid)) await NodeFSP.rm(lockPath, { force: true });
  };

  const sync = async () => {
    await handleFocusRequest();
    if (!(await isEnabled())) {
      await releaseOwner();
      return;
    }
    if (island || lock) return;
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    lock = await acquireOwnerLock(lockPath);
    if (!lock) return;
    try {
      await createWindow();
    } catch (error) {
      await releaseOwner();
      throw error;
    }
  };

  const queueSync = () => {
    syncQueue = syncQueue
      .then(sync)
      .catch((error: unknown) =>
        runPromise(Effect.logWarning("Could not synchronize C3 Dynamic Island", error)),
      );
    return syncQueue;
  };

  const getEnabledEffect = Effect.fn("desktop.island.window.isEnabled")(function* () {
    return yield* Effect.promise(isEnabled);
  });

  const setEnabledEffect = Effect.fn("desktop.island.window.setEnabled")(function* (
    enabled: boolean,
  ) {
    yield* Effect.promise(() => setEnabled(enabled));
    yield* Effect.promise(queueSync);
    return enabled;
  });

  const toggle = Effect.fn("desktop.island.window.toggle")(function* () {
    const enabled = !(yield* Effect.promise(isEnabled));
    yield* Effect.promise(() => setEnabled(enabled));
    yield* Effect.promise(queueSync);
    return enabled;
  });

  const start = Effect.fn("desktop.island.window.start")(function* (sourceId: string) {
    if (directoryWatcher) return;
    yield* Effect.promise(() => NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 }));
    directoryWatcher = NodeFS.watch(directory, { persistent: false }, () => {
      const generation = ++debounceGeneration;
      void runPromise(
        Effect.sleep("100 millis").pipe(
          Effect.andThen(() =>
            Effect.suspend(() =>
              generation === debounceGeneration ? Effect.promise(queueSync) : Effect.void,
            ),
          ),
        ),
      );
    });
    yield* Effect.promise(queueSync);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        debounceGeneration += 1;
        directoryWatcher?.close();
        directoryWatcher = undefined;
        await releaseOwner();
        await IslandFeedStore.removeFeed(sourceId);
      }),
    );
  });

  return IslandWindow.of({
    start,
    isEnabled: getEnabledEffect(),
    setEnabled: setEnabledEffect,
    toggle: toggle(),
  });
});

export const layer = Layer.effect(IslandWindow, make());
