// @effect-diagnostics nodeBuiltinImport:off -- Pre-ready startup reads and writes the active-profile file synchronously, before Effect services exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { DesktopProfileId } from "@t3tools/contracts";

export const DEFAULT_PROFILE = "personal" as const;
export const WORK_PROFILE = "work" as const;

export const WORK_PROFILE_TELEMETRY_ENV = {
  T3CODE_PROFILE: WORK_PROFILE,
  T3CODE_TELEMETRY_ENABLED: "false",
  DO_NOT_TRACK: "1",
  T3CODE_OTEL_SDK_DISABLED: "true",
  OTEL_SDK_DISABLED: "true",
} as const;

const DEFAULT_ACTIVE_PROFILE_FILE = "t3code-active-profile";

/** Lowercase `[a-z0-9-]`; the default profile maps to `undefined` so its paths stay unsuffixed. */
export function normalizeProfile(value: string | undefined): string | undefined {
  const profile = (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return profile === "" || profile === DEFAULT_PROFILE ? undefined : profile;
}

export function isWorkProfile(profile: string | undefined): boolean {
  return normalizeProfile(profile) === WORK_PROFILE;
}

export function toDesktopProfileId(profile: string | undefined): DesktopProfileId {
  return isWorkProfile(profile) ? WORK_PROFILE : DEFAULT_PROFILE;
}

export function formatProfileLabel(profile: DesktopProfileId): string {
  return profile === WORK_PROFILE ? "Work" : "Personal";
}

// Lives beside the profiles, not inside one, because Electron fixes userData before the app can read any profile.
const activeProfilePath = (appDataDirectory: string, fileName: string) =>
  NodePath.join(appDataDirectory, fileName);

export function readActiveProfile(
  appDataDirectory: string,
  fileName = DEFAULT_ACTIVE_PROFILE_FILE,
): string | undefined {
  try {
    return normalizeProfile(
      NodeFS.readFileSync(activeProfilePath(appDataDirectory, fileName), "utf8"),
    );
  } catch {
    return undefined;
  }
}

export function writeActiveProfile(
  appDataDirectory: string,
  profile: string | undefined,
  fileName = DEFAULT_ACTIVE_PROFILE_FILE,
): void {
  NodeFS.mkdirSync(appDataDirectory, { recursive: true });
  NodeFS.writeFileSync(
    activeProfilePath(appDataDirectory, fileName),
    normalizeProfile(profile) ?? DEFAULT_PROFILE,
    "utf8",
  );
}
