import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  canSwitchDesktopProfile,
  otherDesktopProfile,
  switchDesktopProfile,
} from "./desktopProfile";

describe("desktop profile helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only offers switching when the desktop bridge exposes switchProfile", () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    expect(canSwitchDesktopProfile()).toBe(false);

    vi.stubGlobal("window", { desktopBridge: { switchProfile: vi.fn() } });
    expect(canSwitchDesktopProfile()).toBe(true);
  });

  it("returns the opposite profile", () => {
    expect(otherDesktopProfile("personal")).toBe("work");
    expect(otherDesktopProfile("work")).toBe("personal");
  });

  it("reports whether the desktop switched profiles", async () => {
    const switchProfile = vi.fn(async (profile: "personal" | "work") => ({
      switched: true,
      profile,
    }));
    vi.stubGlobal("window", { desktopBridge: { switchProfile } });

    await expect(switchDesktopProfile("work")).resolves.toBe(true);
    expect(switchProfile).toHaveBeenCalledWith("work");
  });
});
