// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- real temp directories and fixed clock fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  QUOTA_SNAPSHOT_STALE_AFTER_MS,
  isPoolSnapshotStale,
  poolSnapshotsToQuotaAccounts,
  publishUsageLimits,
  quotaSnapshotDir,
  readPoolSnapshots,
  usageLimitsToPoolSnapshot,
  writePoolSnapshot,
  type PoolSnapshot,
} from "./quotaSnapshot.ts";

const now = new Date("2026-11-28T12:00:00.000Z");
const iso = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
const snapshot = (over: Partial<PoolSnapshot> = {}): PoolSnapshot => ({
  version: 1,
  pool: "codex",
  source: "quota.mjs",
  readAt: iso(-60_000),
  windows: [
    { id: "weekly", label: "weekly", window: "weekly", remaining: 65, resetsAt: iso(86_400_000) },
  ],
  ...over,
});

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quota-shared-"));
  try {
    await run(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

describe("shared quota snapshots", () => {
  it("writes atomically without leftovers and reads back with age and staleness", async () => {
    await withDir(async (dir) => {
      await writePoolSnapshot(dir, snapshot());
      await writePoolSnapshot(
        dir,
        snapshot({ windows: [{ ...snapshot().windows[0]!, remaining: 50 }] }),
      );
      expect(await NodeFSP.readdir(dir)).toEqual(["codex.json"]);
      const [pool] = await readPoolSnapshots(dir, now);
      expect(pool).toMatchObject({ pool: "codex", ageMs: 60_000, stale: false });
      expect(pool!.windows[0]!.remaining).toBe(50);
    });
  });

  it("drops unknown fields and skips invalid, misnamed and temp files", async () => {
    await withDir(async (dir) => {
      const dirty = {
        ...snapshot(),
        token: "secret",
        windows: [{ ...snapshot().windows[0]!, account: "a@b.c" }],
      };
      await writePoolSnapshot(dir, dirty as PoolSnapshot);
      await NodeFSP.writeFile(NodePath.join(dir, "broken.json"), "{nope");
      await NodeFSP.writeFile(NodePath.join(dir, "grok.json"), JSON.stringify(snapshot()));
      await NodeFSP.writeFile(NodePath.join(dir, ".claude.1.tmp"), "{}");
      const pools = await readPoolSnapshots(dir, now);
      expect(pools.map((pool) => pool.pool)).toEqual(["codex"]);
      expect(JSON.stringify(pools)).not.toMatch(/secret|a@b\.c/);
      expect(await readPoolSnapshots(NodePath.join(dir, "missing"), now)).toEqual([]);
    });
  });

  it("marks stale by readAt age, passed reset, and bad or future readAt", () => {
    expect(
      isPoolSnapshotStale(snapshot({ readAt: iso(-QUOTA_SNAPSHOT_STALE_AFTER_MS + 1000) }), now),
    ).toBe(false);
    expect(
      isPoolSnapshotStale(snapshot({ readAt: iso(-QUOTA_SNAPSHOT_STALE_AFTER_MS - 1000) }), now),
    ).toBe(true);
    expect(
      isPoolSnapshotStale(
        snapshot({ windows: [{ ...snapshot().windows[0]!, resetsAt: iso(-1000) }] }),
        now,
      ),
    ).toBe(true);
    expect(isPoolSnapshotStale(snapshot({ readAt: "nope" }), now)).toBe(true);
    expect(isPoolSnapshotStale(snapshot({ readAt: iso(3_600_000) }), now)).toBe(true);
  });

  it("publishes a Copilot reading in the shared format and skips unavailable readings", async () => {
    await withDir(async (dir) => {
      const limits = {
        checkedAt: iso(-1000),
        windows: [
          {
            id: "premium_interactions",
            kind: "monthly" as const,
            label: "Included Copilot quota",
            usedPercent: 25,
            resetsAt: iso(86_400_000),
          },
        ],
      };
      await publishUsageLimits("copilot", "t3code:copilot-sdk", limits, dir);
      await publishUsageLimits(
        "copilot",
        "t3code:copilot-sdk",
        { checkedAt: iso(0), windows: [], unavailable: { reason: "probeFailed" } },
        dir,
      );
      const [pool] = await readPoolSnapshots(dir, now);
      expect(pool).toMatchObject({
        pool: "copilot",
        source: "t3code:copilot-sdk",
        readAt: limits.checkedAt,
        windows: [{ id: "premium_interactions", window: "monthly", remaining: 75 }],
      });
      expect(
        usageLimitsToPoolSnapshot("copilot", "x", { checkedAt: iso(0), windows: [] }),
      ).toBeUndefined();
      await expect(
        publishUsageLimits("Bad Pool", "x", limits, NodePath.join(dir, "no", "write")),
      ).resolves.toBeUndefined();
    });
  });

  it("shapes other pools as T3 quota accounts, labelling stale ones", () => {
    const fresh = { ...snapshot(), ageMs: 60_000, stale: false };
    const old = {
      ...snapshot({ pool: "grok" }),
      windows: [{ id: "five_hour", label: "5h", window: "five_hour" as const, remaining: 10 }],
      ageMs: 7_200_000,
      stale: true,
    };
    expect(poolSnapshotsToQuotaAccounts([fresh, old])).toEqual([
      {
        id: "codex",
        label: "codex",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "weekly",
            usedPercent: 35,
            resetsAt: iso(86_400_000),
          },
        ],
      },
      {
        id: "grok",
        label: "grok (stale)",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 90 }],
      },
    ]);
  });

  it("uses DEVSPACE_QUOTA_DIR when set", () => {
    expect(quotaSnapshotDir({ DEVSPACE_QUOTA_DIR: "X" }, "H")).toBe("X");
    expect(quotaSnapshotDir({}, "H")).toBe(NodePath.join("H", ".devspace", "quota"));
  });
});
