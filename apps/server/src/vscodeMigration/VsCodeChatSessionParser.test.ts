import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  discoverVsCodeChatSessions,
  parseVsCodeChatSessionContent,
  parseVsCodeFileUri,
  replayVsCodeChatSessionJsonl,
} from "./VsCodeChatSessionParser.ts";

describe("VsCodeChatSessionParser", () => {
  it("decodes Windows and POSIX file:// URIs", () => {
    expect(parseVsCodeFileUri("file:///c%3A/Dev/projects/c3code")).toBe(
      "C:\\Dev\\projects\\c3code",
    );
    expect(parseVsCodeFileUri("file:///Users/alice/repos/t3code")).toBe(
      "/Users/alice/repos/t3code",
    );
    expect(parseVsCodeFileUri("https://example.com/repo")).toBeUndefined();
  });

  it("replays kind 0/1/2 JSONL patch ops and ignores malformed or prototype-polluting lines", () => {
    const jsonl = [
      JSON.stringify({
        kind: 0,
        v: { sessionId: "s-1", creationDate: 1700000000000, requests: [] },
      }),
      "not-valid-json",
      JSON.stringify({ kind: 1, k: ["__proto__", "polluted"], v: true }),
      JSON.stringify({ kind: 1, k: ["customTitle"], v: "Fix build" }),
      JSON.stringify({
        kind: 2,
        k: ["requests"],
        v: [{ message: { text: "First prompt" }, response: [{ value: "Draft" }] }],
      }),
      JSON.stringify({
        kind: 2,
        k: ["requests", 0, "response"],
        i: 0,
        v: [{ kind: "thinking", value: "internal chain" }, { value: "Final answer." }],
      }),
    ].join("\n");

    const state = replayVsCodeChatSessionJsonl(jsonl);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(state.customTitle).toBe("Fix build");

    const parsed = parseVsCodeChatSessionContent({
      text: jsonl,
      sourcePath: "/tmp/s-1.jsonl",
      fallbackSessionId: "fallback",
      fallbackTimestampIso: "2026-01-01T00:00:00.000Z",
    });
    expect(parsed.sessionId).toBe("s-1");
    expect(parsed.title).toBe("Fix build");
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.text).toBe("First prompt");
    expect(parsed.messages[1]?.role).toBe("assistant");
    expect(parsed.messages[1]?.text).toBe("Final answer.");
  });

  it("falls back to truncated first user message when customTitle is absent", () => {
    const longPrompt = "A".repeat(120);
    const jsonl = JSON.stringify({
      kind: 0,
      v: {
        sessionId: "s-2",
        requests: [{ message: { text: longPrompt }, response: [{ value: "ok" }] }],
      },
    });
    const parsed = parseVsCodeChatSessionContent({
      text: jsonl,
      sourcePath: "/tmp/s-2.jsonl",
      fallbackSessionId: "s-2",
      fallbackTimestampIso: "2026-01-01T00:00:00.000Z",
    });
    expect(parsed.title.length).toBeLessThanOrEqual(80);
    expect(parsed.title.endsWith("…")).toBe(true);
  });

  it.effect("discovers workspaceStorage and emptyWindowChatSessions sorted newest-first", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "vscode-chat-parser-" });

      const wsDir = path.join(tmp, "workspaceStorage", "abc123");
      yield* fs.makeDirectory(path.join(wsDir, "chatSessions"), { recursive: true });
      yield* fs.writeFileString(
        path.join(wsDir, "workspace.json"),
        JSON.stringify({ folder: "file:///Users/dev/my-repo" }),
      );
      yield* fs.writeFileString(
        path.join(wsDir, "chatSessions", "older.jsonl"),
        JSON.stringify({
          kind: 0,
          v: {
            sessionId: "sess-older",
            creationDate: 1700000000000,
            requests: [
              { timestamp: 1700000001000, message: { text: "Older" }, response: [{ value: "Hi" }] },
            ],
          },
        }),
      );

      const emptyDir = path.join(tmp, "globalStorage", "emptyWindowChatSessions");
      yield* fs.makeDirectory(emptyDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(emptyDir, "newer.jsonl"),
        JSON.stringify({
          kind: 0,
          v: {
            sessionId: "sess-newer",
            creationDate: 1710000000000,
            requests: [
              { timestamp: 1710000001000, message: { text: "Newer" }, response: [{ value: "Yo" }] },
            ],
          },
        }),
      );

      const sessions = yield* discoverVsCodeChatSessions(tmp);
      expect(sessions.map((s) => s.sessionId)).toEqual(["sess-newer", "sess-older"]);
      expect(sessions[0]?.workspacePath).toBeUndefined();
      expect(sessions[1]?.workspacePath).toBe("/Users/dev/my-repo");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
