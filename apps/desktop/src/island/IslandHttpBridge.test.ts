// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests isolate file-backed feeds in temporary directories and hit the temporary loopback server with native fetch.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import * as IslandHttpBridge from "./IslandHttpBridge.ts";

const updatedAt = "2099-12-31T23:59:59.000Z";

function setIslandDirectory(path: string): () => void {
  const previousDirectory = process.env.C3_ISLAND_DIR;
  process.env.C3_ISLAND_DIR = path;
  return () => {
    if (previousDirectory === undefined) delete process.env.C3_ISLAND_DIR;
    else process.env.C3_ISLAND_DIR = previousDirectory;
  };
}

function request(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, init);
}

describe("IslandHttpBridge", () => {
  it.effect("serves health and accepts validated loopback feed updates", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "c3-island-http-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const restoreDirectory = yield* Effect.sync(() => setIslandDirectory(root));
      yield* Effect.addFinalizer(() => Effect.sync(restoreDirectory));
      const bridge = yield* Effect.acquireRelease(
        IslandHttpBridge.startIslandHttpBridge({ port: 0 }),
        (running) => (running === undefined ? Effect.void : Effect.promise(running.close)),
      );
      assert(bridge !== undefined);
      assert.isUndefined(yield* IslandHttpBridge.startIslandHttpBridge({ port: bridge.port }));
      const baseUrl = `http://127.0.0.1:${bridge.port}`;
      const health = yield* Effect.promise(() => request(`${baseUrl}/health`));
      assert.deepEqual(yield* Effect.promise(() => health.json()), { ok: true });

      const response = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds/gitlab-ci`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceId: "gitlab-ci",
            label: "GitLab CI",
            kind: "ci",
            updatedAt,
            runningCount: 1,
            needsAttention: [],
            quotas: [],
          }),
        }),
      );
      assert.equal(response.status, 200);
      const feeds = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds`).then((result) => result.json()),
      );
      assert.equal((feeds as ReadonlyArray<unknown>).length, 1);
      const mismatched = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds/other`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceId: "gitlab-ci",
            label: "GitLab CI",
            kind: "ci",
            updatedAt,
            runningCount: 1,
            needsAttention: [],
            quotas: [],
          }),
        }),
      );
      assert.equal(mismatched.status, 400);
      const oversized = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds/gitlab-ci`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value: "x".repeat(33 * 1024) }),
        }),
      );
      assert.equal(oversized.status, 413);
      const deleted = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds/gitlab-ci`, { method: "DELETE" }),
      );
      assert.equal(deleted.status, 200);
      const remaining = yield* Effect.promise(() =>
        request(`${baseUrl}/feeds`).then((result) => result.json()),
      );
      assert.equal((remaining as ReadonlyArray<unknown>).length, 0);
    }),
  );
});
