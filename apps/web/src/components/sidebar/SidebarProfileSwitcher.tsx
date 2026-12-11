import { BriefcaseIcon, UserIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";
import type { DesktopProfileId } from "@t3tools/contracts";

import { APP_PROFILE } from "../../branding";
import { canSwitchDesktopProfile, switchDesktopProfile } from "../../desktopProfile";
import { Button } from "../ui/button";

export function SidebarProfileSwitcher() {
  const gt = useGT();
  const [switchingTo, setSwitchingTo] = useState<DesktopProfileId | null>(null);
  if (!canSwitchDesktopProfile()) return null;

  const activeProfile = APP_PROFILE ?? "personal";
  const options = [
    { profile: "personal", label: gt("Personal"), icon: <UserIcon /> },
    { profile: "work", label: gt("Work"), icon: <BriefcaseIcon /> },
  ] as const;

  const handleSwitch = async (profile: DesktopProfileId) => {
    setSwitchingTo(profile);
    try {
      await switchDesktopProfile(profile);
    } finally {
      setSwitchingTo(null);
    }
  };

  return (
    <div className="flex gap-1 px-2 pb-1" role="group" aria-label={gt("Profile")}>
      {options.map((option) => {
        const isActive = option.profile === activeProfile;
        return (
          <Button
            aria-pressed={isActive}
            className="flex-1 justify-start"
            disabled={switchingTo !== null || isActive}
            key={option.profile}
            onClick={() => void handleSwitch(option.profile)}
            size="sm"
            variant={isActive ? "secondary" : "ghost"}
          >
            {option.icon}
            <span>{option.label}</span>
          </Button>
        );
      })}
    </div>
  );
}
