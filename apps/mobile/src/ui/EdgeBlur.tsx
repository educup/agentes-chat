import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { EDGE_STRIPS, type Edge, edgeWash } from "./edge-blur";
import { withAlpha } from "./palette";
import { useTheme } from "./theme";

/**
 * The soft edges' blur: iOS only. The one switch for it: off, a conversation keeps only the wash under the bar, and the
 * field's box its own ground.
 */
export const EDGE_BLUR = Platform.OS === "ios";

const percent = (share: number) => `${share * 100}%` as const;

/**
 * Each strip's place in a band at either edge, from the far end to the edge, so where two strips overlap the stronger
 * one is drawn over the fainter.
 */
const stripsAt = (edge: Edge) =>
  [...EDGE_STRIPS].reverse().map((s) => ({
    key: s.near,
    intensity: s.intensity,
    style: {
      position: "absolute" as const,
      left: 0,
      right: 0,
      ...(edge === "top" ? { top: percent(s.near) } : { bottom: percent(s.near) }),
      height: percent(s.far - s.near),
    },
  }));
const STRIPS = { top: stripsAt("top"), bottom: stripsAt("bottom") };

/** `AccessibilityInfo.isReduceTransparencyEnabled` (iOS), kept up to date. */
function useReducedTransparency(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let alive = true;
    AccessibilityInfo.isReduceTransparencyEnabled()
      .then((v) => {
        if (alive) setReduced(v);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setReduced);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

/**
 * Where a conversation goes under the floating bar or the field (`edge`): it blurs more and more toward the screen's
 * edge (`EDGE_STRIPS`) under a wash of the page's `color` (`edgeWash`), as the system's soft edge does under its own
 * bars, so a message passing there dissolves instead of being cut by a ruler. Sized and placed by `style`; never in
 * the way of a touch. `wash: false` over a background, whose own band (`WallpaperBand`) is the wash. The wash alone on
 * Android, where blur is slow and weak, and with Reduce Transparency, where each strip would turn into a band of its
 * own.
 */
export function EdgeBlur({
  edge,
  color,
  hold,
  wash = true,
  style,
}: {
  edge: Edge;
  color: string;
  /** How far from the edge the wash stays strong, as a share of the band (`edgeWash`). */
  hold: number;
  wash?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const { scheme } = useTheme();
  const reduced = useReducedTransparency();
  const blur = EDGE_BLUR && !reduced;
  const { alphas, locations } = edgeWash(edge, hold);
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.band, style]}
    >
      {blur
        ? STRIPS[edge].map((strip) => (
            <BlurView
              key={strip.key}
              intensity={strip.intensity}
              tint={scheme === "dark" ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight"}
              style={strip.style}
            />
          ))
        : null}
      {wash ? (
        <LinearGradient
          colors={[withAlpha(color, alphas[0]), withAlpha(color, alphas[1]), withAlpha(color, alphas[2])]}
          locations={locations}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  band: { position: "absolute", left: 0, right: 0, overflow: "hidden" },
});
