import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupWelcomeAgents,
  resolveWelcomeVendorCliInstallDriver,
  welcomeAgentState,
  welcomeGuidesInstance,
} from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: overrides.instanceId ?? ProviderInstanceId.make(name.toLowerCase()),
    driver: overrides.driver ?? ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, Antigravity, and GitHub Copilot first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("GitHub Copilot", "copilot", {
          instanceId: ProviderInstanceId.make("copilot"),
          enabled: false,
          status: "disabled",
        }),
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity", "GitHub Copilot"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });

  it("prefers an enabled ACP GitHub Copilot instance over built-in copilot for the first-class slot", () => {
    const builtIn = provider("GitHub Copilot (SDK)", {
      instanceId: ProviderInstanceId.make("copilot"),
      driver: ProviderDriverKind.make("copilot"),
      enabled: false,
      status: "disabled",
    });
    const acpWork = provider("GitHub Copilot (Work)", {
      instanceId: ProviderInstanceId.make("acpRegistry_work_copilot"),
      driver: ProviderDriverKind.make("acpRegistry"),
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
    });
    const settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> = {
      providerInstances: {
        [acpWork.instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { source: "registry", agentId: "github-copilot-cli" },
        },
      },
      projectSettingsOverrides: {},
    };

    const groups = groupWelcomeAgents([builtIn, acpWork], settings, nameOf, allowAll);

    expect(groups.firstClass.map((entry) => entry.instanceId)).toEqual([acpWork.instanceId]);
    expect(groups.available.map((entry) => entry.instanceId)).toEqual([builtIn.instanceId]);
    expect(welcomeAgentState(acpWork, settings)).toBe("attention");
    expect(welcomeGuidesInstance([builtIn, acpWork], acpWork.instanceId, settings)).toBe(true);
    expect(welcomeGuidesInstance([builtIn, acpWork], builtIn.instanceId, settings)).toBe(false);
    expect(resolveWelcomeVendorCliInstallDriver(acpWork, settings)).toBe("copilot");
  });

  it("falls back to built-in copilot when an ACP GitHub Copilot instance is disabled", () => {
    const builtIn = provider("GitHub Copilot", {
      instanceId: ProviderInstanceId.make("copilot"),
      driver: ProviderDriverKind.make("copilot"),
      enabled: false,
      status: "disabled",
    });
    const acpDisabled = provider("GitHub Copilot (ACP)", {
      instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: false,
      status: "disabled",
    });

    const groups = groupWelcomeAgents([acpDisabled, builtIn], undefined, nameOf, allowAll);

    expect(groups.firstClass.map((entry) => entry.instanceId)).toEqual([builtIn.instanceId]);
    expect(resolveWelcomeVendorCliInstallDriver(acpDisabled)).toBe("copilot");
  });
});
