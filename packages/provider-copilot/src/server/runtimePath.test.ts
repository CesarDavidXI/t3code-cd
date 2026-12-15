// oxlint-disable effecttsgo/node-builtin-import -- Paths must match the helper's platform separator.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { resolveUnpackedCopilotRuntime } from "./runtimePath.ts";

const pkg = (...parts: string[]) =>
  NodePath.join("C:", "app", ...parts, "@microsoft", "copilot-sdk-win32-x64", "package.json");

describe("resolveUnpackedCopilotRuntime", () => {
  it("maps a package inside server.asar to the unpacked runtime", () => {
    const runtime = resolveUnpackedCopilotRuntime({
      platform: "win32",
      arch: "x64",
      resolvePackageJson: () => pkg("server.asar", "node_modules"),
      fileExists: (file) => file.includes("server.asar.unpacked") && file.endsWith("runtime.node"),
    });
    assert.strictEqual(
      runtime,
      NodePath.join(
        NodePath.dirname(pkg("server.asar.unpacked", "node_modules")),
        "prebuilds",
        "win32-x64",
        "copilot-runtime.exe",
      ),
    );
  });

  it("leaves non-asar installs and missing runtimes alone", () => {
    const host = { platform: "win32", arch: "x64" } as const;
    assert.isUndefined(
      resolveUnpackedCopilotRuntime({
        ...host,
        resolvePackageJson: () => pkg("node_modules"),
        fileExists: () => true,
      }),
    );
    assert.isUndefined(
      resolveUnpackedCopilotRuntime({
        ...host,
        resolvePackageJson: () => pkg("server.asar", "node_modules"),
        fileExists: () => false,
      }),
    );
    assert.isUndefined(
      resolveUnpackedCopilotRuntime({
        ...host,
        resolvePackageJson: () => {
          throw new Error("not installed");
        },
        fileExists: () => true,
      }),
    );
  });
});
