import { describe, expect, it } from "vite-plus/test";
import type { VcsCommitGraphEntry } from "@t3tools/contracts";

import { computeGitGraphLayout, laneColor, visibleCommitRefs } from "./gitGraph.logic";

function makeCommit(
  sha: string,
  parents: readonly string[],
  overrides: Partial<VcsCommitGraphEntry> = {},
): VcsCommitGraphEntry {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents: [...parents],
    subject: `commit ${sha.slice(0, 7)}`,
    authorName: "Cesar",
    committedAt: "2026-12-15T12:00:00Z",
    isHead: false,
    refs: [],
    ...overrides,
  };
}

describe("computeGitGraphLayout", () => {
  it("keeps a linear history in lane 0 with straight vertical edges", () => {
    const commits = [
      makeCommit("aaaaaaa1", ["bbbbbbb2"], { isHead: true }),
      makeCommit("bbbbbbb2", ["ccccccc3"]),
      makeCommit("ccccccc3", []),
    ];

    const layout = computeGitGraphLayout(commits);

    expect(layout.laneCount).toBe(1);
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 0]);
    expect(layout.rows[0]?.hasTopLine).toBe(false);
    expect(layout.rows[0]?.bottomEdges).toEqual([{ fromLane: 0, toLane: 0, color: laneColor(0) }]);
    expect(layout.rows[1]?.hasTopLine).toBe(true);
    expect(layout.rows[2]?.hasTopLine).toBe(true);
    expect(layout.rows[2]?.bottomEdges).toEqual([]);
  });

  it("allocates a secondary lane for a merge commit and reconnects when branches converge", () => {
    const commits = [
      makeCommit("merge001", ["main0002", "feat0003"], { isHead: true }),
      makeCommit("feat0003", ["base0004"]),
      makeCommit("main0002", ["base0004"]),
      makeCommit("base0004", []),
    ];

    const layout = computeGitGraphLayout(commits);

    expect(layout.laneCount).toBe(2);
    expect(layout.rows[0]?.lane).toBe(0);
    expect(layout.rows[0]?.bottomEdges).toEqual([
      { fromLane: 0, toLane: 0, color: laneColor(0) },
      { fromLane: 0, toLane: 1, color: laneColor(1) },
    ]);
    expect(layout.rows[1]?.lane).toBe(1);
    expect(layout.rows[1]?.passThroughLanes).toEqual([{ lane: 0, color: laneColor(0) }]);
    expect(layout.rows[2]?.lane).toBe(0);
    expect(layout.rows[2]?.bottomEdges).toEqual([{ fromLane: 0, toLane: 1, color: laneColor(0) }]);
    expect(layout.rows[3]?.bottomEdges).toEqual([]);
  });

  it("handles multiple branch tips converging onto a shared parent", () => {
    const commits = [
      makeCommit("tipA0001", ["shared03"]),
      makeCommit("tipB0002", ["shared03"]),
      makeCommit("shared03", []),
    ];

    const layout = computeGitGraphLayout(commits);

    expect(layout.laneCount).toBe(2);
    expect(layout.rows[0]?.lane).toBe(0);
    expect(layout.rows[1]?.lane).toBe(1);
    expect(layout.rows[1]?.bottomEdges).toEqual([{ fromLane: 1, toLane: 0, color: laneColor(1) }]);
    expect(layout.rows[2]?.lane).toBe(0);
  });

  it("returns an empty layout for no commits", () => {
    expect(computeGitGraphLayout([])).toEqual({ rows: [], laneCount: 0 });
  });
});

describe("visibleCommitRefs", () => {
  it("caps inline pills and reports overflow count", () => {
    const refs = [
      { name: "main", kind: "local" as const, isCurrent: true },
      { name: "origin/main", kind: "remote" as const, isCurrent: false },
      { name: "v1.0.0", kind: "tag" as const, isCurrent: false },
    ];

    expect(visibleCommitRefs(refs, 2)).toEqual({
      visible: refs.slice(0, 2),
      overflowCount: 1,
    });
  });
});
