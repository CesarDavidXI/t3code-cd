import { DESKTOP_PROFILE_IDS, type DesktopProfileId } from "@t3tools/contracts";

export function canSwitchDesktopProfile(): boolean {
  return typeof window !== "undefined" && typeof window.desktopBridge?.switchProfile === "function";
}

export function otherDesktopProfile(profile: DesktopProfileId): DesktopProfileId {
  return DESKTOP_PROFILE_IDS.find((id) => id !== profile) ?? profile;
}

export async function switchDesktopProfile(profile: DesktopProfileId): Promise<boolean> {
  const switchProfile = window.desktopBridge?.switchProfile;
  if (!switchProfile) return false;
  const result = await switchProfile(profile);
  return result.switched;
}
