import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const OPS_DOORBELL_TITLE_PREFIX = "Ops submanager";
const BODY_LIMIT = 300;
const GH_TIMEOUT = "30 seconds";

export type OpsDoorbellStatus = "completed" | "failed" | "interrupted";

function isOpsDoorbellStatus(status: string): status is OpsDoorbellStatus {
  return status === "completed" || status === "failed" || status === "interrupted";
}

export function firstStatusLine(text: string): string {
  const match = /^\s*STATUS\b.*$/im.exec(text);
  return match ? match[0].trim() : "";
}

export function buildDoorbellBody(input: {
  readonly title: string;
  readonly status: OpsDoorbellStatus;
  readonly assistantText: string;
}): string {
  const body = [input.title, input.status, firstStatusLine(input.assistantText)]
    .filter((part) => part.length > 0)
    .join(" ")
    .replace(/\s+/g, " ");
  return body.length <= BODY_LIMIT ? body : `${body.slice(0, BODY_LIMIT - 1)}…`;
}

export class OpsDoorbell extends Context.Reference<{
  readonly notify: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly status: string;
  }) => Effect.Effect<void>;
}>("t3/orchestration-v2/OpsDoorbell", {
  defaultValue: () => ({ notify: () => Effect.void }),
}) {}

export const layer = Layer.effect(
  OpsDoorbell,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runner = yield* ProcessRunner.ProcessRunner;

    const notify = Effect.fn("OpsDoorbell.notify")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: string;
    }) {
      if (!isOpsDoorbellStatus(input.status)) return;
      const current = yield* settings.getSettings;
      if (!current.opsDoorbellEnabled) return;
      const source = yield* projections.getThreadRecords(input.threadId, ["messages"], {
        messageRoles: ["assistant"],
      });
      const title = source.thread.title;
      if (!title.startsWith(OPS_DOORBELL_TITLE_PREFIX)) return;
      const lastAssistant = source.messages.findLast(
        (message) => message.runId === input.runId && !message.streaming,
      );
      const body = buildDoorbellBody({
        title,
        status: input.status,
        assistantText: lastAssistant?.text ?? "",
      });
      const result = yield* runner.run({
        command: "gh",
        args: [
          "pr",
          "comment",
          String(current.opsDoorbellPullRequest),
          "--repo",
          "CesarDavidXI/manager",
          "--body",
          body,
        ],
        timeout: GH_TIMEOUT,
      });
      if (result.code !== 0) {
        yield* Effect.logWarning("ops doorbell: gh pr comment failed", {
          threadId: input.threadId,
          code: result.code,
          stderr: result.stderr.slice(0, 500),
        });
      }
    });

    return {
      notify: Effect.fn("OpsDoorbell.notifySafe")((input) =>
        notify(input).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("ops doorbell: notification failed", { cause }),
          ),
        ),
      ),
    };
  }),
).pipe(Layer.provide(ProcessRunner.layer));
