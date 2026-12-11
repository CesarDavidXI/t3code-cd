import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";

const layer = FailoverSnapshotSync.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    return yield* process.run({
      operation: "FailoverSnapshotSync.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

const makeRepository = (prefix: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repository = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    yield* runGit(repository, ["init", "--quiet"]);
    yield* runGit(repository, ["config", "user.email", "test@example.com"]);
    yield* runGit(repository, ["config", "user.name", "Failover Test"]);
    yield* fileSystem.writeFileString(path.join(repository, "tracked.txt"), "base\n");
    yield* runGit(repository, ["add", "tracked.txt"]);
    yield* runGit(repository, ["commit", "--quiet", "-m", "initial"]);
    return repository;
  });

const makeSnapshot = (repository: string) =>
  Effect.gen(function* () {
    const sync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
    return yield* sync.exportSnapshot({
      sourceRepoPath: repository,
      threadId: "thread:test-123",
      generation: 4,
      sourceRunId: "run:test-456",
      messages: [{ role: "user", content: "Continue the task." }],
      capturedAt: "2026-01-02T03:04:05.000Z",
    });
  });

it.effect(
  "exports worktree changes without changing HEAD or the real index and skips unchanged bundles",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
      const repository = yield* makeRepository("t3-failover-export-");

      yield* fileSystem.writeFileString(path.join(repository, "tracked.txt"), "modified\n");
      yield* fileSystem.writeFileString(path.join(repository, "staged.txt"), "base staged\n");
      yield* runGit(repository, ["add", "staged.txt"]);
      yield* fileSystem.writeFileString(path.join(repository, "staged.txt"), "worktree staged\n");
      yield* fileSystem.writeFileString(path.join(repository, "untracked.txt"), "new file\n");

      const headBefore = (yield* runGit(repository, ["rev-parse", "HEAD"])).stdout.trim();
      const indexPath = (yield* runGit(repository, [
        "rev-parse",
        "--git-path",
        "index",
      ])).stdout.trim();
      const absoluteIndexPath = path.resolve(repository, indexPath);
      const indexBefore = yield* fileSystem.readFile(absoluteIndexPath);
      const exported = yield* sync.exportSnapshot({
        sourceRepoPath: repository,
        threadId: "thread:test-123",
        generation: 4,
        sourceRunId: "run:test-456",
        messages: [{ role: "user", content: "Continue the task." }],
        capturedAt: "2026-01-02T03:04:05.000Z",
      });
      const headAfter = (yield* runGit(repository, ["rev-parse", "HEAD"])).stdout.trim();
      const indexAfter = yield* fileSystem.readFile(absoluteIndexPath);

      assert.strictEqual(headAfter, headBefore);
      assert.deepEqual(indexAfter, indexBefore);
      assert.ok(exported.bundle instanceof Uint8Array);

      const repeated = yield* sync.exportSnapshot({
        sourceRepoPath: repository,
        threadId: "thread:test-123",
        generation: 4,
        sourceRunId: "run:test-456",
        messages: [{ role: "user", content: "Continue the task." }],
        previousSnapshotHash: exported.snapshot.snapshotHash,
        capturedAt: "2026-01-02T03:04:06.000Z",
      });
      assert.strictEqual(repeated.snapshot.snapshotHash, exported.snapshot.snapshotHash);
      assert.strictEqual(repeated.bundle, null);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("imports bundle objects before atomically publishing the snapshot pointer", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
    const source = yield* makeRepository("t3-failover-import-source-");
    const target = yield* makeRepository("t3-failover-import-target-");
    const { snapshot, bundle } = yield* makeSnapshot(source);
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-failover-import-state-",
    });
    assert.ok(bundle instanceof Uint8Array);

    yield* sync.importSnapshot({ targetRepoPath: target, stateDir, snapshot, bundle });
    assert.deepEqual(yield* sync.getSnapshot({ stateDir, threadId: snapshot.threadId }), snapshot);

    const importedSha = (yield* runGit(target, [
      "rev-parse",
      snapshot.checkpointRef,
    ])).stdout.trim();
    const pointerDirectory = path.join(stateDir, "failover-snapshots");
    const pointerFile = (yield* fileSystem.readDirectory(pointerDirectory))[0] ?? "";
    assert.ok(pointerFile.endsWith(".json"));
    const pointerPath = path.join(pointerDirectory, pointerFile);
    const pointer = JSON.parse(yield* fileSystem.readFileString(pointerPath));
    assert.strictEqual(importedSha, snapshot.checkpointCommitSha);
    assert.deepEqual(pointer, snapshot);

    const failedStateDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-failover-import-failure-state-",
    });
    const failed = yield* Effect.result(
      sync.importSnapshot({
        targetRepoPath: target,
        stateDir: failedStateDir,
        snapshot,
        bundle: new Uint8Array([0, 1, 2, 3]),
      }),
    );
    assert.strictEqual(failed._tag, "Failure");
    assert.strictEqual(
      yield* fileSystem.exists(path.join(failedStateDir, "failover-snapshots")),
      false,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("restores a dedicated worktree at the exact imported checkpoint state", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
    const source = yield* makeRepository("t3-failover-restore-source-");
    const target = yield* makeRepository("t3-failover-restore-target-");
    yield* fileSystem.writeFileString(path.join(source, "tracked.txt"), "checkpoint tracked\n");
    yield* fileSystem.writeFileString(path.join(source, "untracked.txt"), "checkpoint untracked\n");
    const { snapshot, bundle } = yield* makeSnapshot(source);
    assert.ok(bundle instanceof Uint8Array);

    const stateDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-failover-restore-state-",
    });
    yield* sync.importSnapshot({ targetRepoPath: target, stateDir, snapshot, bundle });
    const worktreePath = yield* sync.restoreWorktree({
      targetRepoPath: target,
      threadId: snapshot.threadId,
      generation: snapshot.generation,
    });
    yield* Effect.addFinalizer(() =>
      runGit(target, ["worktree", "remove", "--force", worktreePath]).pipe(
        Effect.andThen(
          fileSystem.remove(path.dirname(path.dirname(worktreePath)), {
            recursive: true,
            force: true,
          }),
        ),
        Effect.orDie,
      ),
    );

    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(worktreePath, "tracked.txt")),
      "checkpoint tracked\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(worktreePath, "untracked.txt")),
      "checkpoint untracked\n",
    );
    assert.strictEqual(
      (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
      snapshot.checkpointCommitSha,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("derives a deterministic continuation command ID per run and generation", () => {
  const first = FailoverSnapshotSync.deriveFailoverContinuationCommandId("run:abc", 7);
  assert.strictEqual(first, FailoverSnapshotSync.deriveFailoverContinuationCommandId("run:abc", 7));
  assert.notStrictEqual(
    first,
    FailoverSnapshotSync.deriveFailoverContinuationCommandId("run:abc", 8),
  );
});

it("bounds serialized snapshot messages by count and byte budget", () => {
  const serialized = FailoverSnapshotSync.serializeFailoverThreadSnapshot({
    threadId: "thread:bounded",
    generation: 1,
    sourceRunId: "run:bounded",
    checkpointRef: "refs/t3/failover/thread_bounded",
    checkpointCommitSha: "0123456789abcdef",
    snapshotHash: "",
    capturedAt: "2026-01-02T03:04:05.000Z",
    messages: Array.from({ length: 300 }, (_, index) => ({
      role: "user",
      content: `message-${index}-${"x".repeat(4096)}`,
    })),
  });
  const snapshot = JSON.parse(new TextDecoder().decode(serialized));
  assert.ok(snapshot.messages.length <= 100);
  assert.ok(new TextEncoder().encode(JSON.stringify(snapshot.messages)).byteLength <= 256 * 1024);
});
