// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Tests isolate file-backed feeds with temporary directories and bound the async watcher with a real Node timer.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import { vi } from "vite-plus/test";

import * as IslandFeedStore from "./IslandFeedStore.ts";

const entry: IslandFeedStore.IslandFeedEntry = {
  sourceId: "c3-personal",
  label: "Personal",
  kind: "profile",
  updatedAt: "2026-12-11T12:00:00.000Z",
  runningCount: 2,
  needsAttention: [],
  quotas: [],
};

describe("IslandFeedStore", () => {
  it("writes, reads, and removes a feed atomically", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "c3-island-"));
    const previousDirectory = process.env.C3_ISLAND_DIR;
    process.env.C3_ISLAND_DIR = root;
    const expected: IslandFeedStore.ActiveIslandFeedEntry = {
      ...entry,
      runningCount: 2,
      ttlSeconds: 60,
    };
    try {
      await IslandFeedStore.writeFeed(entry);
      assert.deepEqual(await IslandFeedStore.readActiveFeeds(Date.parse(entry.updatedAt)), [
        expected,
      ]);
      await IslandFeedStore.removeFeed(entry.sourceId);
      assert.deepEqual(await IslandFeedStore.readActiveFeeds(Date.parse(entry.updatedAt)), []);
    } finally {
      if (previousDirectory === undefined) delete process.env.C3_ISLAND_DIR;
      else process.env.C3_ISLAND_DIR = previousDirectory;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("prunes entries after their TTL", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "c3-island-"));
    const previousDirectory = process.env.C3_ISLAND_DIR;
    process.env.C3_ISLAND_DIR = root;
    try {
      await IslandFeedStore.writeFeed({ ...entry, ttlSeconds: 30 });
      assert.deepEqual(
        await IslandFeedStore.readActiveFeeds(Date.parse("2026-12-11T12:00:31.000Z")),
        [],
      );
    } finally {
      if (previousDirectory === undefined) delete process.env.C3_ISLAND_DIR;
      else process.env.C3_ISLAND_DIR = previousDirectory;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("defaults omitted counts and TTLs", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "c3-island-"));
    const previousDirectory = process.env.C3_ISLAND_DIR;
    process.env.C3_ISLAND_DIR = root;
    try {
      const { runningCount: _runningCount, ...withoutCount } = entry;
      await IslandFeedStore.writeFeed(withoutCount);
      assert.deepEqual(await IslandFeedStore.readActiveFeeds(Date.parse(entry.updatedAt)), [
        { ...withoutCount, runningCount: 0, ttlSeconds: 60 },
      ]);
    } finally {
      if (previousDirectory === undefined) delete process.env.C3_ISLAND_DIR;
      else process.env.C3_ISLAND_DIR = previousDirectory;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("notifies watchers when a feed expires without file changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(entry.updatedAt));
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "c3-island-"));
    const previousDirectory = process.env.C3_ISLAND_DIR;
    process.env.C3_ISLAND_DIR = root;
    let resolveInitial: (
      feeds: ReadonlyArray<IslandFeedStore.ActiveIslandFeedEntry>,
    ) => void = () => undefined;
    let resolveExpired: (
      feeds: ReadonlyArray<IslandFeedStore.ActiveIslandFeedEntry>,
    ) => void = () => undefined;
    const initial = new Promise<ReadonlyArray<IslandFeedStore.ActiveIslandFeedEntry>>((resolve) => {
      resolveInitial = resolve;
    });
    let expiryTimeout: NodeJS.Timeout | undefined;
    const expired = new Promise<ReadonlyArray<IslandFeedStore.ActiveIslandFeedEntry>>(
      (resolve, reject) => {
        expiryTimeout = NodeTimers.setTimeout(
          () => reject(new Error("Feed expiry was not delivered to watchers.")),
          4_000,
        );
        resolveExpired = (feeds) => {
          if (expiryTimeout !== undefined) NodeTimers.clearTimeout(expiryTimeout);
          resolve(feeds);
        };
      },
    );
    let watcher: Awaited<ReturnType<typeof IslandFeedStore.watchFeeds>> | undefined;
    try {
      await IslandFeedStore.writeFeed({
        ...entry,
        ttlSeconds: 2,
      });
      watcher = await IslandFeedStore.watchFeeds((feeds) => {
        if (feeds.length === 0) resolveExpired(feeds);
        else resolveInitial(feeds);
      });
      assert.equal((await initial).length, 1);
      vi.setSystemTime(Date.parse(entry.updatedAt) + 2_000);
      assert.deepEqual(await expired, []);
    } finally {
      watcher?.close();
      if (expiryTimeout !== undefined) NodeTimers.clearTimeout(expiryTimeout);
      vi.useRealTimers();
      if (previousDirectory === undefined) delete process.env.C3_ISLAND_DIR;
      else process.env.C3_ISLAND_DIR = previousDirectory;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unsafe source IDs", async () => {
    let rejected = false;
    try {
      await IslandFeedStore.writeFeed({ ...entry, sourceId: "../outside" });
    } catch {
      rejected = true;
    }
    assert(rejected);
  });
});
