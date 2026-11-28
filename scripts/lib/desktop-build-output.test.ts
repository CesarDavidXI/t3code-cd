import { describe, expect, it } from "vite-plus/test";

import { resolveDesktopBuildOutput } from "./desktop-build-output.ts";

describe("resolveDesktopBuildOutput", () => {
  it("isolates build artifacts when an output root is provided", () => {
    expect(
      resolveDesktopBuildOutput("C:\\Dev\\t3code", "apps/web/dist", "C:\\Temp\\fork-build"),
    ).toBe("C:\\Temp\\fork-build\\apps\\web\\dist");
  });

  it("keeps the normal package-relative output when no root is provided", () => {
    expect(resolveDesktopBuildOutput("C:\\Dev\\t3code", "apps/web/dist")).toBe(
      "C:\\Dev\\t3code\\apps\\web\\dist",
    );
  });
});
