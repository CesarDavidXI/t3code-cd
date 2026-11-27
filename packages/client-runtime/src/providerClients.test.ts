import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import { getProviderClient } from "./providerClients.ts";

describe("Copilot provider client registration", () => {
  it("exposes the label and settings schema through the shared client catalog", () => {
    const client = getProviderClient(ProviderDriverKind.make("copilot"));

    expect(client?.label).toBe("GitHub Copilot");
    expect(client?.settingsSchema.fields).toHaveProperty("enabled");
  });
});
