import { formatBytes } from "@agenteschat/client/lib/files";
import { Image } from "expo-image";
import { type ComponentRef, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Platform, Text as RNText, ScrollView, StyleSheet, View } from "react-native";
import Animated, { Easing, FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import { Icon, PressScale, Text, TOUCH, useTheme } from "@/ui";
import { useFieldGlass } from "@/ui/Composer";
import { type AppColors, withAlpha } from "@/ui/palette";
import { rippleOf } from "@/ui/ripple";
import { extensionOf, extLabel, isLocalPdf, videoClock } from "../files/logic";
import { FileTile } from "../files/MessageFiles";
import { LocalPdfPage } from "../files/pdf-preview";
import { VideoFirstFrame } from "../files/VideoPlayer";
import type { AttachLanding, Frame } from "./attach/geometry";
import { TILE_H, TILE_RADIUS, tileWidth } from "./attachment-size";

/** A photo, video or file picked for the next message, waiting in the field until it is sent with the words. */
export interface PendingFile {
  id: string;
  uri: string;
  name: string;
  type: string;
  /** Its size in bytes, when the picker told it (checked against the upload limit as it is picked). */
  size?: number;
  /** A photo's or video's own size in pixels, when the picker told it: its thumbnail keeps that shape. */
  width?: number;
  height?: number;
  /** A video's length in seconds. */
  duration?: number;
  /** `sending` while its upload runs, `failed` when it didn't go (it stays, to try again). */
  state: "waiting" | "sending" | "failed";
}

/** How many go in one message. */
export const MAX_PENDING = 10;

const RADIUS = TILE_RADIUS;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const TILE_IN = FadeIn.duration(180).easing(EASE_OUT);
const TILE_OUT = FadeOut.duration(120).easing(EASE_OUT);
const TILE_MOVE = LinearTransition.duration(220).easing(EASE_OUT);

const isImage = (f: PendingFile) => f.type.startsWith("image/");
const isVideo = (f: PendingFile) => f.type.startsWith("video/");

/** The × on a thumbnail: a 22 circle 5 from its corner. */
const X = 22;
const X_EDGE = 5;
/**
 * Its slop. iOS: 11 all round, the 44 a finger needs. Android: a touch outside a view's box never reaches what is inside
 * it there, and the thumbnail clips its corner, so the × reaches a finger's square inside the thumbnail, from its corner
 * (the circle at the square's top right).
 */
const X_SLOP =
  Platform.OS === "android" ? { top: X_EDGE, right: X_EDGE, bottom: TOUCH - X - X_EDGE, left: TOUCH - X - X_EDGE } : 11;
/** Android's press on the ×: Material's state layer in its glyph's white, over the dark circle. */
const X_RIPPLE = rippleOf("rgba(255, 255, 255, 0.2)", { foreground: true });

/**
 * What waits to go with the next message, inside the field over the words (the composer's `attachments`), as the
 * phone's own messages hold it: a row of thumbnails one height tall, a photo in its own shape, a video at its first
 * frame with its length, a file as a card with its type, name and size. Each has one × in its corner to take it out.
 * Sending, a thumbnail dims under a spinner; one that didn't go dims under the try-again mark and stays (send tries it
 * again; the toast said why). While a picker still hands files over (iOS converts a video after its picker closes), a
 * thumbnail with a spinner holds their place. A thumbnail that leaves fades and the others close the gap. More come
 * from the "+". In the field's glass (iOS 26 and later, `useFieldGlass`) the tiles' own fill is translucent, as the
 * glass under them: no dark block in the field.
 */
export function AttachmentStrip({
  files,
  preparing = false,
  onRemove,
  landing,
}: {
  files: PendingFile[];
  /** A picker is still handing files over (iOS converting a video): a thumbnail with a spinner holds their place. */
  preparing?: boolean;
  onRemove: (id: string) => void;
  /**
   * Photos flying in from the attachment panel (`AttachPanel`): their thumbnails say where they are and wait unseen
   * (no fade of their own) until their copies land on them.
   */
  landing?: AttachLanding;
}) {
  const { t } = useTranslation();
  const { colors: c, reducedMotion } = useTheme();
  const glass = useFieldGlass();
  const waiting = useSyncExternalStore(landing?.flying.subscribe ?? NO_LISTENING, landing?.flying.get ?? NO_FLIGHTS);
  if (files.length === 0 && !preparing) return null;
  const motion = reducedMotion ? {} : { entering: TILE_IN, exiting: TILE_OUT, layout: TILE_MOVE };
  // A thumbnail whose copy is flying to it comes in under the copy, not with a fade of its own.
  const landed = reducedMotion ? {} : { exiting: TILE_OUT, layout: TILE_MOVE };
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.strip}
      contentContainerStyle={styles.row}
    >
      {files.map((f) => {
        const flying = waiting.has(f.id);
        return (
          <Animated.View key={f.id} {...(flying ? landed : motion)} style={flying ? styles.flying : undefined}>
            {flying && landing ? <LandingSpot id={f.id} onFrame={landing.onFrame} /> : null}
            <Tile file={f} glass={glass} onRemove={() => onRemove(f.id)} />
          </Animated.View>
        );
      })}
      {preparing ? (
        <Animated.View
          key="preparing"
          {...motion}
          style={[
            styles.tile,
            styles.preparing,
            { width: TILE_H, backgroundColor: tileFill(c, glass), borderColor: c.line2 },
          ]}
          accessible
          accessibilityLabel={t("mobile.chat.attach.preparing")}
        >
          <ActivityIndicator color={c.faint} />
        </Animated.View>
      ) : null}
    </ScrollView>
  );
}

const NO_FLIGHTS = (): ReadonlySet<string> => NOTHING_FLYING;
const NOTHING_FLYING: ReadonlySet<string> = new Set();
const NO_LISTENING = () => () => {};

/**
 * Where a thumbnail sits in the window, for the copy flying to it: measured as it is laid out, and again as the field
 * grows to its new row and the dock settles under it.
 */
function LandingSpot({ id, onFrame }: { id: string; onFrame: (id: string, frame: Frame) => void }) {
  const spot = useRef<ComponentRef<typeof View>>(null);
  const measure = useCallback(() => {
    spot.current?.measureInWindow((x, y, w, h) => {
      if (w > 0 && h > 0) onFrame(id, { x, y, w, h });
    });
  }, [id, onFrame]);
  useEffect(() => {
    const again = [setTimeout(measure, 120), setTimeout(measure, 260)];
    return () => {
      for (const timer of again) clearTimeout(timer);
    };
  }, [measure]);
  return (
    <View ref={spot} collapsable={false} onLayout={measure} pointerEvents="none" style={StyleSheet.absoluteFill} />
  );
}

/** A tile's own fill, under a picture or a file's card: the quiet sunken one, translucent on the field's glass. */
const tileFill = (c: AppColors, glass: boolean) => (glass ? c.plate : c.sunken);

function Tile({ file: f, glass, onRemove }: { file: PendingFile; glass: boolean; onRemove: () => void }) {
  const { t, i18n } = useTranslation();
  const { colors: c } = useTheme();
  const media = isImage(f) || isVideo(f);
  // A file's card on the glass: its marks in the field's own inks and its × a plain glyph, as the field's quiet buttons
  // are. A photo or a video keeps the dark × and veil a picture under them needs.
  const plain = glass && !media;
  const label = t(
    f.state === "sending"
      ? "mobile.chat.attach.sending"
      : f.state === "failed"
        ? "mobile.chat.attach.failed"
        : "mobile.chat.attach.waiting",
    { name: f.name },
  );
  return (
    <View
      style={[
        styles.tile,
        { width: tileWidth(f), backgroundColor: tileFill(c, glass), borderColor: c.line2 },
        !media && styles.fileTile,
      ]}
    >
      {isImage(f) ? (
        <Image source={{ uri: f.uri }} contentFit="cover" transition={120} style={StyleSheet.absoluteFill} />
      ) : isVideo(f) ? (
        <VideoFirstFrame uri={f.uri} />
      ) : (
        <>
          {isLocalPdf(f) ? (
            // A PDF: its first page over its type's tile, read from the phone's own file.
            <View style={styles.page}>
              <FileTile ext={extLabel(extensionOf(f.name))} clear={glass} />
              <LocalPdfPage uri={f.uri} />
            </View>
          ) : (
            <FileTile ext={extLabel(extensionOf(f.name))} clear={glass} />
          )}
          <View style={styles.fileText}>
            <Text variant="caption" style={styles.fileName} numberOfLines={2}>
              {f.name}
            </Text>
            {f.size !== undefined ? (
              <Text variant="caption" tone="faint" numberOfLines={1}>
                {formatBytes(i18n.language || "en", f.size)}
              </Text>
            ) : null}
          </View>
        </>
      )}
      {isVideo(f) && f.state === "waiting" ? (
        <View style={styles.length} pointerEvents="none">
          <Icon name="play" size={8} color="#fff" />
          {f.duration ? <RNText style={styles.lengthText}>{videoClock(f.duration)}</RNText> : null}
        </View>
      ) : null}
      {f.state === "waiting" ? null : (
        <View
          style={[StyleSheet.absoluteFill, styles.veil, plain && { backgroundColor: withAlpha(c.bg, 0.6) }]}
          pointerEvents="none"
        >
          {f.state === "sending" ? (
            <ActivityIndicator color={plain ? c.ink2 : "#fff"} />
          ) : (
            <View style={[styles.again, plain && styles.plain]}>
              <Icon name="replay" size={16} color={plain ? c.ink2 : "#fff"} />
            </View>
          )}
        </View>
      )}
      {/* What a screen reader says of it; its × stays a button of its own. */}
      <View style={StyleSheet.absoluteFill} accessible accessibilityLabel={label} />
      {f.state === "sending" ? null : (
        // 22 drawn in the thumbnail's own corner, a finger's target to it (`X_SLOP`); the kit's press, as every control.
        <PressScale
          to={0.85}
          onPress={onRemove}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.chat.attach.remove", { name: f.name })}
          hitSlop={X_SLOP}
          android_ripple={X_RIPPLE}
          style={[styles.x, plain && styles.plain]}
          contentStyle={styles.xIn}
        >
          <Icon name="x" size={plain ? 14 : 11} color={plain ? c.muted : "#fff"} />
        </PressScale>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { flexGrow: 0 },
  // Its copy is still flying to it.
  flying: { opacity: 0 },
  row: { flexDirection: "row", gap: 8 },
  tile: { height: TILE_H, borderRadius: RADIUS, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  // A file: its type's tile and its words side by side, room on the right for the ×.
  preparing: { alignItems: "center", justifyContent: "center" },
  fileTile: { flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 12, paddingRight: 28 },
  // A PDF's page in the type tile's own box (`FileTile`: 40 by 48, its corners).
  page: { width: 40, height: 48, borderRadius: 8, overflow: "hidden" },
  fileText: { flex: 1, minWidth: 0, gap: 2 },
  fileName: { fontWeight: "600" },
  length: {
    position: "absolute",
    left: 5,
    bottom: 5,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 5,
    height: 18,
    borderRadius: 9,
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  lengthText: { color: "#fff", fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  veil: { backgroundColor: "rgba(0,0,0,0.42)", alignItems: "center", justifyContent: "center" },
  again: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  x: {
    position: "absolute",
    top: X_EDGE,
    right: X_EDGE,
    width: X,
    height: X,
    borderRadius: X / 2,
    backgroundColor: "rgba(0,0,0,0.6)",
    // Android: the press's ripple stays in the circle.
    ...(Platform.OS === "android" ? { overflow: "hidden" as const } : null),
  },
  xIn: { alignItems: "center", justifyContent: "center" },
  // A file's card on the field's glass: the × and the try-again mark as plain glyphs, no dark disc under them.
  plain: { backgroundColor: "transparent" },
});
