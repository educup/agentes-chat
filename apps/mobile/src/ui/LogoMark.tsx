import type { SkyPair } from "@agenteschat/ui/agent/engine";
import { Image } from "react-native";

export function LogoMark({ size }: { size: number; sky?: SkyPair }) {
  return (
    <Image
      source={require("../../assets/images/splash-icon.png")}
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}
