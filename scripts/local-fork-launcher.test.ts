// @effect-diagnostics nodeBuiltinImport:off
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const launcher = NodeURL.fileURLToPath(new URL("../fork/windows/launch.ps1", import.meta.url));

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "applies a ready fork build without losing the previous or legacy pending builds",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const native = NodePath.join(root, "native");
      const makeBuild = (name: string, value: string) => {
        const directory = NodePath.join(native, name);
        NodeFS.mkdirSync(directory, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(directory, "T3 Code (Nightly).exe"), value);
        return directory;
      };
      makeBuild("win-unpacked", "previous");
      const legacy = makeBuild("win-unpacked-quota-fix", "legacy");
      const candidate = makeBuild("win-unpacked-update-123456789abc", "new");
      NodeFS.writeFileSync(NodePath.join(candidate, ".local-fork-ready"), "");
      const run = () =>
        NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-File",
            NodePath.join(root, "launch.ps1"),
            "-ApplyOnly",
          ],
          { encoding: "utf8" },
        );
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(native, "win-unpacked", "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("new");
      expect(NodeFS.readFileSync(NodePath.join(legacy, "T3 Code (Nightly).exe"), "utf8")).toBe(
        "legacy",
      );
      const backup = NodeFS.readdirSync(native).find((name) =>
        name.startsWith("win-unpacked-previous-"),
      );
      expect(backup).toBeDefined();
      expect(
        NodeFS.readFileSync(NodePath.join(native, backup!, "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("previous");
      expect(run().status).toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(native, "win-unpacked", "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("new");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "refuses ambiguous ready updates without moving any build",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const native = NodePath.join(root, "native");
      for (const name of [
        "win-unpacked",
        "win-unpacked-update-aaaaaaaaaaaa",
        "win-unpacked-update-bbbbbbbbbbbb",
      ]) {
        const directory = NodePath.join(native, name);
        NodeFS.mkdirSync(directory, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(directory, "T3 Code (Nightly).exe"), name);
        if (name !== "win-unpacked")
          NodeFS.writeFileSync(NodePath.join(directory, ".local-fork-ready"), "");
      }
      const result = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-File", NodePath.join(root, "launch.ps1"), "-ApplyOnly"],
        { encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(native, "win-unpacked", "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("win-unpacked");
      expect(NodeFS.readdirSync(native)).toHaveLength(3);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "refuses a ready update with no executable",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const native = NodePath.join(root, "native");
      const current = NodePath.join(native, "win-unpacked");
      const candidate = NodePath.join(native, "win-unpacked-update-cccccccccccc");
      NodeFS.mkdirSync(current, { recursive: true });
      NodeFS.mkdirSync(candidate);
      NodeFS.writeFileSync(NodePath.join(current, "T3 Code (Nightly).exe"), "previous");
      NodeFS.writeFileSync(NodePath.join(candidate, ".local-fork-ready"), "");
      const result = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-File", NodePath.join(root, "launch.ps1"), "-ApplyOnly"],
        { encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(current, "T3 Code (Nightly).exe"), "utf8")).toBe(
        "previous",
      );
      expect(NodeFS.existsSync(candidate)).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "leaves an unmarked legacy update untouched",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const native = NodePath.join(root, "native");
      for (const [name, value] of [
        ["win-unpacked", "current"],
        ["win-unpacked-quota-fix", "legacy"],
      ] as const) {
        const directory = NodePath.join(native, name);
        NodeFS.mkdirSync(directory, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(directory, "T3 Code (Nightly).exe"), value);
      }
      const result = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-File", NodePath.join(root, "launch.ps1"), "-ApplyOnly"],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(native, "win-unpacked", "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("current");
      expect(
        NodeFS.readFileSync(
          NodePath.join(native, "win-unpacked-quota-fix", "T3 Code (Nightly).exe"),
          "utf8",
        ),
      ).toBe("legacy");
      expect(NodeFS.readdirSync(native)).toEqual(["win-unpacked", "win-unpacked-quota-fix"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "refuses activation while another launcher holds the installation lock",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const current = NodePath.join(root, "native", "win-unpacked");
      const candidate = NodePath.join(root, "native", "win-unpacked-update-dddddddddddd");
      NodeFS.mkdirSync(current, { recursive: true });
      NodeFS.mkdirSync(candidate);
      NodeFS.writeFileSync(NodePath.join(current, "T3 Code (Nightly).exe"), "previous");
      NodeFS.writeFileSync(NodePath.join(candidate, "T3 Code (Nightly).exe"), "new");
      NodeFS.writeFileSync(NodePath.join(candidate, ".local-fork-ready"), "");
      const script = `$lock = [System.IO.File]::Open('${NodePath.join(root, ".local-fork-launch.lock")}', 'OpenOrCreate', 'ReadWrite', 'None'); try { & powershell.exe -NoProfile -NonInteractive -File '${NodePath.join(root, "launch.ps1")}' -ApplyOnly; exit $LASTEXITCODE } finally { $lock.Dispose() }`;
      const result = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(current, "T3 Code (Nightly).exe"), "utf8")).toBe(
        "previous",
      );
      expect(NodeFS.existsSync(candidate)).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "restores the previous build after activation is interrupted",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-launch-"));
    try {
      NodeFS.copyFileSync(launcher, NodePath.join(root, "launch.ps1"));
      const native = NodePath.join(root, "native");
      const previousName = "win-unpacked-previous-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const previous = NodePath.join(native, previousName);
      NodeFS.mkdirSync(previous, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(previous, "T3 Code (Nightly).exe"), "previous");
      NodeFS.writeFileSync(
        NodePath.join(native, ".local-fork-activation-pending"),
        `${previousName}\n`,
      );
      const result = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-File", NodePath.join(root, "launch.ps1"), "-ApplyOnly"],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(native, "win-unpacked", "T3 Code (Nightly).exe"), "utf8"),
      ).toBe("previous");
      expect(NodeFS.existsSync(NodePath.join(native, ".local-fork-activation-pending"))).toBe(
        false,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
