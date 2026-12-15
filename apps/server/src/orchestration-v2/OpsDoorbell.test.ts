import { assert, it } from "@effect/vitest";

import { buildDoorbellBody, firstStatusLine } from "./OpsDoorbell.ts";

it("takes the first STATUS line", () => {
  assert.strictEqual(firstStatusLine("hello\nSTATUS: done\nSTATUS: later"), "STATUS: done");
  assert.strictEqual(firstStatusLine("no marker"), "");
});

it("builds a body under 300 characters", () => {
  assert.strictEqual(
    buildDoorbellBody({
      title: "Ops submanager 1",
      status: "completed",
      assistantText: "STATUS: ok",
    }),
    "Ops submanager 1 completed STATUS: ok",
  );
  const long = buildDoorbellBody({
    title: "Ops submanager",
    status: "failed",
    assistantText: `STATUS ${"x".repeat(500)}`,
  });
  assert.strictEqual(long.length, 300);
});
