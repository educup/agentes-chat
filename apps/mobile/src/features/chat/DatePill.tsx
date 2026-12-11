import { dayLabel } from "@agenteschat/client/lib/format";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle } from "react-native-reanimated";
import { Text, useFoldRoom, useTheme } from "@/ui";

/**
 * Android draws no ring around a raised surface (`appShadows`), and in its dark theme the raised tone is the bubbles' own:
 * over a bubble the day had no plate, its word over the message's words. There it is Material 3's outlined plate, a step
 * above the bubbles (`raised2`) inside a 1 dp outline in the outline's tone (`lineStrong`): the hairline's tone
 * (`line2`) still read as part of the bubble under it.
 */
const OUTLINED = Platform.OS === "android";

/** How long the floating date stays once the list stops (as the web's `DATE_PILL_IDLE_MS`). */
export const DATE_PILL_IDLE_MS = 1200;

/**
 * The day of the messages at the top of the list, floating at its top centre while the person scrolls, so a long
 * scroll always says when it is: "Hoje", "Ontem", a weekday this week, else a date in the person's locale. `shown`
 * fades it; the day lines in the list say it to screen readers. A conversation shown over the whole window folded like
 * a book has it in the middle of the half past the fold, out of the curve (ADR 0212); in a pane it stays put.
 */
export function DatePill({ day, shown, top }: { day: string | null; shown: SharedValue<number>; top: number }) {
  const { t, i18n } = useTranslation();
  const { colors, shadows } = useTheme();
  const style = useAnimatedStyle(() => ({ opacity: shown.value }));
  const room = useFoldRoom();
  if (!day) return null;
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.dock, { top }, room && { left: room.left, right: room.right }, style]}
    >
      <View
        style={[
          styles.pill,
          { backgroundColor: colors.raised, borderColor: colors.line2, boxShadow: shadows.e1 },
          OUTLINED && [styles.outlined, { backgroundColor: colors.raised2, borderColor: colors.lineStrong }],
        ]}
      >
        <Text variant="footnote" tone="muted" style={styles.text}>
          {dayLabel(t, i18n.language || "en", day)}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  dock: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  pill: { paddingHorizontal: 12, paddingVertical: 4, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  outlined: { borderWidth: 1 },
  text: { fontWeight: "600" },
});
