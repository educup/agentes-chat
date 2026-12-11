import { Stack, useIsFocused } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { KeyboardAwareScrollView, KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { type SharedValue, useAnimatedReaction } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { Text } from "@/ui";
import { CoverBarBackdrop, useCoverScroll } from "@/ui/cover";
import { NavBarScrim } from "@/ui/navigation";
import { ToastKeyboardLift } from "@/ui/Toast";
import { useColors } from "../shared/hooks";
import { BottomBar, PushedHeader } from "../shared/parts";

const ANDROID = Platform.OS === "android";
/** The bar's height on iOS (Android's is the navigator's), and the cover under it (the scene at its foot). */
const BAR_HEIGHT = 44;
export const COVER_SCENE = 150;
/** The back arrow over the night, in both themes (the clock over it is white too). */
const NIGHT_INK = "#ffffff";
/** How far the title scrolls past the cover's foot before the bar takes it as its own. */
const TITLE_UNDER_BAR = 70;
/** Between a focused field and the keyboard (or the action over it) when the page scrolls it into view. */
const FIELD_CLEARANCE = 24;

/**
 * A step under a night cover (Conectar uma IA's first page, an agent's own sign-in and its API key): the scene edge to
 * edge and up behind the clear bar (`scene`, given the scroll and its whole height), then the step's title, big, with
 * a small line over it (`over`: where a flow stands) and one under it (`line`: for whom, where), then the page. The
 * bar takes the title once it has scrolled under it; over the night the clock reads in white, and on Android the back
 * arrow too until the bar's band comes over the night. `fields`: the page has a field, scrolled clear of the keyboard
 * on both systems. `foot`: the step's one action, pinned at the screen's foot over the keyboard.
 */
export function CoverStep({
  scene,
  over,
  title,
  line,
  fields = false,
  foot,
  children,
}: {
  scene: (y: SharedValue<number>, height: number) => ReactNode;
  over?: string | null;
  title: string;
  line?: string | null;
  fields?: boolean;
  foot?: ReactNode;
  children: ReactNode;
}) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  // Where the bar ends: on Android the navigator's own (Material 3's 64-point bar under the status bar), on iOS its 44.
  const headerHeight = useHeaderHeight();
  const barBottom = ANDROID ? headerHeight : insets.top + BAR_HEIGHT;
  // The bar's title once the title under the cover has gone under it (set when the scroll crosses that line, never
  // per frame).
  const { y, onScroll } = useCoverScroll();
  const [titled, setTitled] = useState(false);
  useAnimatedReaction(
    () => y.value > COVER_SCENE + TITLE_UNDER_BAR,
    (now, before) => {
      if (now !== before) scheduleOnRN(setTitled, now);
    },
  );
  // Android: whether the bar still stands over the night, its band (`CoverBarBackdrop`) less than half in.
  const [overNight, setOverNight] = useState(true);
  useAnimatedReaction(
    () => y.value < COVER_SCENE,
    (now, before) => {
      if (now !== before) scheduleOnRN(setOverNight, now);
    },
  );
  const focused = useIsFocused();
  const tint = useMemo(() => ({ headerTintColor: overNight ? NIGHT_INK : c.ink }), [overNight, c.ink]);
  // The action rides over the keyboard: what of it stays over the keyboard is kept clear of a focused field.
  const [footHeight, setFootHeight] = useState(0);
  const behind = insets.bottom;
  const room = foot ? Math.max(0, footHeight - insets.bottom) : 0;
  const content = (
    <>
      {scene(y, barBottom + COVER_SCENE)}
      <View style={styles.body}>
        <View style={styles.intro}>
          {over ? (
            <Text variant="footnote" tone="muted">
              {over}
            </Text>
          ) : null}
          <Text variant="display2" accessibilityRole="header">
            {title}
          </Text>
          {line ? (
            <Text variant="subhead" tone="muted">
              {line}
            </Text>
          ) : null}
        </View>
        {children}
      </View>
    </>
  );
  const padding = { paddingBottom: (foot ? 0 : insets.bottom) + 32 };
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      {fields ? (
        <KeyboardAwareScrollView
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          bottomOffset={room + FIELD_CLEARANCE}
          contentContainerStyle={padding}
        >
          {content}
        </KeyboardAwareScrollView>
      ) : (
        <Animated.ScrollView
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={padding}
        >
          {content}
        </Animated.ScrollView>
      )}
      {/* What the clear bar becomes once the cover is under it (the system draws it on iOS 26). */}
      <CoverBarBackdrop y={y} from={COVER_SCENE - 30} to={COVER_SCENE + 30} height={barBottom} />
      {foot ? (
        <KeyboardStickyView offset={{ opened: behind }} onLayout={(e) => setFootHeight(e.nativeEvent.layout.height)}>
          {/* Android: the snackbar keeps over the action as it rises. */}
          <ToastKeyboardLift lift={behind}>
            <BottomBar bottom={insets.bottom} ridesKeyboard>
              {foot}
            </BottomBar>
          </ToastKeyboardLift>
        </KeyboardStickyView>
      ) : (
        <NavBarScrim color={c.grouped} />
      )}
      {focused && (ANDROID ? overNight : !titled) ? <StatusBar style="light" /> : null}
      {/* The system's bar, clear over the cover: no title while the title shows under it. */}
      <PushedHeader title={titled ? title : ""} plate solid={false} />
      {ANDROID ? <Stack.Screen options={tint} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 16, paddingTop: 4 },
  // The step's words under the cover, in the lists' text column, 24 clear of what follows.
  intro: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24, gap: 8 },
});
