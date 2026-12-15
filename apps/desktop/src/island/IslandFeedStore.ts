// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- The feed store needs Node atomic rename, watch callbacks, wall-clock epochs, and debounce timers outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";

import {
  IslandFeedEntrySchema,
  type IslandFeedEntry as IslandFeedEntryData,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const IslandFeedEntry = IslandFeedEntrySchema;
export type IslandFeedEntry = IslandFeedEntryData;
export type ActiveIslandFeedEntry = IslandFeedEntry & {
  readonly runningCount: number;
  readonly ttlSeconds: number;
};

const DEFAULT_TTL_SECONDS = 60;
const MAX_FEED_BYTES = 32 * 1024;
const decodeFeed = Schema.decodeUnknownSync(IslandFeedEntry);
const SourceId = IslandFeedEntry.fields.sourceId;
const decodeSourceId = Schema.decodeUnknownSync(SourceId);

export function islandDirectory(): string {
  return process.env.C3_ISLAND_DIR ?? NodePath.join(NodeOS.homedir(), ".c3-island");
}

function islandFeedsDirectory(): string {
  return NodePath.join(islandDirectory(), "feeds");
}

function normalizeEntry(entry: unknown): ActiveIslandFeedEntry {
  const decoded = decodeFeed(entry);
  return {
    ...decoded,
    runningCount: decoded.runningCount ?? 0,
    ttlSeconds: decoded.ttlSeconds ?? DEFAULT_TTL_SECONDS,
  };
}

export async function writeFeed(entry: IslandFeedEntry): Promise<void> {
  const normalized = normalizeEntry(entry);
  const directory = islandFeedsDirectory();
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = NodePath.join(directory, `.${NodeCrypto.randomUUID()}.tmp`);
  const destination = NodePath.join(directory, `${normalized.sourceId}.json`);
  const encoded = JSON.stringify(normalized);
  if (Buffer.byteLength(encoded) > MAX_FEED_BYTES) {
    throw new Error("Island feed exceeds the 32 KiB limit.");
  }
  try {
    await NodeFSP.writeFile(temporary, encoded, { encoding: "utf8", mode: 0o600 });
    await NodeFSP.rename(temporary, destination);
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true });
    throw error;
  }
}

export async function removeFeed(sourceId: string): Promise<void> {
  const safeSourceId = decodeSourceId(sourceId);
  await NodeFSP.rm(NodePath.join(islandFeedsDirectory(), `${safeSourceId}.json`), {
    force: true,
  });
}

export async function readActiveFeeds(
  now = Date.now(),
): Promise<ReadonlyArray<ActiveIslandFeedEntry>> {
  const directory = islandFeedsDirectory();
  let names: ReadonlyArray<string>;
  try {
    names = await NodeFSP.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const feeds: ActiveIslandFeedEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const sourceId = name.slice(0, -5);
    const safeSourceId = decodeSourceId(sourceId);
    const path = NodePath.join(directory, `${safeSourceId}.json`);
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.size > MAX_FEED_BYTES) {
      throw new Error(`Invalid Island feed file: ${name}`);
    }
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
    const entry = normalizeEntry(parsed);
    if (entry.sourceId !== safeSourceId) {
      throw new Error(`Island feed sourceId does not match filename: ${name}`);
    }
    if (Date.parse(entry.updatedAt) + entry.ttlSeconds * 1_000 <= now) {
      await NodeFSP.rm(path, { force: true });
      continue;
    }
    feeds.push(entry);
  }
  return feeds.sort((left, right) => left.sourceId.localeCompare(right.sourceId));
}

export async function watchFeeds(
  onChange: (feeds: ReadonlyArray<ActiveIslandFeedEntry>) => void,
  onError: (error: unknown) => void = (error) => {
    throw error;
  },
): Promise<{ readonly close: () => void }> {
  const directory = islandFeedsDirectory();
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  let timer: NodeJS.Timeout | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const refresh = () => {
    if (closed) return;
    void readActiveFeeds().then((feeds) => {
      if (closed) return;
      onChange(feeds);
      if (expiryTimer !== undefined) NodeTimers.clearTimeout(expiryTimer);
      const nextExpiry = feeds.reduce<number | undefined>((earliest, feed) => {
        const expiresAt = Date.parse(feed.updatedAt) + feed.ttlSeconds * 1_000;
        return earliest === undefined || expiresAt < earliest ? expiresAt : earliest;
      }, undefined);
      if (nextExpiry !== undefined) {
        expiryTimer = NodeTimers.setTimeout(refresh, Math.max(1, nextExpiry - Date.now()));
      }
    }, onError);
  };
  const watcher = NodeFS.watch(directory, { persistent: false }, () => {
    if (timer !== undefined) NodeTimers.clearTimeout(timer);
    timer = NodeTimers.setTimeout(refresh, 100);
  });
  watcher.on("error", onError);
  refresh();
  return {
    close: () => {
      closed = true;
      if (timer !== undefined) NodeTimers.clearTimeout(timer);
      if (expiryTimer !== undefined) NodeTimers.clearTimeout(expiryTimer);
      watcher.close();
    },
  };
}
