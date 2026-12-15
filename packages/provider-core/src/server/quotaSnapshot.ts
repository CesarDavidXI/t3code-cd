// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- plain Promise file IO and wall-clock ages shared with a non-Effect tool.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";

// Shared with the devspace quota tool; format in tools/docs/shared-quota-snapshot.md.
export const QUOTA_SNAPSHOT_STALE_AFTER_MS = 30 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const POOL_ID = /^[a-z0-9-]+$/;
const WINDOWS = ["five_hour", "weekly", "monthly", "other"] as const;

export type PoolSnapshotWindowName = (typeof WINDOWS)[number];

export interface PoolSnapshotWindow {
  readonly id: string;
  readonly label: string;
  readonly window: PoolSnapshotWindowName;
  /** Percent left, 0-100. */
  readonly remaining: number;
  readonly resetsAt?: string;
}

export interface PoolSnapshot {
  readonly version: 1;
  readonly pool: string;
  readonly source: string;
  readonly readAt: string;
  readonly windows: ReadonlyArray<PoolSnapshotWindow>;
}

export interface ReadPoolSnapshot extends PoolSnapshot {
  readonly ageMs: number;
  readonly stale: boolean;
}

export function quotaSnapshotDir(
  env: Record<string, string | undefined> = process.env,
  home: string = NodeOS.homedir(),
): string {
  return env.DEVSPACE_QUOTA_DIR || NodePath.join(home, ".devspace", "quota");
}

const isoOrUndefined = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};

export function isPoolSnapshotStale(snapshot: PoolSnapshot, now: Date = new Date()): boolean {
  const readAt = Date.parse(snapshot.readAt);
  if (!Number.isFinite(readAt)) return true;
  const age = now.getTime() - readAt;
  if (age > QUOTA_SNAPSHOT_STALE_AFTER_MS || age < -FUTURE_SKEW_MS) return true;
  return snapshot.windows.some(
    (window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now.getTime(),
  );
}

/** Whitelist parse: unknown fields are dropped and invalid snapshots return undefined. */
function parsePoolSnapshot(raw: unknown): PoolSnapshot | undefined {
  const value = raw as Record<string, unknown> | null;
  if (
    !value ||
    value.version !== 1 ||
    typeof value.pool !== "string" ||
    !POOL_ID.test(value.pool)
  ) {
    return undefined;
  }
  const readAt = isoOrUndefined(value.readAt);
  if (!readAt || typeof value.source !== "string" || !Array.isArray(value.windows)) {
    return undefined;
  }
  const windows: PoolSnapshotWindow[] = [];
  for (const item of value.windows as Array<Record<string, unknown> | null>) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !WINDOWS.includes(item.window as PoolSnapshotWindowName) ||
      typeof item.remaining !== "number" ||
      !Number.isFinite(item.remaining)
    ) {
      continue;
    }
    const resetsAt = isoOrUndefined(item.resetsAt);
    windows.push({
      id: item.id,
      label: typeof item.label === "string" ? item.label : item.id,
      window: item.window as PoolSnapshotWindowName,
      remaining: Math.max(0, Math.min(100, item.remaining)),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return { version: 1, pool: value.pool, source: value.source, readAt, windows };
}

export async function writePoolSnapshot(dir: string, snapshot: PoolSnapshot): Promise<void> {
  const parsed = parsePoolSnapshot(snapshot);
  if (!parsed) throw new Error(`Invalid pool snapshot for ${snapshot.pool}`);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmp = NodePath.join(dir, `.${parsed.pool}.${process.pid}.${Date.now()}.tmp`);
  try {
    await NodeFSP.writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { flag: "wx" });
    await NodeFSP.rename(tmp, NodePath.join(dir, `${parsed.pool}.json`));
  } finally {
    await NodeFSP.rm(tmp, { force: true });
  }
}

export async function readPoolSnapshots(
  dir: string,
  now: Date = new Date(),
): Promise<ReadonlyArray<ReadPoolSnapshot>> {
  let names: string[];
  try {
    names = await NodeFSP.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }
  const pools: ReadPoolSnapshot[] = [];
  for (const name of names.filter((item) => item.endsWith(".json") && !item.startsWith("."))) {
    let parsed: PoolSnapshot | undefined;
    try {
      parsed = parsePoolSnapshot(
        JSON.parse(await NodeFSP.readFile(NodePath.join(dir, name), "utf8")),
      );
    } catch {
      // An unreadable file is skipped rather than failing the others.
    }
    if (parsed && `${parsed.pool}.json` === name) {
      pools.push({
        ...parsed,
        ageMs: Math.max(0, now.getTime() - Date.parse(parsed.readAt)),
        stale: isPoolSnapshotStale(parsed, now),
      });
    }
  }
  return pools.toSorted((left, right) => left.pool.localeCompare(right.pool));
}

const WINDOW_BY_KIND: Record<ServerProviderUsageWindow["kind"], PoolSnapshotWindowName> = {
  session: "five_hour",
  weekly: "weekly",
  monthly: "monthly",
  other: "other",
};
const KIND_BY_WINDOW: Record<PoolSnapshotWindowName, ServerProviderUsageWindow["kind"]> = {
  five_hour: "session",
  weekly: "weekly",
  monthly: "monthly",
  other: "other",
};

/** A reading without windows is not published, so an older file ages into stale instead. */
export function usageLimitsToPoolSnapshot(
  pool: string,
  source: string,
  limits: ServerProviderUsageLimits,
): PoolSnapshot | undefined {
  if (limits.unavailable || limits.windows.length === 0) return undefined;
  return {
    version: 1,
    pool,
    source,
    readAt: limits.checkedAt,
    windows: limits.windows.map((window) => ({
      id: window.id,
      label: window.label,
      window: WINDOW_BY_KIND[window.kind],
      remaining: 100 - window.usedPercent,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    })),
  };
}

/** Best effort: publishing must never break the provider probe that feeds it. */
export async function publishUsageLimits(
  pool: string,
  source: string,
  limits: ServerProviderUsageLimits,
  dir: string = quotaSnapshotDir(),
): Promise<void> {
  const snapshot = usageLimitsToPoolSnapshot(pool, source, limits);
  if (!snapshot) return;
  await writePoolSnapshot(dir, snapshot).catch(() => undefined);
}

/** Shapes pools as the quota accounts T3 already renders; stale pools say so in the label. */
export function poolSnapshotsToQuotaAccounts(pools: ReadonlyArray<ReadPoolSnapshot>) {
  return pools.map((pool) => ({
    id: pool.pool,
    label: pool.stale ? `${pool.pool} (stale)` : pool.pool,
    windows: pool.windows.map((window) => ({
      id: window.id,
      kind: KIND_BY_WINDOW[window.window],
      label: window.label,
      usedPercent: 100 - window.remaining,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    })),
  }));
}
