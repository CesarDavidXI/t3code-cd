import { describe, expect, it } from "vite-plus/test";

import {
  vendorCliBinary,
  vendorCliInstallCommand,
  vendorCliInstallDirectories,
} from "./vendorCliInstall.ts";

describe("vendorCliInstall", () => {
  it("provides the GitHub Copilot npm install command and binary across platforms", () => {
    expect(vendorCliBinary("copilot")).toBe("copilot");
    expect(vendorCliInstallCommand("copilot", "darwin")).toBe("npm install -g @github/copilot");
    expect(vendorCliInstallCommand("copilot", "linux")).toBe("npm install -g @github/copilot");
    expect(vendorCliInstallCommand("copilot", "windows")).toBe("npm install -g @github/copilot");
  });

  it("includes the Windows npm global bin directory using APPDATA or USERPROFILE", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
          APPDATA: "E:\\Roaming",
        },
      }),
    ).toContain("E:\\Roaming\\npm");

    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
        },
      }),
    ).toContain("C:\\Users\\ada\\AppData\\Roaming\\npm");
  });
});
