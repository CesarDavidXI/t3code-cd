import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { CopilotSettings } from "./settings.ts";

export const copilotClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("copilot"),
  label: "GitHub Copilot",
  settingsSchema: CopilotSettings,
});
