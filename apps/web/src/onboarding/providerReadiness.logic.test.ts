import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getOnboardingProviderState,
  resolveOnboardingProviderLoginCommand,
} from "./providerReadiness.logic";

const readyCodex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getOnboardingProviderState", () => {
  it("treats authenticated providers as ready only when their provider status is ready", () => {
    expect(getOnboardingProviderState({ ...readyCodex, auth: { status: "authenticated" } })).toBe(
      "ready",
    );
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "error",
      }),
    ).toBe("attention");
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "warning",
      }),
    ).toBe("attention");
  });

  it("offers sign-in only when the server reports an authentication failure", () => {
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ).toBe("signIn");
    expect(getOnboardingProviderState({ ...readyCodex, status: "error" })).toBe("attention");
    expect(getOnboardingProviderState({ ...readyCodex, status: "warning" })).toBe("attention");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingProviderState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingProviderLoginCommand", () => {
  it("quotes a Codex path with spaces for PowerShell", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {
                binaryPath: "C:\\Program Files\\Codex & Tools\\codex.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\Codex & Tools\\codex.exe' login");
  });

  it("resolves copilot login for built-in and ACP GitHub Copilot instances", () => {
    const builtInCopilot: ServerProvider = {
      ...readyCodex,
      instanceId: ProviderInstanceId.make("copilot"),
      driver: ProviderDriverKind.make("copilot"),
    };
    expect(
      resolveOnboardingProviderLoginCommand(builtInCopilot, DEFAULT_SERVER_SETTINGS, "darwin"),
    ).toBe("copilot login");

    const acpCopilotId = ProviderInstanceId.make("acpRegistry_work_copilot");
    const acpCopilot: ServerProvider = {
      ...readyCodex,
      instanceId: acpCopilotId,
      driver: ProviderDriverKind.make("acpRegistry"),
    };
    expect(
      resolveOnboardingProviderLoginCommand(
        acpCopilot,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [acpCopilotId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { source: "registry", agentId: "github-copilot-cli" },
            },
          },
        },
        "linux",
      ),
    ).toBe("copilot login");

    expect(
      resolveOnboardingProviderLoginCommand(
        {
          ...readyCodex,
          instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
          driver: ProviderDriverKind.make("acpRegistry"),
        },
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("acpRegistry_github_copilot")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: {
                source: "local",
                commandPath: "C:\\Program Files\\GitHub Copilot\\copilot.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\GitHub Copilot\\copilot.exe' login");
  });
});
