import {
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  type ExecutionEnvironmentPlatformOs,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;
const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
const COPILOT_ACP_AGENT_ID = "github-copilot-cli";
const COPILOT_ACP_INSTANCE_IDS = new Set<string>([
  "acpRegistry_github_copilot",
  COPILOT_ACP_AGENT_ID,
]);

type ProviderInstanceSettings = Pick<ServerSettings, "providerInstances">;

function readCopilotAcpCommandPath(config: unknown): string | null {
  if (typeof config !== "object" || config === null || !("commandPath" in config)) return null;
  const value = config.commandPath;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isCopilotAcpProvider(
  provider: ServerProvider,
  settings?: ProviderInstanceSettings | null,
): boolean {
  if (provider.driver !== ACP_REGISTRY_DRIVER) return false;
  const config = settings?.providerInstances[provider.instanceId]?.config;
  if (typeof config === "object" && config !== null) {
    if ("agentId" in config && config.agentId === COPILOT_ACP_AGENT_ID) return true;
    const commandPath = readCopilotAcpCommandPath(config);
    if (
      "source" in config &&
      config.source === "local" &&
      commandPath !== null &&
      /^copilot(\.exe|\.cmd)?$/i.test(commandPath.split(/[\\/]/).pop() ?? "")
    ) {
      return true;
    }
  }
  return COPILOT_ACP_INSTANCE_IDS.has(provider.instanceId);
}

function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replaceAll("'", "''")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed && provider.status === "warning" && provider.auth.status === "unknown")
    return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") return "ready";
  return "attention";
}

/** The terminal sign-in command for Claude Code, Codex, and GitHub Copilot; other agents have none. */
export function resolveOnboardingProviderLoginCommand(
  provider: ServerProvider,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  const instance = settings.providerInstances[provider.instanceId];

  if (provider.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "claude";
    return `${quoteProviderBinary(binaryPath, "claude", platform)} auth login`;
  }

  if (provider.driver === "codex") {
    const config = decodeCodexSettings(instance?.config ?? {});
    const binaryPath = Option.isSome(config) ? config.value.binaryPath : "codex";
    return `${quoteProviderBinary(binaryPath, "codex", platform)} login`;
  }

  if (provider.driver === "copilot" || isCopilotAcpProvider(provider, settings)) {
    const binaryPath = readCopilotAcpCommandPath(instance?.config) ?? "copilot";
    return `${quoteProviderBinary(binaryPath, "copilot", platform)} login`;
  }

  return null;
}
