import type { VcsCommitGraphEntry, VcsCommitGraphRef } from "@t3tools/contracts";

export const GIT_GRAPH_LANE_COLORS = [
  "#3b82f6",
  "#10b981",
  "#a855f7",
  "#f59e0b",
  "#f43f5e",
  "#06b6d4",
] as const;

export interface GitGraphLaneSegment {
  readonly lane: number;
  readonly color: string;
}

export interface GitGraphCurveSegment {
  readonly fromLane: number;
  readonly toLane: number;
  readonly color: string;
}

export interface GitGraphRowLayout {
  readonly commit: VcsCommitGraphEntry;
  readonly lane: number;
  readonly color: string;
  readonly hasTopLine: boolean;
  readonly topConvergeEdges: ReadonlyArray<GitGraphCurveSegment>;
  readonly passThroughLanes: ReadonlyArray<GitGraphLaneSegment>;
  readonly bottomEdges: ReadonlyArray<GitGraphCurveSegment>;
}

export interface GitGraphLayout {
  readonly rows: ReadonlyArray<GitGraphRowLayout>;
  readonly laneCount: number;
}

export function laneColor(lane: number): string {
  const index = Math.abs(lane) % GIT_GRAPH_LANE_COLORS.length;
  return GIT_GRAPH_LANE_COLORS[index] ?? GIT_GRAPH_LANE_COLORS[0];
}

function allocateFreeLane(lanes: Array<string | null>): number {
  const freeIndex = lanes.indexOf(null);
  if (freeIndex !== -1) return freeIndex;
  lanes.push(null);
  return lanes.length - 1;
}

function trimTrailingEmptyLanes(lanes: Array<string | null>): void {
  while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
    lanes.pop();
  }
}

export function computeGitGraphLayout(commits: ReadonlyArray<VcsCommitGraphEntry>): GitGraphLayout {
  const activeLanes: Array<string | null> = [];
  const rows: Array<GitGraphRowLayout> = [];
  let maxLaneIndex = 0;

  for (const commit of commits) {
    const matchingLanes: Array<number> = [];
    for (let index = 0; index < activeLanes.length; index += 1) {
      if (activeLanes[index] === commit.sha) {
        matchingLanes.push(index);
      }
    }

    let commitLane: number;
    let hasTopLine = false;
    const topConvergeEdges: Array<GitGraphCurveSegment> = [];

    if (matchingLanes.length > 0) {
      commitLane = matchingLanes[0]!;
      hasTopLine = true;
      for (let i = 1; i < matchingLanes.length; i += 1) {
        const extraLane = matchingLanes[i]!;
        topConvergeEdges.push({
          fromLane: extraLane,
          toLane: commitLane,
          color: laneColor(extraLane),
        });
        activeLanes[extraLane] = null;
      }
    } else {
      commitLane = allocateFreeLane(activeLanes);
      activeLanes[commitLane] = commit.sha;
    }

    const passThroughLanes: Array<GitGraphLaneSegment> = [];
    for (let index = 0; index < activeLanes.length; index += 1) {
      if (index !== commitLane && activeLanes[index] !== null) {
        passThroughLanes.push({
          lane: index,
          color: laneColor(index),
        });
      }
    }

    const bottomEdges: Array<GitGraphCurveSegment> = [];
    if (commit.parents.length === 0) {
      activeLanes[commitLane] = null;
    } else {
      const firstParent = commit.parents[0]!;
      const existingFirstParentLane = activeLanes.findIndex(
        (sha, index) => index !== commitLane && sha === firstParent,
      );
      if (existingFirstParentLane !== -1) {
        activeLanes[commitLane] = null;
        bottomEdges.push({
          fromLane: commitLane,
          toLane: existingFirstParentLane,
          color: laneColor(commitLane),
        });
      } else {
        activeLanes[commitLane] = firstParent;
        bottomEdges.push({
          fromLane: commitLane,
          toLane: commitLane,
          color: laneColor(commitLane),
        });
      }

      for (let parentIndex = 1; parentIndex < commit.parents.length; parentIndex += 1) {
        const parentSha = commit.parents[parentIndex]!;
        const existingParentLane = activeLanes.indexOf(parentSha);
        if (existingParentLane !== -1) {
          bottomEdges.push({
            fromLane: commitLane,
            toLane: existingParentLane,
            color: laneColor(existingParentLane),
          });
        } else {
          const newLane = allocateFreeLane(activeLanes);
          activeLanes[newLane] = parentSha;
          bottomEdges.push({
            fromLane: commitLane,
            toLane: newLane,
            color: laneColor(newLane),
          });
        }
      }
    }

    maxLaneIndex = Math.max(
      maxLaneIndex,
      commitLane,
      ...passThroughLanes.map((segment) => segment.lane),
      ...topConvergeEdges.map((edge) => Math.max(edge.fromLane, edge.toLane)),
      ...bottomEdges.map((edge) => Math.max(edge.fromLane, edge.toLane)),
    );

    trimTrailingEmptyLanes(activeLanes);

    rows.push({
      commit,
      lane: commitLane,
      color: laneColor(commitLane),
      hasTopLine,
      topConvergeEdges,
      passThroughLanes,
      bottomEdges,
    });
  }

  return {
    rows,
    laneCount: commits.length === 0 ? 0 : maxLaneIndex + 1,
  };
}

export function visibleCommitRefs(
  refs: ReadonlyArray<VcsCommitGraphRef>,
  maxVisible = 2,
): {
  readonly visible: ReadonlyArray<VcsCommitGraphRef>;
  readonly overflowCount: number;
} {
  if (refs.length <= maxVisible) {
    return { visible: refs, overflowCount: 0 };
  }
  return {
    visible: refs.slice(0, maxVisible),
    overflowCount: refs.length - maxVisible,
  };
}
