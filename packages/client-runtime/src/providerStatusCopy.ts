import type { ServerProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function getCopilotProviderAuthGuidance(
  provider: Pick<ServerProvider, "driver" | "auth">,
  resolve: MFunctionType = mFallback,
): string | undefined {
  if (provider.driver !== "copilot" || provider.auth.status !== "unauthenticated") return undefined;
  return resolve(
    msg(
      "Sign in to GitHub Copilot CLI on the T3 hosting environment, then refresh provider status. VS Code sign-in is separate and isn't reused.",
    ),
  );
}
