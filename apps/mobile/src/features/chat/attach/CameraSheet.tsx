import { CameraView } from "expo-camera";
import { type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated, {
  Extrapolation,
  interpolate,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { Icon, PressScale, useTheme } from "@/ui";
import { PANEL } from "./geometry";
import { GlassButton, PanelGlass } from "./PanelGlass";
import { CROSSFADE_MS, PANEL_OUT, PANEL_SPRING } from "./useAttachPanel";

export type Facing = "back" | "front";
export type Flash = "off" | "on";

/** A picture taken in the panel. */
export interface Shot {
  uri: string;
  width: number;
  height: number;
}

export interface CameraHandle {
  /** Takes one; null while the camera isn't ready or when it fails. */
  take: () => Promise<Shot | null>;
}

/** The JPEG's quality: the camera's picker's (`launchCameraAsync`). */
const QUALITY = 0.8;

/**
 * The camera in the panel, at the sheet's full size, shown only once access is given (`cameraRoute`: the panel never
 * asks while it is up). The preview is cut on the frame its picture's copy starts flying (`lifted`).
 */
export function CameraPane({
  ref,
  width,
  height,
  allowed,
  running,
  facing,
  flash,
  lifted,
}: {
  ref: Ref<CameraHandle>;
  width: number;
  height: number;
  allowed: boolean;
  /** The session runs while the camera shows; it stops while the menu shows in its place. */
  running: boolean;
  facing: Facing;
  flash: Flash;
  lifted: boolean;
}) {
  const { colors } = useTheme();
  const camera = useRef<CameraView>(null);
  const ready = useRef(false);
  useImperativeHandle(
    ref,
    () => ({
      take: async () => {
        const view = camera.current;
        if (!view || !ready.current) return null;
        try {
          const shot = await view.takePictureAsync({ quality: QUALITY });
          return shot ? { uri: shot.uri, width: shot.width, height: shot.height } : null;
        } catch {
          return null;
        }
      },
    }),
    [],
  );
  if (!allowed) return <View style={{ width, height }} />;
  return (
    <View style={[styles.preview, { width, height }]}>
      <CameraView
        ref={camera}
        facing={facing}
        flash={flash}
        mirror={facing === "front"}
        active={running}
        animateShutter={false}
        onCameraReady={() => {
          ready.current = true;
        }}
        style={[StyleSheet.absoluteFill, lifted && styles.lifted, { backgroundColor: colors.sunken }]}
      />
    </View>
  );
}

/**
 * The camera's controls over the sheet's bottom edge: ‹ back to the menu, the shutter in the middle, and ⋯, out of
 * which the options rise (switch camera, flash) and back into it.
 */
export function CameraBar({
  on,
  shown,
  flash,
  onBack,
  onShoot,
  onFlip,
  onFlash,
}: {
  on: boolean;
  shown: SharedValue<number>;
  flash: Flash;
  onBack: () => void;
  onShoot: () => void;
  onFlip: () => void;
  onFlash: () => void;
}) {
  const { t } = useTranslation();
  const { colors, reducedMotion } = useTheme();
  const [open, setOpen] = useState(false);
  const unfold = useSharedValue(0);
  // Closed again whenever the sheet goes.
  useEffect(() => {
    if (on) return;
    setOpen(false);
    unfold.set(withTiming(0, { duration: CROSSFADE_MS }));
  }, [on, unfold]);
  const toggle = useCallback(() => {
    setOpen((was) => {
      const to = was ? 0 : 1;
      unfold.set(
        reducedMotion ? withTiming(to, { duration: CROSSFADE_MS }) : withSpring(to, was ? PANEL_OUT : PANEL_SPRING),
      );
      return !was;
    });
  }, [reducedMotion, unfold]);
  const disc = useAnimatedStyle(() => ({ opacity: shown.get() }));
  const dots = useAnimatedStyle(() => ({
    opacity: interpolate(unfold.get(), [0, 0.5], [1, 0], Extrapolation.CLAMP),
  }));
  const close = useAnimatedStyle(() => ({
    opacity: interpolate(unfold.get(), [0.3, 0.8], [0, 1], Extrapolation.CLAMP),
    transform: [{ rotate: `${interpolate(unfold.get(), [0, 1], [-90, 0])}deg` }],
  }));
  return (
    <>
      <GlassButton on={on} shown={shown} label={t("mobile.common.back")} onPress={onBack}>
        <Icon name="back" size={22} color={colors.ink} weight="semibold" />
      </GlassButton>
      <View pointerEvents="box-none" style={styles.shutterSlot}>
        <PressScale
          to={0.92}
          haptic={false}
          onPress={onShoot}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.plus.shutter")}
          style={styles.shutter}
        >
          <PanelGlass on={on} style={[StyleSheet.absoluteFill, styles.shutterShape]} />
          <View pointerEvents="none" style={styles.center}>
            {/* The camera's white disc, whatever the theme: it sits on the picture, as every camera's does. */}
            <Animated.View style={[styles.disc, disc]} />
          </View>
        </PressScale>
      </View>
      <View style={styles.more}>
        <CameraOption
          rank={2}
          unfold={unfold}
          on={on && open}
          shown={shown}
          label={flash === "on" ? t("mobile.plus.flashOff") : t("mobile.plus.flashOn")}
          onPress={onFlash}
        >
          <Icon name="bolt" filled={flash === "on"} size={20} color={colors.ink} />
        </CameraOption>
        <CameraOption
          rank={1}
          unfold={unfold}
          on={on && open}
          shown={shown}
          label={t("mobile.plus.flip")}
          onPress={onFlip}
        >
          <Icon name="replay" size={20} color={colors.ink} />
        </CameraOption>
        <GlassButton
          on={on}
          shown={shown}
          label={open ? t("mobile.plus.hideOptions") : t("mobile.plus.cameraOptions")}
          expanded={open}
          onPress={toggle}
        >
          <Animated.View style={[styles.glyph, dots]}>
            <Icon name="more" size={22} color={colors.ink} />
          </Animated.View>
          <Animated.View style={[styles.glyph, close]}>
            <Icon name="x" size={18} color={colors.ink} weight="semibold" />
          </Animated.View>
        </GlassButton>
      </View>
    </>
  );
}

/** An option rising out of ⋯: `rank` steps of a control above it, from a third of its size. */
function CameraOption({
  rank,
  unfold,
  on,
  shown,
  label,
  onPress,
  children,
}: {
  rank: number;
  unfold: SharedValue<number>;
  on: boolean;
  shown: SharedValue<number>;
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const rise = rank * (PANEL.control + 8);
  const style = useAnimatedStyle(() => {
    const u = unfold.get();
    return {
      transform: [{ translateY: -rise * u }, { scale: interpolate(u, [0, 1], [0.35, 1], Extrapolation.EXTEND) }],
    };
  });
  const glyph = useAnimatedStyle(() => ({
    opacity: interpolate(unfold.get(), [0.2, 0.8], [0, 1], Extrapolation.CLAMP) * shown.get(),
  }));
  return (
    <Animated.View pointerEvents={on ? "auto" : "none"} style={[styles.option, style]}>
      <GlassButton on={on} shown={shown} label={label} onPress={onPress}>
        <Animated.View style={glyph}>{children}</Animated.View>
      </GlassButton>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  preview: { overflow: "hidden" },
  lifted: { opacity: 0 },
  shutterSlot: {
    position: "absolute",
    left: 0,
    right: 0,
    top: (PANEL.control - PANEL.shutter) / 2,
    alignItems: "center",
  },
  shutter: { width: PANEL.shutter, height: PANEL.shutter },
  shutterShape: { borderRadius: PANEL.shutter / 2 },
  center: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  disc: {
    width: PANEL.shutter - 12,
    height: PANEL.shutter - 12,
    borderRadius: (PANEL.shutter - 12) / 2,
    backgroundColor: "#fff",
  },
  more: { width: PANEL.control, height: PANEL.control },
  option: { position: "absolute", left: 0, top: 0 },
  // The ⋯ and the × in the same place, crossing.
  glyph: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
});
