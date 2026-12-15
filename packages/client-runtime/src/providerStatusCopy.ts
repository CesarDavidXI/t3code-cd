import type { ServerProvider } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function getCopilotProviderAuthGuidance(
  provider: Pick<ServerProvider, "driver" | "auth">,
  resolve: M = mSource,
): string | undefined {
  if (provider.driver !== "copilot" || provider.auth.status !== "unauthenticated") return undefined;
  return resolve(
    msg(
      "Sign in to GitHub Copilot CLI on the T3 hosting environment, then refresh provider status. VS Code sign-in is separate and isn't reused.",
    ),
  );
}
