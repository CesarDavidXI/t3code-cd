import { T } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "./AppText";

export function WorkProfileBadge() {
  return (
    <View className="shrink-0 rounded-md border border-input-border bg-input px-1.5 py-0.5">
      <AppText className="text-[10px] font-semibold leading-3 text-foreground-muted">
        <T>Work</T>
      </AppText>
    </View>
  );
}
