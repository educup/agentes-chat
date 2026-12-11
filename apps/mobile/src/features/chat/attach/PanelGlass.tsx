import { BlurView } from "expo-blur";
import { GlassView } from "expo-glass-effect";
import { type ReactNode, useEffect, useState } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, {
  type AnimatedStyle,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { PressScale } from "@/ui";
import { liquidHere } from "@/ui/Glass";
import { useTheme } from "@/ui/theme";
import { PANEL } from "./geometry";
import { GLASS_S } from "./useAttachPanel";

const AnimatedGlass = Animated.createAnimatedComponent(GlassView);

/**
 * The attachment panel's material and its controls': the system's Liquid Glass on iOS 26 and later, brought in and out
 * by its own transition (`glassEffectStyle`) and never by an opacity, under which it draws nothing at all; the first
 * frame is always none, so it has somewhere to come from. Before iOS 26 the blur the app's bars wear, faded. It takes
 * the touches that land on it, so a tap on the panel between its rows never reaches what closes it.
 */
export function PanelGlass({ on, style }: { on: boolean; style?: StyleProp<AnimatedStyle<ViewStyle>> }) {
  const { colors, scheme } = useTheme();
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(on), [on]);
  const faded = useSharedValue(0);
  useEffect(() => {
    if (!liquidHere) faded.set(withTiming(on ? 1 : 0, { duration: GLASS_S * 1000 }));
  }, [faded, on]);
  const fade = useAnimatedStyle(() => ({ opacity: faded.get() }));
  if (liquidHere)
    return (
      <AnimatedGlass
        glassEffectStyle={{ style: shown ? "regular" : "none", animate: true, animationDuration: GLASS_S }}
        isInteractive={false}
        colorScheme={scheme}
        style={[styles.shape, style]}
      />
    );
  return (
    <Animated.View style={[styles.shape, styles.clip, style, fade]}>
      <BlurView
        intensity={60}
        tint={scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
        style={StyleSheet.absoluteFill}
      />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.glass }]} />
    </Animated.View>
  );
}

/**
 * A control over the sheet (back, the camera's ⋯ and options, the photos' pill): its own glass, which goes with the
 * sheet (`on`), and a glyph that fades with the sheet's contents (`shown`). The press is the kit's scale, as the
 * composer's "+": the glass under it doesn't answer a touch itself.
 */
export function GlassButton({
  on,
  shown,
  label,
  onPress,
  width = PANEL.control,
  height = PANEL.control,
  expanded,
  children,
}: {
  on: boolean;
  shown: SharedValue<number>;
  label: string;
  onPress: () => void;
  width?: number;
  height?: number;
  expanded?: boolean;
  children: ReactNode;
}) {
  const glyph = useAnimatedStyle(() => ({ opacity: shown.get() }));
  return (
    <PressScale
      to={0.92}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      {...(expanded !== undefined ? { accessibilityState: { expanded } } : {})}
      style={{ width, height }}
    >
      <PanelGlass on={on} style={[StyleSheet.absoluteFill, { borderRadius: height / 2 }]} />
      <Animated.View pointerEvents="none" style={[styles.center, glyph]}>
        {children}
      </Animated.View>
    </PressScale>
  );
}

const styles = StyleSheet.create({
  shape: { borderCurve: "continuous" },
  clip: { overflow: "hidden" },
  center: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
});
