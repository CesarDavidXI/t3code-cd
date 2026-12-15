import { assert, it } from "@effect/vitest";
import * as NodeVM from "node:vm";

import type { IslandFeedEntry } from "@t3tools/contracts";
import { islandRendererHtml } from "./islandRendererHtml.ts";

it("renders feed content safely and focuses its profile process", () => {
  const html = islandRendererHtml();
  const script = /<script>\s*([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.isString(script);
  if (script === undefined) throw new Error("Island renderer script is missing.");

  const elements: Record<string, { innerHTML: string; className?: string }> = {
    orb: { innerHTML: "", className: "" },
    chips: { innerHTML: "", className: "" },
    count: { innerHTML: "", className: "" },
    details: { innerHTML: "" },
    body: { innerHTML: "" },
    footer: { innerHTML: "" },
    pill: { innerHTML: "" },
  };
  const window: {
    updateIsland?: (feeds: ReadonlyArray<IslandFeedEntry>) => void;
  } = {};
  const context = {
    window,
    document: {
      getElementById(id: string) {
        const element = elements[id];
        if (element === undefined) throw new Error(`Unknown renderer element: ${id}`);
        return element;
      },
    },
  };
  NodeVM.runInNewContext(script, context);
  const updateIsland = window.updateIsland;
  assert.isFunction(updateIsland);
  if (updateIsland === undefined) throw new Error("Island renderer update handler is missing.");
  updateIsland([
    {
      sourceId: "c3-work",
      label: "Work",
      kind: "profile",
      updatedAt: "2099-12-31T23:59:59.000Z",
      pid: 4242,
      runningCount: 2,
      needsAttention: [
        {
          id: "thread-1",
          title: "<img src=x onerror=alert(1)>",
          kind: "approval",
        },
      ],
      quotas: [],
    },
  ]);

  const body = elements.body;
  if (body === undefined) throw new Error("Island renderer body container is missing.");
  assert.include(body.innerHTML, "&lt;img src=x onerror=alert(1)&gt;");
  assert.notInclude(body.innerHTML, "<img src=x");
  assert.include(body.innerHTML, "c3island://focus?pid=4242");
  assert.strictEqual(elements.count?.innerHTML, "!1");
});
