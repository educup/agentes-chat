import { brand } from "@agenteschat/i18n/brand";
import { Canvas, Path, usePathValue } from "@shopify/react-native-skia";
import { BlurView } from "expo-blur";
import { useNetworkState } from "expo-network";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { markFirstFrame } from "@/lib/perf";
import { withAlpha } from "@/ui/palette";
import { Text } from "@/ui/Text";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { markRevealed } from "./launched";
import { agentAt, FOUND_TOTAL, glassAt, jumpAt, LAUNCH, NATIVE_IMAGE, SHARDS, shardAt, waitLine } from "./logic";

/** The agent's canvas: room around the body, as the native image has. */
const BOX = NATIVE_IMAGE;
const EASE_IN_OUT = Easing.bezier(0.77, 0, 0.175, 1);
/** The burst glass's two tones: a light pane and the sky's. */
const SHARD_TONES = ["#cfe6ff", "#78b4ff"] as const;
/** How much of the screen's own color the fogged glass carries over the app (with the blur on iOS; alone elsewhere). */
const FOG_BLURRED = 0.55;
const FOG_PLAIN = 0.86;

export interface LaunchSplashProps {
  /** The session and the organization are known: it may find you (once it has counted, `LAUNCH.counting`). */
  ready: boolean;
  /** Its first frame is up: the native launch image can go (they start the same). */
  onShown: () => void;
  /** It is gone. */
  onDone: () => void;
  /**
   * What it waits on when the person can act on it (a server that doesn't answer: the reason and its buttons). The
   * agent goes up and this comes in at the bottom; the splash still leaves once ready.
   */
  waiting?: ReactNode;
}

/**
 * Vilin starts over the native launch image, then breathes while the app loads behind fogged glass. On exit the
 * mascot hops and the glass bursts. A slow or offline server can show a message and actions. Reduced motion fades.
 */
export function LaunchSplash({ ready, onShown, onDone, waiting }: LaunchSplashProps) {
  const { t } = useTranslation();
  const { colors: c, scheme } = useTheme();
  const reduced = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const network = useNetworkState();
  const offline = network.isConnected === false || network.isInternetReachable === false;

  // Its own timers: the shortest count, from the moment it is in view (`onLayout`: until then the native image covers
  // it, and a launch whose JavaScript starts slowly played the whole game under that image), and when to say why it
  // waits.
  const [counted, setCounted] = useState(reduced);
  const [late, setLate] = useState(false);
  const count = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const why = setTimeout(() => setLate(true), LAUNCH.lineAfter * 1000);
    return () => {
      clearTimeout(why);
      if (count.current) clearTimeout(count.current);
    };
  }, []);
  // Once it finds you it goes, whatever happens next.
  const [found, setFound] = useState(false);
  if (ready && counted && !found) setFound(true);
  const asking = Boolean(waiting) && !found;
  const line = found || asking ? null : waitLine(late, offline);

  const exit = useSharedValue(0);
  const exiting = useSharedValue(0);
  // The screen's plain color over the glass at first (the native image's background), going as the glass fogs in.
  const plain = useSharedValue(reduced ? 0 : 1);
  const breath = useSharedValue(0);
  const shown = useSharedValue(1);
  // Waiting on the person: the agent up (0 → 1) and the panel in.
  const up = useSharedValue(0);
  const lineIn = useSharedValue(0);

  useEffect(() => {
    if (reduced) return;
    plain.set(withTiming(0, { duration: LAUNCH.fogIn * 1000 }));
    breath.set(withRepeat(withTiming(1, { duration: 700, easing: Easing.inOut(Easing.sin) }), -1, true));
  }, [reduced, plain, breath]);
  useEffect(() => {
    lineIn.set(withTiming(line ? 1 : 0, { duration: 300 }));
  }, [line, lineIn]);
  useEffect(() => {
    up.set(withTiming(asking ? 1 : 0, { duration: reduced ? 0 : 450, easing: EASE_IN_OUT }));
  }, [asking, reduced, up]);

  const done = useRef(onDone);
  done.current = onDone;
  const finish = useCallback(() => done.current(), []);
  useEffect(() => {
    if (!found) return;
    const end = (finished?: boolean) => {
      "worklet";
      if (finished) scheduleOnRN(finish);
    };
    // The app is in view from this moment.
    markRevealed();
    if (reduced) {
      shown.set(withTiming(0, { duration: LAUNCH.reducedExit * 1000 }, end));
      return;
    }
    exiting.set(1);
    exit.set(withTiming(FOUND_TOTAL, { duration: FOUND_TOTAL * 1000, easing: Easing.linear }, end));
  }, [found, reduced, shown, exiting, exit, finish]);

  // The native image goes once this first frame is laid out (they start the same).
  const shownOnce = useRef(false);
  const onLayout = () => {
    if (shownOnce.current) return;
    shownOnce.current = true;
    requestAnimationFrame(() => {
      markFirstFrame();
      onShown();
      count.current = setTimeout(() => setCounted(true), LAUNCH.counting * 1000);
    });
  };

  const raise = height * (0.5 - LAUNCH.waitingAgent);
  const agentY = useDerivedValue(() => height / 2 - raise * up.value);
  const overlay = useAnimatedStyle(() => ({ opacity: shown.value }));
  const glass = useAnimatedStyle(() => ({ opacity: exiting.value ? glassAt(exit.value) : 1 }));
  const plainStyle = useAnimatedStyle(() => ({ opacity: plain.value * (exiting.value ? glassAt(exit.value) : 1) }));
  const agentStyle = useAnimatedStyle(() => {
    const going = exiting.value === 1;
    const b = going ? 0 : breath.value;
    return {
      opacity: going ? agentAt(exit.value) : 1,
      transform: [
        { translateY: -raise * up.value - (going ? jumpAt(exit.value) : 0) },
        // Breathing as it counts, from its feet.
        { translateY: BOX / 2 },
        { scaleX: 1 + 0.025 * b },
        { scaleY: 1 - 0.035 * b },
        { translateY: -BOX / 2 },
      ],
    };
  });
  const lineStyle = useAnimatedStyle(() => ({ opacity: lineIn.value }));
  const panelStyle = useAnimatedStyle(() => ({ opacity: up.value }));
  const lineText = line ? t(`mobile.splash.${line}`) : "";
  const blurred = Platform.OS === "ios";

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, overlay]}
      pointerEvents={found ? "none" : "auto"}
      onLayout={onLayout}
      // One element for screen readers, except while it waits on the person: then its buttons are reachable.
      accessible={!asking}
      accessibilityLabel={lineText ? `${brand.name}. ${lineText}` : brand.name}
      accessibilityLiveRegion="polite"
    >
      {/* The fogged glass over the app. */}
      <Animated.View style={[StyleSheet.absoluteFill, glass]} pointerEvents="none">
        {blurred ? (
          <BlurView
            intensity={40}
            tint={scheme === "dark" ? "systemThinMaterialDark" : "systemThinMaterialLight"}
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        <View
          style={[StyleSheet.absoluteFill, { backgroundColor: withAlpha(c.bg, blurred ? FOG_BLURRED : FOG_PLAIN) }]}
        />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }, plainStyle]} pointerEvents="none" />
      {reduced ? null : (
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          {SHARD_TONES.map((color, tone) => (
            <Burst key={color} tone={tone} color={color} cx={width / 2} cy={agentY} exit={exit} exiting={exiting} />
          ))}
        </Canvas>
      )}
      <Animated.View
        style={[styles.mark, { left: width / 2 - BOX / 2, top: height / 2 - BOX / 2 }, agentStyle]}
        pointerEvents="none"
      >
        <Image source={require("../../../assets/images/splash-icon.png")} style={styles.agent} />
        <Animated.View style={[styles.line, lineStyle]}>
          <Text variant="callout" tone="muted" style={styles.center}>
            {lineText}
          </Text>
        </Animated.View>
      </Animated.View>
      {waiting ? (
        <Animated.View
          style={[styles.panel, { paddingBottom: insets.bottom + 24 }, panelStyle]}
          pointerEvents={asking ? "auto" : "none"}
        >
          <View>{waiting}</View>
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

/** The glass's pixels of one tone flying off from the agent as it bursts (one path a tone, on the UI thread). */
function Burst({
  tone,
  color,
  cx,
  cy,
  exit,
  exiting,
}: {
  tone: number;
  color: string;
  cx: number;
  cy: SharedValue<number>;
  exit: SharedValue<number>;
  exiting: SharedValue<number>;
}) {
  const path = usePathValue((p) => {
    "worklet";
    if (!exiting.value) return;
    for (const shard of SHARDS) {
      if (shard.tone !== tone) continue;
      const at = shardAt(shard, exit.value);
      if (at === null) continue;
      p.addRect({ x: cx + at.dx - at.side / 2, y: cy.value + at.dy - at.side / 2, width: at.side, height: at.side });
    }
  });
  return <Path path={path} color={color} />;
}

const styles = StyleSheet.create({
  mark: { position: "absolute", width: BOX, height: BOX },
  agent: { width: BOX, height: BOX },
  // Under the body (the canvas has room around it), centered on the agent.
  line: { position: "absolute", top: PAD + LOGO + 18, left: BOX / 2 - 160, width: 320, alignItems: "center" },
  center: { textAlign: "center" },
  panel: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 24 },
});
