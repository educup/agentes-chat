import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { useIsFocused } from "expo-router";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, Platform, StyleSheet, View } from "react-native";
import { GestureDetector, type PanGestureConfig, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useOrg } from "@/providers/org";
import { useWorkspaceTones } from "@/sky/Sky";
import { haptics, LogoMark, PersonAvatar } from "@/ui";
import { InSectionSheet } from "@/ui/inSectionSheet";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { closeWaitingRows, useRowWaitingOpen } from "@/ui/SwipeRow";
import { useWide } from "@/ui/TwoPane";
import { motion, useTheme } from "@/ui/theme";
import { OrgAvatar } from "../shared/OrgAvatar";
import { MARK_ROOM, ME, ORG, RING, useMyFace } from "../shared/tabHeader";
import {
  ANDROID_EDGE,
  armedAt,
  bandReach,
  bandState,
  contentShift,
  MARK_SCALE,
  type MarkGeometry,
  type MarkKind,
  markGeometry,
  markHeight,
  opensOn,
  PAST_EDGE,
  POP,
  PUSH_GRACE_MS,
  pushDue,
  REST_AFTER_MS,
  SKY_READY_MS,
  START,
  SWEEP,
  SWIPE_TO_YOU,
  youSkyHref,
} from "./logic";
import { holdYouSkyOpen } from "./opener";
import { SkyCanvas, type SkyUniforms, skyBase, youSkyEffect } from "./SkyCanvas";

const ANDROID = Platform.OS === "android";
/** The animations' configs, built once (worklets capture these, not the theme). */
const POP_UP = { duration: 90, easing: motion.easeOut };
const POP_DOWN = { duration: 260, dampingRatio: 0.55 };
const SNAP_BACK = motion.snap;
const FADE_BACK = { duration: 150, easing: motion.easeOut };

/**
 * Chats' frame for the swipe to You (ADR 0035, addendum of 2026-12-05), handed to its `LargeTitleScreen`
 * (`frame`): the screen inside the gesture, the sky over it. Only on the compact root: none in a pane or a wide layout
 * (the split has no root to swipe from), none in a section sheet (You opens from under it), none with the switch off
 * or on a device that refuses the sky's shader; there the bar's mark pushes You as it always did.
 */
export function useSwipeToYouFrame(): ((screen: ReactNode) => ReactNode) | undefined {
  const pane = usePane();
  const wide = useWide();
  const inSheet = useContext(InSectionSheet);
  const on = SWIPE_TO_YOU && pane === null && !wide && !inSheet && youSkyEffect() !== null;
  return useMemo(() => (on ? (screen: ReactNode) => <SwipeHost>{screen}</SwipeHost> : undefined), [on]);
}

/** Where the screen stands in the window and its size (the sky's cells are the window's). */
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The gesture over the whole screen and the sky over it. The pull is a pan that takes only a move of `START` to the
 * right: a scroll (8 up or down first) stays the list's, a move left stays the rows' (their swipe takes 24), the
 * horizontal strips (pins, widgets) are native scroll views that take their own drags first, and on Android it never
 * starts at the left edge, the system's back. Everything that moves is a shared value read on the UI thread (the
 * shader's uniforms, the faces' and the screen's transforms); the JS thread hears only the line being crossed (a tap),
 * the sweep reaching `PUSH_AT` (the push, so You mounts while the sky still covers) and a first touch that comes before
 * the sky's views have mounted (they mount `SKY_READY_MS` after Chats is in front, so the first pull has them at once).
 *
 * Nothing stays over the screen: a push that doesn't happen takes the sky back (`PUSH_GRACE_MS`), and leaving the
 * screen (You pushed, another tab, a sheet) or the app going to the background puts it back to rest.
 */
function SwipeHost({ children }: { children: ReactNode }) {
  const { colors, reducedMotion } = useTheme();
  const focused = useIsFocused();
  const host = useRef<ComponentRef<typeof View>>(null);
  const [box, setBox] = useState<Box>({ x: 0, y: 0, width: 0, height: 0 });
  // The sky's views: mounted a moment after Chats is in front (sooner on a first touch or the bar's tap), then kept.
  const [drawn, setDrawn] = useState(false);
  const reach = useSharedValue(0);
  const armed = useSharedValue(false);
  const opening = useSharedValue(false);
  const sweep = useSharedValue(0);
  const fromReach = useSharedValue(0);
  const fromArmed = useSharedValue(false);
  // Where a pull's finger starts in the sky's terms: 0 from rest, more when it catches the sky on its way back.
  const start = useSharedValue(0);
  const markY = useSharedValue(0);
  const pop = useSharedValue(0);
  const asked = useSharedValue(false);
  // While a row waits open on its panes, a right swipe closes it (as the system's lists do) and pulls nothing.
  const rowOpen = useRowWaitingOpen();
  const rowsWaiting = useSharedValue(false);
  const closingRows = useSharedValue(false);
  const inFront = useRef(focused);
  const grace = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const full = box.width + PAST_EDGE;
  const height = box.height;

  useEffect(() => {
    inFront.current = focused;
  }, [focused]);
  useEffect(() => {
    rowsWaiting.value = rowOpen;
  }, [rowOpen, rowsWaiting]);

  // Back to rest at once (assigning a value stops what was running on it).
  const rest = useCallback(() => {
    clearTimeout(grace.current);
    opening.value = false;
    armed.value = false;
    sweep.value = 0;
    reach.value = 0;
    pop.value = 0;
  }, [opening, armed, sweep, reach, pop]);

  // The sweep is on its way (`PUSH_AT`): push You. If Chats is still in front a while later, the push didn't happen.
  const go = useCallback(() => {
    router.push(youSkyHref as never);
    clearTimeout(grace.current);
    grace.current = setTimeout(() => {
      if (inFront.current) rest();
    }, PUSH_GRACE_MS);
  }, [rest]);

  // The bar's mark: the same open from bare sky, no mark to form.
  const openFromBar = useCallback((): boolean => {
    if (opening.value) return true;
    setDrawn(true);
    opening.value = true;
    fromReach.value = 0;
    fromArmed.value = false;
    reach.value = 0;
    sweep.value = withSpring(1, SWEEP);
    return true;
  }, [opening, fromReach, fromArmed, reach, sweep]);

  // One config for the screen's life (as `SwipeReply`): a new one would send the settings and callbacks over again.
  const config = useMemo((): PanGestureConfig => {
    const draw = () => setDrawn(true);
    const tap = ANDROID ? haptics.selection : haptics.light;
    const open = (from: number, vx: number, wasArmed: boolean) => {
      "worklet";
      opening.value = true;
      fromReach.value = from;
      fromArmed.value = wasArmed;
      pop.value = 0;
      sweep.value = 0;
      const velocity = Math.max(0, vx) / Math.max(1, full - from);
      sweep.value = withSpring(1, { ...SWEEP, velocity });
    };
    const back = (vx: number) => {
      "worklet";
      reach.value = reducedMotion ? withTiming(0, FADE_BACK) : withSpring(0, { ...SNAP_BACK, velocity: vx });
    };
    return {
      // Offsets are [start, end]: it takes a move of `START` to the right; 8 to the left, or up or down, fails it.
      activeOffsetX: [-1e6, START],
      failOffsetX: [-8, 1e6],
      failOffsetY: [-8, 8],
      ...(ANDROID ? { hitSlop: { left: -ANDROID_EDGE } } : {}),
      onBegin: (e) => {
        "worklet";
        if (opening.value) return;
        if (!asked.value) {
          asked.value = true;
          scheduleOnRN(draw);
        }
        // A new pull puts the mark where the finger came down; one catching the sky on its way back keeps it there.
        if (reach.value < 1) markY.value = markHeight(e.y, height);
      },
      onActivate: (e) => {
        "worklet";
        if (opening.value) return;
        closingRows.value = rowsWaiting.value;
        if (closingRows.value) {
          scheduleOnRN(closeWaitingRows);
          return;
        }
        start.value = reach.value > 1 ? Math.max(0, reach.value - e.translationX) : 0;
      },
      onUpdate: (e) => {
        "worklet";
        if (opening.value || closingRows.value) return;
        const x = Math.max(0, start.value + e.translationX);
        reach.value = bandReach(x);
        const next = armedAt(x, armed.value);
        if (next === armed.value) return;
        armed.value = next;
        if (!next) {
          return;
        }
        // On the frame the line is crossed: the tap and the swell. Nothing else leaves the UI thread.
        scheduleOnRN(tap);
        if (reducedMotion) return;
        pop.value = withSequence(withTiming(1, POP_UP), withSpring(0, POP_DOWN));
      },
      onDeactivate: (e) => {
        "worklet";
        if (opening.value) return;
        if (closingRows.value) {
          closingRows.value = false;
          return;
        }
        const x = Math.max(0, start.value + e.translationX);
        const wasArmed = armed.value;
        armed.value = false;
        if (e.canceled || !opensOn(x, e.velocityX, wasArmed)) {
          back(e.velocityX);
          return;
        }
        // A flick opens without having crossed the line: its tap comes with the open.
        if (!wasArmed) scheduleOnRN(tap);
        if (!reducedMotion) {
          open(bandReach(x), e.velocityX, wasArmed);
          return;
        }
        // Reduced motion: no sweep; the push's own crossfade, You without a cover.
        opening.value = true;
        scheduleOnRN(go);
      },
    };
  }, [
    reducedMotion,
    full,
    height,
    go,
    opening,
    fromReach,
    fromArmed,
    pop,
    sweep,
    reach,
    asked,
    markY,
    start,
    armed,
    rowsWaiting,
    closingRows,
  ]);
  const pan = usePanGesture(config);
  // Far enough into the sweep (the release's or the bar's), You is pushed once: its screen mounts under the rest of it.
  useAnimatedReaction(
    () => pushDue(opening.value, sweep.value),
    (due, was) => {
      if (due && !was) scheduleOnRN(go);
    },
    [go],
  );

  // Back in front: at rest at once. Gone (You pushed, another tab, a sheet): back to rest once out of sight.
  useEffect(() => {
    if (focused) {
      rest();
      return;
    }
    const timer = setTimeout(rest, REST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [focused, rest]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") rest();
    });
    return () => sub.remove();
  }, [rest]);
  useEffect(() => () => clearTimeout(grace.current), []);
  useEffect(() => {
    if (drawn || !focused) return;
    const timer = setTimeout(() => setDrawn(true), SKY_READY_MS);
    return () => clearTimeout(timer);
  }, [drawn, focused]);
  // The bar's mark plays the open while Chats is in front (`playYouSky`); reduced motion keeps the plain push.
  useEffect(() => {
    if (!focused || reducedMotion) return;
    return holdYouSkyOpen(openFromBar);
  }, [focused, reducedMotion, openFromBar]);

  const onLayout = useCallback(() => {
    host.current?.measureInWindow((x, y, width, h) => {
      setBox((was) =>
        was.x === x && was.y === y && was.width === width && was.height === h ? was : { x, y, width, height: h },
      );
    });
  }, []);
  // Chats gives way a little less than the finger moves; it stays where the release left it while the sky sweeps.
  const shift = useAnimatedStyle(() => ({
    transform: [{ translateX: reducedMotion ? 0 : contentShift(opening.value ? fromReach.value : reach.value) }],
  }));

  return (
    <GestureDetector gesture={pan}>
      <View ref={host} collapsable={false} style={[styles.fill, { backgroundColor: colors.bg }]} onLayout={onLayout}>
        <Animated.View style={[styles.fill, shift]}>{children}</Animated.View>
        {drawn && box.width > 0 ? (
          <Band
            box={box}
            reduced={reducedMotion}
            reach={reach}
            armed={armed}
            opening={opening}
            sweep={sweep}
            fromReach={fromReach}
            fromArmed={fromArmed}
            markY={markY}
            pop={pop}
          />
        ) : null}
      </View>
    </GestureDetector>
  );
}

/**
 * The sky and the mark forming in it. The faces are real views (the logo as the bar draws it, your photo), under the
 * shader, which draws nothing where a cell of theirs has arrived (`./shader.ts`): what forms is the mark itself. The
 * layer is see-through to the compositor at rest (opacity 0), so a mounted sky costs the list nothing while it scrolls.
 */
function Band({
  box,
  reduced,
  reach,
  armed,
  opening,
  sweep,
  fromReach,
  fromArmed,
  markY,
  pop,
}: {
  box: Box;
  reduced: boolean;
  reach: SharedValue<number>;
  armed: SharedValue<boolean>;
  opening: SharedValue<boolean>;
  sweep: SharedValue<number>;
  fromReach: SharedValue<number>;
  fromArmed: SharedValue<boolean>;
  markY: SharedValue<number>;
  pop: SharedValue<number>;
}) {
  const { colors } = useTheme();
  const { org } = useOrg();
  const sky = useWorkspaceTones();
  const kind: MarkKind = isPersonal(org) ? "personal" : org?.logo ? "image" : "engine";
  const geo = useMemo(() => markGeometry(kind, ORG, ME, RING, MARK_ROOM), [kind]);
  const [boxW, boxH] = geo.box;
  const full = box.width + PAST_EDGE;
  const tonesKey = sky.tones.join("|");
  // The uniforms that hold still, by what they say (a render hands new arrays of the same tones).
  const fixed = useMemo(
    () => ({
      ...skyBase(
        { hour: sky.hour, top: sky.top, tones: tonesKey.split("|") },
        box.width,
        box.height,
        [box.x, box.y],
        colors.bg,
      ),
      markBox: geo.box,
      logo: geo.logo,
      logoCut: geo.logoCut,
      photo: geo.photo,
      photoN: geo.photoN,
    }),
    [sky.hour, sky.top, tonesKey, box.width, box.height, box.x, box.y, colors.bg, geo],
  );
  const state = useDerivedValue(() =>
    bandState(reach.value, armed.value, opening.value, sweep.value, fromReach.value, fromArmed.value, full, reduced),
  );
  const uniforms = useDerivedValue<SkyUniforms>(() => {
    const st = state.value;
    return {
      ...fixed,
      reach: st.reach,
      dens: st.dens,
      clearing: st.clearing,
      logoP: st.logoP,
      photoP: st.photoP,
      markOn: st.markOn,
      mark: [st.markX, markY.value],
      markScale: 1 + POP * pop.value,
    };
  });
  const layer = useAnimatedStyle(() => ({ opacity: state.value.opacity }));
  const place = useAnimatedStyle(() => {
    const st = state.value;
    return {
      opacity: st.markOn,
      transform: [
        { translateX: st.markX - boxW / 2 },
        { translateY: markY.value - boxH / 2 },
        { scale: 1 + POP * pop.value },
      ],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, layer]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View style={[styles.mark, { width: boxW, height: boxH }, place]}>
        <Faces kind={kind} geo={geo} />
      </Animated.View>
      <SkyCanvas width={box.width} height={box.height} uniforms={uniforms} />
    </Animated.View>
  );
}

/**
 * The bar's mark a quarter larger (`tabHeader`): the logo or the engine's agent, your photo in its ring on the corner.
 */
function Faces({ kind, geo }: { kind: MarkKind; geo: MarkGeometry }) {
  const { colors } = useTheme();
  const { org } = useOrg();
  const face = useMyFace();
  const size = ORG * MARK_SCALE;
  if (kind === "personal") return <PersonAvatar name={face.name || "?"} size={size} photo={face.photo} />;
  const ring = RING * MARK_SCALE;
  const mini = geo.photo[2] * 2;
  return (
    <>
      {kind === "image" ? <OrgAvatar logo={org?.logo} size={size} /> : <LogoMark size={size} />}
      <View
        style={[
          styles.ring,
          {
            width: mini,
            height: mini,
            borderRadius: mini / 2,
            borderWidth: ring,
            borderColor: colors.bg,
            backgroundColor: colors.bg,
          },
        ]}
      >
        <PersonAvatar name={face.name || "?"} size={ME * MARK_SCALE} photo={face.photo} />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  mark: { position: "absolute", left: 0, top: 0 },
  ring: { position: "absolute", right: 0, bottom: 0 },
});
