// @effect-diagnostics nodeBuiltinImport:off -- Pure, synchronous SHA-256 IDs cannot depend on the Effect runtime.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";

const MAX_FAILOVER_SNAPSHOT_MESSAGES = 100;
const MAX_FAILOVER_SNAPSHOT_MESSAGE_BYTES = 256 * 1024;
const FAILOVER_REF_PREFIX = "refs/t3/failover/";

export const FailoverThreadSnapshotSchema = Schema.Struct({
  threadId: Schema.String,
  generation: Schema.Number,
  sourceRunId: Schema.String,
  checkpointRef: Schema.String,
  checkpointCommitSha: Schema.String,
  snapshotHash: Schema.String,
  messages: Schema.Array(Schema.Json).check(Schema.isMaxLength(MAX_FAILOVER_SNAPSHOT_MESSAGES)),
  capturedAt: Schema.String,
});

export type FailoverThreadSnapshot = Schema.Schema.Type<typeof FailoverThreadSnapshotSchema>;

export class FailoverSnapshotSyncError extends Schema.TaggedError<
  FailoverSnapshotSyncError,
  { readonly brand: unique symbol }
>()("FailoverSnapshotSyncError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to synchronize the failover snapshot.";
  }
}

export const deriveFailoverContinuationCommandId = (
  sourceRunId: string,
  generation: number,
): string =>
  `failover-${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([sourceRunId, generation]))
    .digest("hex")}`;

export const sanitizeFailoverThreadId = (threadId: string): string => {
  const safePrefix =
    threadId
      .normalize("NFKC")
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/\.\.+/g, "_")
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 96) || "thread";
  const suffix = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16);
  return `${safePrefix}-${suffix}`;
};

const checkpointRefForThreadId = (threadId: string) =>
  `${FAILOVER_REF_PREFIX}${sanitizeFailoverThreadId(threadId)}`;

const hashSnapshotContent = (
  snapshot: Omit<FailoverThreadSnapshot, "snapshotHash" | "capturedAt">,
) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        snapshot.threadId,
        snapshot.generation,
        snapshot.sourceRunId,
        snapshot.checkpointRef,
        snapshot.checkpointCommitSha,
        snapshot.messages,
      ]),
    )
    .digest("hex");

const encodeMessagesJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.Json)));
const decodeFailoverThreadSnapshot = Schema.decodeEffect(FailoverThreadSnapshotSchema);
const decodeFailoverThreadSnapshotJson = Schema.decodeEffect(
  Schema.fromJsonString(FailoverThreadSnapshotSchema),
);

const boundMessages = (messages: ReadonlyArray<Schema.Json>): ReadonlyArray<Schema.Json> => {
  let bounded: Schema.Json[] = [];
  for (
    let index = messages.length - 1;
    index >= Math.max(0, messages.length - MAX_FAILOVER_SNAPSHOT_MESSAGES);
    index -= 1
  ) {
    const message = messages[index];
    if (message === undefined) continue;
    const candidate = [message, ...bounded];
    if (
      NodeBuffer.Buffer.byteLength(JSON.stringify(candidate)) <= MAX_FAILOVER_SNAPSHOT_MESSAGE_BYTES
    ) {
      bounded = candidate;
    }
  }
  return bounded;
};

const makeBoundedSnapshot = (snapshot: FailoverThreadSnapshot): FailoverThreadSnapshot => {
  const content = {
    ...snapshot,
    messages: boundMessages(snapshot.messages),
  };
  const snapshotHash = hashSnapshotContent(content);
  return { ...content, snapshotHash };
};

export const serializeFailoverThreadSnapshot = (snapshot: FailoverThreadSnapshot): Uint8Array =>
  NodeBuffer.Buffer.from(JSON.stringify(makeBoundedSnapshot(snapshot)));

export interface ExportFailoverSnapshotInput {
  readonly sourceRepoPath: string;
  readonly threadId: string;
  readonly generation: number;
  readonly sourceRunId: string;
  readonly messages: ReadonlyArray<Schema.Json>;
  readonly previousSnapshotHash?: string;
  readonly capturedAt: string;
}

export interface ExportFailoverSnapshotResult {
  readonly snapshot: FailoverThreadSnapshot;
  readonly bundle: Uint8Array | null;
}

export class FailoverSnapshotSync extends Context.Service<
  FailoverSnapshotSync,
  {
    readonly exportSnapshot: (
      input: ExportFailoverSnapshotInput,
    ) => Effect.Effect<ExportFailoverSnapshotResult, FailoverSnapshotSyncError>;
    readonly importSnapshot: (input: {
      readonly targetRepoPath: string;
      readonly stateDir: string;
      readonly snapshot: FailoverThreadSnapshot;
      readonly bundle: Uint8Array;
    }) => Effect.Effect<void, FailoverSnapshotSyncError>;
    readonly getSnapshot: (input: {
      readonly stateDir: string;
      readonly threadId: string;
    }) => Effect.Effect<FailoverThreadSnapshot, FailoverSnapshotSyncError>;
    readonly restoreWorktree: (input: {
      readonly targetRepoPath: string;
      readonly threadId: string;
      readonly generation: number;
    }) => Effect.Effect<string, FailoverSnapshotSyncError>;
    readonly restoreStandbyWorktree: (input: {
      readonly targetRepoPath: string;
      readonly threadId: string;
      readonly generation: number;
    }) => Effect.Effect<string, FailoverSnapshotSyncError>;
  }
>()("t3/failover/FailoverSnapshotSync") {}

const isFailoverSnapshotSyncError = Schema.is(FailoverSnapshotSyncError);

const toSyncError = (operation: string) => (cause: unknown) =>
  isFailoverSnapshotSyncError(cause) ? cause : new FailoverSnapshotSyncError({ operation, cause });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;

  const runGit = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
    allowNonZeroExit = false,
  ) =>
    vcsProcess.run({
      operation: `FailoverSnapshotSync.${operation}`,
      command: "git",
      cwd,
      args,
      ...(env === undefined ? {} : { env }),
      ...(allowNonZeroExit ? { allowNonZeroExit: true } : {}),
      timeoutMs: 30_000,
    });

  const exportSnapshot = Effect.fn("FailoverSnapshotSync.exportSnapshot")(
    function* (input: ExportFailoverSnapshotInput) {
      const tempDir = yield* fileSystem.makeTempDirectory({ prefix: "t3-failover-export-" });
      const exportEffect = Effect.gen(function* () {
        const root = (yield* runGit("resolveSourceRoot", input.sourceRepoPath, [
          "rev-parse",
          "--show-toplevel",
        ])).stdout.trim();
        const indexPath = path.join(tempDir, "index");
        const indexEnv = { GIT_INDEX_FILE: indexPath };
        const headResult = yield* runGit(
          "resolveSourceHead",
          root,
          ["rev-parse", "--verify", "HEAD"],
          undefined,
          true,
        );
        const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null;

        yield* runGit(
          "readSourceTree",
          root,
          head === null ? ["read-tree", "--empty"] : ["read-tree", "HEAD"],
          indexEnv,
        );
        yield* runGit("captureWorktree", root, ["add", "-A"], indexEnv);
        const treeSha = (yield* runGit(
          "writeCheckpointTree",
          root,
          ["write-tree"],
          indexEnv,
        )).stdout.trim();
        const commitEnv = {
          GIT_AUTHOR_NAME: "T3 Failover",
          GIT_AUTHOR_EMAIL: "failover@t3.invalid",
          GIT_AUTHOR_DATE: "2000-01-01T00:00:00+00:00",
          GIT_COMMITTER_NAME: "T3 Failover",
          GIT_COMMITTER_EMAIL: "failover@t3.invalid",
          GIT_COMMITTER_DATE: "2000-01-01T00:00:00+00:00",
        };
        const commitArgs = [
          "-c",
          "commit.gpgsign=false",
          "commit-tree",
          treeSha,
          ...(head === null ? [] : ["-p", head]),
          "-m",
          "T3 failover checkpoint",
        ];
        const checkpointCommitSha = (yield* runGit(
          "createCheckpointCommit",
          root,
          commitArgs,
          commitEnv,
        )).stdout.trim();
        const checkpointRef = checkpointRefForThreadId(input.threadId);
        yield* runGit("updateCheckpointRef", root, [
          "update-ref",
          checkpointRef,
          checkpointCommitSha,
        ]);

        const unboundedSnapshot: FailoverThreadSnapshot = {
          threadId: input.threadId,
          generation: input.generation,
          sourceRunId: input.sourceRunId,
          checkpointRef,
          checkpointCommitSha,
          snapshotHash: "",
          messages: input.messages,
          capturedAt: input.capturedAt,
        };
        const snapshot = makeBoundedSnapshot(unboundedSnapshot);
        if (snapshot.snapshotHash === input.previousSnapshotHash) {
          return { snapshot, bundle: null };
        }

        const bundlePath = path.join(tempDir, "checkpoint.bundle");
        yield* runGit("createBundle", root, ["bundle", "create", bundlePath, checkpointRef]);
        return { snapshot, bundle: yield* fileSystem.readFile(bundlePath) };
      });

      return yield* exportEffect.pipe(
        Effect.ensuring(
          fileSystem.remove(tempDir, { recursive: true, force: true }).pipe(Effect.orDie),
        ),
      );
    },
    Effect.mapError(toSyncError("export")),
  );

  const importSnapshot = Effect.fn("FailoverSnapshotSync.importSnapshot")(
    function* (input: {
      readonly targetRepoPath: string;
      readonly stateDir: string;
      readonly snapshot: FailoverThreadSnapshot;
      readonly bundle: Uint8Array;
    }) {
      const tempDir = yield* fileSystem.makeTempDirectory({ prefix: "t3-failover-import-" });
      const importEffect = Effect.gen(function* () {
        const snapshot = yield* decodeFailoverThreadSnapshot(input.snapshot);
        if (
          snapshot.checkpointRef !== checkpointRefForThreadId(snapshot.threadId) ||
          snapshot.snapshotHash !== hashSnapshotContent(snapshot) ||
          NodeBuffer.Buffer.byteLength(yield* encodeMessagesJson(snapshot.messages)) >
            MAX_FAILOVER_SNAPSHOT_MESSAGE_BYTES
        ) {
          return yield* new FailoverSnapshotSyncError({
            operation: "import",
            cause: new Error("Invalid failover snapshot."),
          });
        }

        const bundlePath = path.join(tempDir, "checkpoint.bundle");
        yield* fileSystem.writeFile(bundlePath, input.bundle);
        yield* runGit("importBundle", input.targetRepoPath, [
          "fetch",
          "--no-tags",
          "--force",
          bundlePath,
          `${snapshot.checkpointRef}:${snapshot.checkpointRef}`,
        ]);
        const importedSha = (yield* runGit("verifyImportedCheckpoint", input.targetRepoPath, [
          "rev-parse",
          snapshot.checkpointRef,
        ])).stdout.trim();
        if (importedSha !== snapshot.checkpointCommitSha) {
          return yield* new FailoverSnapshotSyncError({
            operation: "import",
            cause: new Error("Imported checkpoint does not match the snapshot."),
          });
        }

        const pointerDirectory = path.join(input.stateDir, "failover-snapshots");
        yield* fileSystem.makeDirectory(pointerDirectory, { recursive: true });
        const pointerPath = path.join(
          pointerDirectory,
          `${sanitizeFailoverThreadId(snapshot.threadId)}.json`,
        );
        const temporaryPath = `${pointerPath}.${NodeCrypto.randomUUID()}.tmp`;
        yield* Effect.ensuring(
          fileSystem
            .writeFile(temporaryPath, serializeFailoverThreadSnapshot(snapshot))
            .pipe(Effect.andThen(fileSystem.rename(temporaryPath, pointerPath))),
          fileSystem.remove(temporaryPath, { force: true }).pipe(Effect.orDie),
        );
      });

      return yield* importEffect.pipe(
        Effect.ensuring(
          fileSystem.remove(tempDir, { recursive: true, force: true }).pipe(Effect.orDie),
        ),
      );
    },
    Effect.mapError(toSyncError("import")),
  );

  const getSnapshot = Effect.fn("FailoverSnapshotSync.getSnapshot")(function* (input: {
    readonly stateDir: string;
    readonly threadId: string;
  }) {
    const readEffect = Effect.gen(function* () {
      const pointerPath = path.join(
        input.stateDir,
        "failover-snapshots",
        `${sanitizeFailoverThreadId(input.threadId)}.json`,
      );
      const snapshot = yield* decodeFailoverThreadSnapshotJson(
        yield* fileSystem.readFileString(pointerPath),
      );
      if (
        snapshot.threadId !== input.threadId ||
        snapshot.checkpointRef !== checkpointRefForThreadId(snapshot.threadId) ||
        snapshot.snapshotHash !== hashSnapshotContent(snapshot) ||
        NodeBuffer.Buffer.byteLength(yield* encodeMessagesJson(snapshot.messages)) >
          MAX_FAILOVER_SNAPSHOT_MESSAGE_BYTES
      ) {
        return yield* new FailoverSnapshotSyncError({
          operation: "read",
          cause: new Error("Invalid failover snapshot pointer."),
        });
      }
      return snapshot;
    });
    return yield* readEffect.pipe(Effect.mapError(toSyncError("read")));
  });

  const restoreWorktree = Effect.fn("FailoverSnapshotSync.restoreWorktree")(
    function* (input: {
      readonly targetRepoPath: string;
      readonly threadId: string;
      readonly generation: number;
    }) {
      const restoreEffect = Effect.gen(function* () {
        if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
          return yield* new FailoverSnapshotSyncError({
            operation: "restore",
            cause: new Error("Invalid failover generation."),
          });
        }
        const checkpointRef = checkpointRefForThreadId(input.threadId);
        const worktreePath = path.resolve(
          input.targetRepoPath,
          "..",
          ".t3-failover-worktrees",
          NodeCrypto.createHash("sha256")
            .update(path.resolve(input.targetRepoPath))
            .digest("hex")
            .slice(0, 16),
          sanitizeFailoverThreadId(input.threadId),
          String(input.generation),
        );
        if (yield* fileSystem.exists(worktreePath)) {
          const existingHead = (yield* runGit("checkRestoredWorktree", worktreePath, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          const expectedHead = (yield* runGit("resolveCheckpointRef", input.targetRepoPath, [
            "rev-parse",
            checkpointRef,
          ])).stdout.trim();
          if (existingHead !== expectedHead) {
            return yield* new FailoverSnapshotSyncError({
              operation: "restore",
              cause: new Error("Existing failover worktree has a different HEAD."),
            });
          }
          return worktreePath;
        }

        yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
        yield* runGit("restoreWorktree", input.targetRepoPath, [
          "worktree",
          "add",
          "--detach",
          worktreePath,
          checkpointRef,
        ]);
        return worktreePath;
      });
      return yield* restoreEffect;
    },
    Effect.mapError(toSyncError("restore")),
  );

  return FailoverSnapshotSync.of({
    exportSnapshot,
    importSnapshot,
    getSnapshot,
    restoreWorktree,
    restoreStandbyWorktree: restoreWorktree,
  });
});

export const layer = Layer.effect(FailoverSnapshotSync, make);
