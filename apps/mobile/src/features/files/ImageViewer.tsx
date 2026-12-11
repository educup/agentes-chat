import { type ArtifactDetail, useArtifact } from "@agenteschat/client";
import { whoSees } from "@agenteschat/client/lib/drive";
import { mediaKindOfArtifact } from "@agenteschat/client/lib/files";
import { keepWhole } from "@agenteschat/client/lib/format";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { useIsFocused, useNavigation } from "expo-router";
import { StatusBar } from "expo-status-bar";
import type { VideoPlayer as Player, VideoThumbnail } from "expo-video";
import { type MutableRefObject, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import {
  GestureDetector,
  GestureHandlerRootView,
  useExclusiveGestures,
  usePanGesture,
  useTapGesture,
} from "react-native-gesture-handler";
import PagerView from "react-native-pager-view";
import Animated, {
  cancelAnimation,
  ReduceMotion,
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { haptics, Icon, type IconName, PressScale, padPastFold, SCREEN_X, Text, useFoldRoom, useTheme } from "@/ui";
import { rippleOf } from "@/ui/ripple";
import { useSettled } from "../chat/screen/opening";
import { useMediaPins, useOpenFileTalk, useTalkFocus } from "../live-files/talk/hooks";
import {
  commentSelection,
  draftPin,
  type Mark,
  type MediaPin,
  picturePins,
  pinUnder,
  pointMark,
} from "../live-files/talk/logic";
import { PicturePins } from "../live-files/talk/PicturePins";
import { takeReveal, useRevealFor, useTalkAbout } from "../live-files/talk/store";
import { FileTalkLine, TALK_LINE_H } from "../live-files/talk/TalkLine";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { goBack } from "../shared/parts";
import { savedAt, useFileActions, useSavedWhen } from "./actions";
import { decodeFileList, fileInfo, type MediaView, pageStep } from "./logic";
import { pictureKey, standInOf, usePicture, useRemoteFile } from "./source";
import { keptStill, ViewerVideo } from "./VideoPlayer";
import type { VideoMoment } from "./video-controls";
import { PageWait, ZoomPicture } from "./ZoomPicture";
import { awaySpeed, type PictureTap, pullCloses, pullDirection, pulledPlacement, type Size } from "./zoom";

/**
 * Pictures and videos, full screen, as the phone's own photos: one viewer for both, wherever they open from (a
 * message, the Drive, a file's link). Black, the name, "2 de 4" and who sent it on top; pinch to zoom, double tap to
 * zoom in at that spot or back out (`ZoomPicture`: the system's own zoom on iOS); a video fills the screen under the
 * bars with our controls over it (`ViewerVideo`), playing while it is the one in sight; swipe between them on the
 * system's pager, a little black between them as they slide, or ‹ › on the sides; pull down (or up) to close, the
 * picture or video under the finger, smaller as it goes, as the black fades, and let go where it would carry on far
 * enough (a flick or a long pull) it leaves at its own speed as the viewer closes, else it springs back from that
 * speed; and Compartilhar, Enviar cópia, Salvar em Fotos, Ver no Drive at the bottom (the file screen's words and icons
 * for the same actions), the file's only actions (no "…" repeating them). A tap on a picture hides and shows the bars,
 * zooming in hides them; on a playing video the bars and its controls rest out of sight together a few seconds after
 * the last touch, a tap brings them back and the next one pauses. With reduced motion a closing picture fades instead
 * of flying off. A picture or a video has its conversation (ADR 0208), as a live file does: its line over the
 * actions, and its open comments pinned on a picture (a tap on one opens the conversation there). The conversation is
 * pushed over the viewer, its back coming back to the picture: the viewer is a screen of the stack (faded in, black),
 * not a modal, so what is pushed from it shows over it. A touch held on a picture marks that point: the conversation
 * opens about it ("About point 4 of the image" over the composer), the person's pin left on the spot while the comment
 * is unsent. From a video that has played, its line opens the conversation about the moment it is at. `focusId`: a
 * message of the conversation to open at (a link or a notice), once the viewer is up.
 */
export function ImageViewer({
  files: rawFiles,
  at,
  focusId = null,
}: {
  files: string | string[] | undefined;
  at: string | undefined;
  focusId?: string | null;
}) {
  return (
    // Gestures get their own root in the modal (the app's sits under it). Toasts need none: the app's draw above any
    // screen, a modal included.
    <GestureHandlerRootView style={styles.screen}>
      <Viewer rawFiles={rawFiles} at={at} focusId={focusId} />
    </GestureHandlerRootView>
  );
}

export const WHITE = "#fff";
export const DIM = "rgba(255,255,255,0.6)";
export const PLATE = "rgba(255,255,255,0.14)";
/** ‹ and ›'s plate: they sit on the picture itself, and a white chevron on a light plate vanishes on a light picture. */
export const SCRIM = "rgba(0,0,0,0.45)";
/** The round buttons over the picture. */
export const ROUND = 44;
/** Android's press on the bar over the picture: Material's state layer in its white, at the theme ripple's strength. */
const RIPPLE = "rgba(255,255,255,0.2)";
/** Android's top bar over the picture is Material 3's small app bar: 64 tall (AppBarSmallTokens.ContainerHeight). */
const APP_BAR = 64;
const ANDROID = Platform.OS === "android";
/** The black between two pictures as they slide. */
export const GAP = 20;
/** A pull let go short of closing: back fast from the speed it was let go at, with the slightest bounce (it was thrown). */
const BACK_SPRING = { stiffness: 700, damping: 50, mass: 1 };
/** A pull that closes: the picture carries on the way it was going, at the speed it left the finger. */
const AWAY_SPRING = { stiffness: 180, damping: 26, mass: 1, overshootClamping: true };
/**
 * A pull that closes with reduced motion: the picture fades where it was let go, as the screen does. An opacity
 * change, kept with reduced motion (the system setting would otherwise skip it).
 */
const FADE_OUT = { duration: 180, reduceMotion: ReduceMotion.Never };
/** A video that has played past this (seconds): its line opens the conversation about that moment. */
export const PLAYED_S = 0.5;

function Viewer({
  rawFiles,
  at,
  focusId,
}: {
  rawFiles: string | string[] | undefined;
  at: string | undefined;
  focusId: string | null;
}) {
  const orgId = useOrgId();
  const { reducedMotion } = useTheme();
  const { width, height } = useWindowDimensions();
  const screen = useMemo(() => ({ width, height }), [width, height]);
  const pager = useRef<PagerView>(null);
  const files = decodeFileList(rawFiles);
  const first = Math.min(Math.max(Number(at) || 0, 0), Math.max(files.length - 1, 0));
  const [index, setIndex] = useState(first);
  const [zoomed, setZoomed] = useState(false);
  const [paging, setPaging] = useState(false);
  // Opening on a video, the picture shows alone: a tap brings the bars and its controls.
  const [chrome, setChrome] = useState(() => files[first]?.view !== "video");
  // How tall the bars are: a video's controls sit just over the bottom one.
  const [bars, setBars] = useState({ top: 0, bottom: 0 });
  // A finger on a video's timeline: the pages hold still under it.
  const [holding, setHolding] = useState(false);
  // Any touch on the bars starts a playing video's rest over (`ViewerVideo`): they go together.
  const [restTick, setRestTick] = useState(0);
  const touched = useCallback(() => setRestTick((n) => n + 1), []);
  // A screen pushed over the viewer (its conversation) lets the video's player go; back, it goes on from its moment.
  const focused = useIsFocused();
  // The pull to close, in finger travel (the picture follows it exactly down and up, loosely sideways), and how far a
  // closing picture carried on.
  const pullX = useSharedValue(0);
  const pullY = useSharedValue(0);
  const away = useSharedValue(0);
  // Closing once: a closing picture takes no other pull, and the viewer is one step back, never two.
  const leaving = useSharedValue(false);
  const drag = useDerivedValue(() => pullY.value + away.value);
  const current = files[index];
  const detail = useArtifact(orgId, current?.id ?? null, current?.version).data;
  const closed = useRef(false);
  const close = useCallback(() => {
    if (closed.current) return;
    closed.current = true;
    goBack();
  }, []);
  // The page it is on, kept in its route: a message's line about this picture, tapped in its conversation pushed over
  // it, comes back here rather than opening a second viewer (`fileUnder`).
  const navigation = useNavigation();
  useEffect(() => {
    navigation.setParams({ at: String(index) } as never);
  }, [navigation, index]);

  // ── The file's conversation (ADR 0208) ────────────────────────────────────────────────────────────────────────
  // A picture or a video (a PDF opens on its own screen); its comments, numbered as the conversation has them.
  const media = mediaKindOfArtifact(detail);
  const talkFile = media ? detail : undefined;
  const pins = useMediaPins(talkFile);
  const openTalk = useOpenFileTalk(talkFile);
  // A link or a notice named one of its messages: the conversation is pushed at it once the viewer is in.
  const settled = useSettled(false);
  useTalkFocus(talkFile, settled ? focusId : null);
  // The comment being written about a point: the person's pin on the spot, the number it will take, until it is sent.
  const meId = useMeId();
  const about = useTalkAbout(talkFile?.conversation?.channelId ?? "");
  const draft = useMemo(
    () => (talkFile ? draftPin(about, talkFile.id, meId ? { type: "user", id: meId } : null) : null),
    [about, talkFile, meId],
  );
  const openPin = useCallback((messageId: string) => openTalk({ messageId, selection: null }), [openTalk]);
  // A touch held on the picture marks the spot: the conversation opens about it, "About point 4 of the image".
  const markHere = useCallback(
    (where: { mark: Mark; time?: number }) => {
      if (!talkFile) return;
      haptics.medium();
      openTalk({ selection: commentSelection(pins, where, talkFile.shownVersion) });
    },
    [talkFile, pins, openTalk],
  );
  // The moment the video in sight is at (its page tells it): a played one's line opens the conversation about it.
  const videoClock = useRef<(() => number) | null>(null);
  const openLine = useCallback(() => {
    const time = media === "video" ? (videoClock.current?.() ?? 0) : 0;
    if (talkFile && time > PLAYED_S) openTalk({ selection: commentSelection(pins, { time }, talkFile.shownVersion) });
    else openTalk({ selection: null });
  }, [media, talkFile, pins, openTalk]);

  // Zoomed in, the pager holds still (the fingers move the picture), the side buttons step aside and the bars go.
  const onZoom = useCallback((now: boolean) => {
    setZoomed(now);
    if (now) setChrome(false);
  }, []);
  const onTap = useCallback(() => setChrome((v) => !v), []);

  // The side buttons: the pager slides there, as a swipe would.
  const turn = (to: number) => {
    if (reducedMotion) pager.current?.setPageWithoutAnimation(to);
    else pager.current?.setPage(to);
  };

  return (
    <View style={styles.screen}>
      <StatusBar style="light" hidden={!chrome} animated />
      {/* Black under the pages: a screen of the stack, nothing of the one under it shows through as it is pulled. */}
      <View style={[StyleSheet.absoluteFill, styles.black]} />
      <PagerView
        ref={pager}
        // As wide as the screen and the gap: each page holds its picture at the screen's width, the gap's black on
        // either side, seen only as they slide.
        style={[styles.pager, { width: width + GAP, marginLeft: -GAP / 2 }]}
        initialPage={first}
        scrollEnabled={!zoomed && !holding}
        overdrag
        offscreenPageLimit={1}
        onPageSelected={(e) => {
          setIndex(Math.round(e.nativeEvent.position));
          setZoomed(false);
        }}
        onPageScrollStateChanged={(e) => setPaging(e.nativeEvent.pageScrollState !== "idle")}
      >
        {files.map((f, i) => (
          <View key={`${f.id}@${f.version ?? ""}`} style={styles.page} collapsable={false}>
            {/* The one in sight and one each side: they load as they come near. */}
            {Math.abs(i - index) <= 1 ? (
              <Page
                id={f.id}
                {...(f.version !== undefined ? { version: f.version } : {})}
                {...(f.view ? { view: f.view } : {})}
                screen={screen}
                bars={bars}
                active={i === index}
                focused={focused}
                paging={paging}
                pullX={pullX}
                pullY={pullY}
                away={away}
                leaving={leaving}
                draft={i === index ? draft : null}
                videoClock={videoClock}
                chrome={chrome}
                restTick={restTick}
                drag={drag}
                onChrome={setChrome}
                onHold={setHolding}
                onTap={onTap}
                onZoom={onZoom}
                onClose={close}
                onPin={openPin}
                onMark={markHere}
              />
            ) : null}
          </View>
        ))}
      </PagerView>

      <ViewerBars
        detail={detail}
        index={index}
        count={files.length}
        chrome={chrome}
        zoomed={zoomed}
        drag={drag}
        screenHeight={height}
        onClose={close}
        onTurn={turn}
        onLine={openLine}
        onBars={setBars}
        onTouch={touched}
      />
    </View>
  );
}

/**
 * One page: a picture (`ZoomPicture`) or a video (`PageVideo`, the whole screen under the bars, playing while in sight,
 * a tap on it going to its player) and, on the one in sight at 1×, the pull to close, there from the first frame: a
 * page still loading, or one that couldn't, is swiped away as a picture is. The picture stays under the finger
 * (`pulledPlacement`) and can be caught again while it springs back; let go, where it would come to rest decides
 * (`pullCloses`), and it leaves or springs back from the speed it was let go at. A picture's open comments are pinned
 * on it (ADR 0208): a tap on a pin opens its message, a touch held on the picture marks that point (`onMark`, the
 * draft's pin on it), any other tap shows or hides the bars.
 */
function Page({
  id,
  version,
  view,
  screen,
  bars,
  active,
  paging,
  pullX,
  pullY,
  away,
  leaving,
  draft,
  videoClock,
  focused,
  chrome,
  restTick,
  drag,
  onChrome,
  onHold,
  onTap,
  onZoom,
  onClose,
  onPin,
  onMark,
}: {
  id: string;
  version?: number;
  /** A picture or a video, when the place it opened from knew: drawn at once, before its details load. */
  view?: MediaView;
  screen: Size;
  bars: { top: number; bottom: number };
  active: boolean;
  paging: boolean;
  pullX: SharedValue<number>;
  pullY: SharedValue<number>;
  away: SharedValue<number>;
  leaving: SharedValue<boolean>;
  /** The comment being written about a point of this page's picture: its pin, on the page in sight. */
  draft: MediaPin | null;
  /** Where the page in sight tells the moment its video is at. */
  videoClock: MutableRefObject<(() => number) | null>;
  /** The viewer is the screen in front (nothing pushed over it): its video plays only then. */
  focused: boolean;
  /** The bars show: a video's controls show and rest with them. */
  chrome: boolean;
  restTick: number;
  drag: Readonly<SharedValue<number>>;
  onChrome: (shown: boolean) => void;
  onHold: (holding: boolean) => void;
  onTap: () => void;
  onZoom: (zoomed: boolean) => void;
  onClose: () => void;
  onPin: (messageId: string) => void;
  onMark: (where: { mark: Mark; time?: number }) => void;
}) {
  const orgId = useOrgId();
  const { reducedMotion } = useTheme();
  const artifact = useArtifact(orgId, id, version);
  const info = artifact.data ? fileInfo(artifact.data) : null;
  // Known from where it opened, else once its details load (a picture when they can't).
  const video = info ? info.view === "video" : view ? view === "video" : artifact.isError ? false : null;
  // A picture as its message drew it: the copy already on the phone, with no link to wait for, else the link the
  // message or the Drive holds. A video reads its own (`PageVideo`).
  const picture = usePicture(orgId, video ? null : id, version);
  // The server's small copy a tile drew of it (a Drive card's): there at once, under the whole picture until that is
  // drawn over it, with no spinner meanwhile.
  const [standIn] = useState(() => standInOf(id, version));
  const [whole, setWhole] = useState(false);
  const onDrawn = useCallback(() => {
    // A frame later, so the whole picture is on screen before the one under it goes.
    requestAnimationFrame(() => setWhole(true));
  }, []);
  const [zoomed, setZoomed] = useState(false);
  const zoomChanged = useCallback(
    (now: boolean) => {
      setZoomed(now);
      if (active) onZoom(now);
    },
    [active, onZoom],
  );
  // Its open comments' pins, on a picture (ADR 0208).
  const pins = useMediaPins(mediaKindOfArtifact(artifact.data) === "image" ? artifact.data : undefined);
  const shownPins = useMemo(() => picturePins(pins), [pins]);
  const tapped = useCallback(
    (at: PictureTap) => {
      // A pin under the finger opens its message; anywhere else the bars come and go.
      const pin = pinUnder(shownPins, at);
      if (pin) onPin(pin.messageId);
      else onTap();
    },
    [shownPins, onPin, onTap],
  );
  const held = useCallback(
    (at: PictureTap) => {
      const mark = pointMark(at);
      if (mark) onMark({ mark });
    },
    [onMark],
  );
  // A comment's line about a moment of this video opened it: it starts there, once.
  const waiting = useRevealFor(id);
  const [startAt, setStartAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!waiting || video === null) return;
    if (video && waiting.selection.time !== undefined) setStartAt(waiting.selection.time);
    takeReveal(id);
  }, [waiting, video, id]);
  // Where a pull caught mid-spring started from, so the picture stays under the finger; the spot the finger took, from
  // the picture's center, which the picture shrinks around; and how much of it shows (it fades out with reduced motion).
  const from = useSharedValue({ x: 0, y: 0 });
  const grab = useSharedValue({ x: 0, y: 0 });
  const shown = useSharedValue(1);
  const pull = usePanGesture({
    enabled: active && !zoomed && !paging,
    activeOffsetY: [-10, 10],
    failOffsetX: [-10, 10],
    maxPointers: 1,
    onActivate: (e) => {
      "worklet";
      const resting = Math.abs(pullX.value) < 0.5 && Math.abs(pullY.value) < 0.5;
      cancelAnimation(pullX);
      cancelAnimation(pullY);
      from.value = { x: pullX.value, y: pullY.value };
      // From rest, where the finger is (in the window, as the picture fills it). Caught mid-spring, the spot it took
      // before, so the picture doesn't jump.
      if (resting)
        grab.value = {
          x: e.absoluteX - e.translationX - screen.width / 2,
          y: e.absoluteY - e.translationY - screen.height / 2,
        };
    },
    onUpdate: (e) => {
      "worklet";
      if (leaving.value) return;
      pullX.value = from.value.x + e.translationX;
      pullY.value = from.value.y + e.translationY;
    },
    onDeactivate: (e) => {
      "worklet";
      if (leaving.value) return;
      const travel = from.value.y + e.translationY;
      if (pullCloses(travel, e.velocityY, screen.height)) {
        leaving.value = true;
        if (reducedMotion) shown.value = withTiming(0, FADE_OUT);
        else {
          const direction = pullDirection(travel, e.velocityY);
          // The picture follows the finger 1:1 up and down, so the finger's speed is its own.
          away.value = withSpring(direction * screen.height, {
            ...AWAY_SPRING,
            velocity: awaySpeed(direction, e.velocityY),
          });
        }
        scheduleOnRN(onClose);
        return;
      }
      pullX.value = withSpring(0, { ...BACK_SPRING, velocity: e.velocityX });
      pullY.value = withSpring(0, { ...BACK_SPRING, velocity: e.velocityY });
    },
  });
  const placed = useAnimatedStyle(() => {
    if (!active) return { opacity: 1, transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] };
    const at = pulledPlacement(pullX.value, pullY.value, screen, grab.value);
    return {
      opacity: shown.value,
      transform: [{ translateX: at.x }, { translateY: at.y + away.value }, { scale: at.scale }],
    };
  });
  // A video's page: a tap goes to its player (`ViewerVideo`: the controls, then pause), else the bars come and go.
  const videoTap = useRef<(() => void) | null>(null);
  const tappedVideo = useCallback(() => {
    if (videoTap.current) videoTap.current();
    else onTap();
  }, [onTap]);
  const tap = useTapGesture({
    enabled: active && !paging,
    onDeactivate: (e) => {
      "worklet";
      if (e.canceled || leaving.value) return;
      scheduleOnRN(tappedVideo);
    },
  });
  // A finger that moves first is the pull; one lifted before it moved, the tap.
  const pullOrTap = useExclusiveGestures(pull, tap);
  const key = `${id}@${version ?? "latest"}`;
  if (video)
    return (
      <PageVideo
        id={id}
        {...(version !== undefined ? { version } : {})}
        name={info?.name ?? ""}
        active={active && focused}
        startAt={startAt}
        videoClock={videoClock}
        chrome={chrome}
        restTick={restTick}
        barsBottom={bars.bottom}
        drag={drag}
        tapRef={videoTap}
        onChrome={onChrome}
        onHold={onHold}
        layout={(surface, controls) => (
          <View style={screen}>
            {/* The picture moves under the pull; its controls stay with the bars, fading as they do. */}
            <Animated.View style={[screen, placed]}>
              <GestureDetector gesture={pullOrTap}>
                <View style={screen} collapsable={false}>
                  {surface}
                </View>
              </GestureDetector>
            </Animated.View>
            {controls}
          </View>
        )}
      />
    );
  return (
    <Animated.View style={[screen, placed]}>
      {standIn && !whole && !video ? (
        <Image
          source={standIn}
          contentFit="contain"
          transition={0}
          accessible={false}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      {video === false && picture.source ? (
        <ZoomPicture
          source={picture.source}
          cacheKey={key}
          screen={screen}
          pull={pull}
          enabled={!paging}
          active={active}
          onTap={tapped}
          onLongPress={active ? held : undefined}
          onZoom={zoomChanged}
          onRetry={picture.retry}
          onSourceError={picture.onError}
          onDrawn={onDrawn}
          standIn={standIn !== null}
          overlay={
            shownPins.length > 0 || draft
              ? (zoom) => <PicturePins pins={shownPins} zoom={zoom} draft={draft} />
              : undefined
          }
        />
      ) : (
        <GestureDetector gesture={pull}>
          <View style={screen} collapsable={false}>
            <PageWait
              failed={picture.failed}
              retrying={picture.retrying}
              standIn={standIn !== null && !video}
              onRetry={() => {
                picture.retry();
                if (artifact.isError) void artifact.refetch();
              }}
            />
          </View>
        </GestureDetector>
      )}
    </Animated.View>
  );
}

/**
 * A video's page: our player (`ViewerVideo`) over the whole screen, under the bars, from a link of its own read once
 * (`once`), so the app coming back to the front, or a new link anywhere, never starts it over. A player is mounted only
 * while its page is in sight (`active`): out of sight its cover shows, and back in sight it goes on from where it was,
 * playing if it played. One this phone can't play says so (it can still be sent, shared or opened in the Drive below).
 * Its controls show and rest with the bars (`chrome`, `restTick`: any touch on them); in sight, it tells the viewer the
 * moment it is at (`videoClock`), which the line of its conversation opens about once it has played (ADR 0208), and
 * goes to a comment's moment (`startAt`). In the lightbox, `handed` is what its tile in the message holds: the cover it
 * showed, its link while that has life ahead (the player starts from it at once) and its moment. `layout` places the
 * picture and the controls (the page that moves under a pull, and the controls over it).
 */
export function PageVideo({
  id,
  version,
  name,
  active,
  startAt,
  videoClock,
  handed,
  chrome,
  restTick,
  barsBottom,
  drag,
  tapRef,
  onChrome,
  onHold,
  onMoment,
  layout,
}: {
  id: string;
  version?: number | undefined;
  name: string;
  active: boolean;
  /** The moment it starts from (a comment's). */
  startAt: number | undefined;
  videoClock: MutableRefObject<(() => number) | null>;
  handed?:
    | {
        source: { uri: string; headers?: Record<string, string> } | null;
        frame: VideoThumbnail | null;
        moment: VideoMoment | null;
      }
    | undefined;
  chrome: boolean;
  restTick: number;
  /** How tall the bottom bar is: the controls sit just over it. */
  barsBottom: number;
  drag: Readonly<SharedValue<number>>;
  /** Where the page's tap on the picture goes while a player is mounted. */
  tapRef: MutableRefObject<(() => void) | null>;
  onChrome: (shown: boolean) => void;
  onHold: (holding: boolean) => void;
  /** Where it was left and whether it played, as it changes (the lightbox gives it back to the tile). */
  onMoment?: ((moment: VideoMoment) => void) | undefined;
  layout: (surface: ReactNode, controls: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const { width } = useWindowDimensions();
  // The tile's link failed to play: a link of its own instead, before saying it can't play.
  const [ownLink, setOwnLink] = useState(false);
  const fromTile = handed?.source && !ownLink ? handed.source : null;
  // A link of its own only when the tile handed none (opened from the Drive, a link, a notice, or an old link).
  const link = useRemoteFile(orgId, fromTile ? null : id, version, { once: true });
  // Its player: the moment it is at, read when its conversation opens.
  const player = useRef<Player | null>(null);
  const ownPlayer = useCallback((p: Player | null) => {
    player.current = p;
  }, []);
  useEffect(() => {
    if (!active) return;
    const read = () => {
      try {
        return player.current?.currentTime ?? 0;
      } catch {
        // Released with its page.
        return 0;
      }
    };
    videoClock.current = read;
    return () => {
      if (videoClock.current === read) videoClock.current = null;
    };
  }, [active, videoClock]);
  const [unplayable, setUnplayable] = useState(false);
  const source = useMemo(
    () => fromTile ?? (link.data ? { uri: link.data.uri, headers: link.data.headers } : null),
    [fromTile, link.data],
  );
  // The cover its message showed: it opens on it, never on black, while the player gets ready.
  const poster = handed?.frame ?? keptStill(pictureKey(id, version));
  // Where its player starts each time its page comes in sight, and whether it plays: the tile's moment first, else from
  // the start, playing; then where it was left. A comment's moment moves it there.
  const last = useRef<VideoMoment>(handed?.moment ?? { time: 0, playing: true });
  const jumped = useRef<number | undefined>(undefined);
  if (startAt !== undefined && startAt !== jumped.current) {
    jumped.current = startAt;
    last.current = { time: startAt, playing: last.current.playing };
  }
  const keep = useCallback(
    (moment: VideoMoment) => {
      last.current = moment;
      onMoment?.(moment);
    },
    [onMoment],
  );
  const cover = poster ? (
    <Image source={poster} contentFit="contain" transition={0} accessible={false} style={StyleSheet.absoluteFill} />
  ) : null;
  if (unplayable)
    return layout(
      <View style={[StyleSheet.absoluteFill, styles.center, styles.cantPlay]}>
        <Icon name="play" size={30} color={DIM} />
        <Text variant="footnote" style={[styles.cantPlayText, { color: DIM }]}>
          {t("mobile.files.video.cantPlay")}
        </Text>
      </View>,
      null,
    );
  if (!source)
    return layout(
      <>
        {link.isError ? null : cover}
        <PageWait icon="play" failed={link.isError} retrying={link.isFetching} onRetry={() => void link.refetch()} />
      </>,
      null,
    );
  // Out of sight: its cover, and no player.
  if (!active) return layout(cover, null);
  return (
    <ViewerVideo
      key={`${id}@${version ?? "latest"}${fromTile ? "" : ":own"}`}
      source={source}
      name={name}
      startAt={last.current.time}
      autoPlay={last.current.playing}
      jumpTo={startAt}
      poster={poster}
      onFailed={() => (fromTile ? setOwnLink(true) : setUnplayable(true))}
      onMoment={keep}
      onPlayer={ownPlayer}
      shown={chrome}
      onShown={onChrome}
      restTick={restTick}
      onHold={onHold}
      tapRef={tapRef}
      barWidth={width - SCREEN_X * 2}
      layout={(surface, bar) =>
        layout(
          surface,
          <VideoChrome visible={chrome} drag={drag} bottom={barsBottom}>
            {bar}
          </VideoChrome>,
        )
      }
    />
  );
}

/**
 * The viewer's bars over its pictures, the same wherever it opens (its screen, and the lightbox a message's pictures
 * open in): × with the name and its line on top (on Android Material's app bar: the back arrow, the name at its
 * start), ‹ › on the sides (gone while zoomed in, as the swipe is), and at the
 * bottom the file's conversation line (ADR 0208) over its actions, the file's only ones (no "…" repeating them). They
 * fade with a tap, and while a picture is pulled (`drag`). `onBars`: how tall the top and bottom bars are (a video's
 * controls sit just over the bottom one). `onTouch`: any touch on them (a playing video's controls rest with them, from
 * the last one). `onDrive`: "View in Drive" goes through it (the lightbox steps aside once the Drive is in front).
 */
export function ViewerBars({
  detail,
  index,
  count,
  chrome,
  zoomed,
  drag,
  screenHeight,
  onClose,
  onTurn,
  onLine,
  onDrive,
  onBars,
  onTouch,
}: {
  detail: ArtifactDetail | undefined;
  index: number;
  count: number;
  chrome: boolean;
  zoomed: boolean;
  drag: Readonly<SharedValue<number>>;
  /** The height the viewer has (‹ › stand in its middle). */
  screenHeight: number;
  onClose: () => void;
  onTurn: (to: number) => void;
  onLine: () => void;
  onDrive?: ((go: () => void) => void) | undefined;
  onBars: (update: (bars: { top: number; bottom: number }) => { top: number; bottom: number }) => void;
  onTouch?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const savedWhen = useSavedWhen();
  const insets = useSafeAreaInsets();
  // Folded like a book (ADR 0212), the bottom bar's line and actions keep to the half past the fold; the buttons at
  // the screen's edges stay where they are.
  const foldSide = useFoldRoom();
  const actions = useFileActions(detail);
  const talkFile = mediaKindOfArtifact(detail) ? detail : undefined;
  const info = detail ? fileInfo(detail) : null;
  const author = detail ? dir.nameOf(detail.createdBy) : "";
  const meId = useMeId() ?? "";
  // Who sees a private file, early on its one line (a narrow bar cuts the line's end): Compartilhar below changes it.
  const who = (detail && whoSees(t, detail, dir.nameOf, meId)) ?? "";
  const place = count > 1 ? t("mobile.files.place", { index: index + 1, count }) : "";
  const sub = detail
    ? [place, who, author, savedWhen(savedAt(detail))].filter(Boolean).map(keepWhole).join(" · ")
    : keepWhole(place);
  const prev = pageStep(index, -1, count);
  const next = pageStep(index, 1, count);
  return (
    <>
      <Chrome
        visible={chrome}
        drag={drag}
        onTouch={onTouch}
        style={
          ANDROID
            ? [styles.top, styles.appBar, { paddingTop: insets.top, minHeight: insets.top + APP_BAR }]
            : [styles.top, { paddingTop: insets.top + 8 }]
        }
        onHeight={(top) => onBars((b) => (b.top === top ? b : { ...b, top }))}
      >
        {/* A shade behind the bar, fading into the picture past it: the name and × read over any picture, and the
            picture's edge melts into the black above it instead of meeting it in a line. */}
        <LinearGradient pointerEvents="none" colors={SHADE_DOWN} locations={SHADE_STOPS} style={styles.shadeTop} />
        {ANDROID ? (
          // Android: Material 3's small app bar over the picture, the way back at its start (the arrow, as every
          // pushed screen's) and the name after it from 56, at the bar's start, its line under it. No "…": the file's
          // actions are the row at the bottom.
          <>
            <BackArrow label={t("mobile.common.back")} onPress={onClose} />
            <View style={styles.titleStart}>
              <Text
                variant="title2"
                style={[styles.titleLarge, { color: WHITE }]}
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {info?.name ?? ""}
              </Text>
              {sub ? (
                <Text variant="footnote" style={[styles.labelMedium, { color: DIM }]} numberOfLines={1}>
                  {sub}
                </Text>
              ) : null}
            </View>
          </>
        ) : (
          <>
            {/* × on the left: the file's actions are the row at the bottom, never repeated in a "…" here. */}
            <Round icon="x" label={t("mobile.common.close")} onPress={onClose} />
            {/* The name and its line in the bar's middle, as a pushed screen's title and subtitle: one line each, a
                long name shortened in its middle so its end (the kind of file) stays. */}
            <View style={styles.title}>
              <Text variant="body" style={[styles.bold, { color: WHITE }]} numberOfLines={1} ellipsizeMode="middle">
                {info?.name ?? ""}
              </Text>
              {sub ? (
                <Text variant="footnote" style={[styles.titleLine, { color: DIM }]} numberOfLines={1}>
                  {sub}
                </Text>
              ) : null}
            </View>
            {/* A space as wide as the ×, so the title stands in the screen's middle: the conversation's one way in is
                its line at the bottom (ADR 0208). */}
            <View pointerEvents="none" style={styles.round} />
          </>
        )}
      </Chrome>

      {count > 1 ? (
        <Chrome
          visible={chrome && !zoomed}
          drag={drag}
          onTouch={onTouch}
          style={[styles.sides, { top: screenHeight / 2 - ROUND / 2 }]}
        >
          {prev !== null ? (
            <View style={[styles.side, { left: insets.left + 12 }]}>
              <Round icon="left" label={t("mobile.files.previous")} plate={SCRIM} onPress={() => onTurn(prev)} />
            </View>
          ) : null}
          {next !== null ? (
            <View style={[styles.side, { right: insets.right + 12 }]}>
              <Round icon="right" label={t("mobile.files.next")} plate={SCRIM} onPress={() => onTurn(next)} />
            </View>
          ) : null}
        </Chrome>
      ) : null}

      <Chrome
        visible={chrome}
        drag={drag}
        onTouch={onTouch}
        style={[styles.bottom, { paddingBottom: insets.bottom + 14 }, foldSide ? padPastFold(foldSide, 0) : {}]}
        onHeight={(bottom) => onBars((b) => (b.bottom === bottom ? b : { ...b, bottom }))}
      >
        <LinearGradient pointerEvents="none" colors={SHADE_UP} locations={SHADE_STOPS} style={styles.shadeBottom} />
        {/* The file's conversation over its actions, as under a live file: a tap pushes it over the viewer. */}
        {talkFile ? <FileTalkLine file={talkFile} bare onOpen={onLine} /> : null}
        <View style={styles.actions}>
          {detail?.inDrive !== false ? (
            <Action icon="person" label={t("share.button")} disabled={!detail} onPress={actions.shareSheet} />
          ) : null}
          <Action
            icon="share"
            label={t("mobile.files.sendCopy")}
            busy={actions.busy === "share"}
            disabled={!detail}
            onPress={actions.share}
          />
          <Action
            icon="photos"
            label={t("mobile.files.savePhotos")}
            busy={actions.busy === "photos"}
            disabled={!detail}
            onPress={actions.savePhotos}
          />
          <Action
            icon="drive"
            label={t("mobile.files.drive")}
            disabled={!detail}
            onPress={() => {
              if (onDrive) onDrive(actions.drive);
              else actions.drive();
            }}
          />
        </View>
      </Chrome>
    </>
  );
}

/**
 * The bars: fade with a tap, and while the picture is dragged away. `onHeight`: how tall the bar is; `onTouch`: a
 * finger landed on it.
 */
export function Chrome({
  visible,
  drag,
  style,
  onHeight,
  onTouch,
  children,
}: {
  visible: boolean;
  drag: Readonly<SharedValue<number>>;
  style: object[];
  onHeight?: (height: number) => void;
  onTouch?: (() => void) | undefined;
  children: ReactNode;
}) {
  const shown = useSharedValue(1);
  useEffect(() => {
    shown.value = withTiming(visible ? 1 : 0, { duration: 180 });
  }, [visible, shown]);
  const anim = useAnimatedStyle(() => ({
    opacity: shown.value * (1 - Math.min(Math.abs(drag.value) / 80, 1)),
  }));
  return (
    <Animated.View
      pointerEvents={visible ? "box-none" : "none"}
      style={[...style, anim]}
      onTouchStart={onTouch}
      {...(onHeight ? { onLayout: (e: LayoutChangeEvent) => onHeight(Math.round(e.nativeEvent.layout.height)) } : {})}
    >
      {children}
    </Animated.View>
  );
}

/**
 * A video's controls in the viewer: over the picture just above the bottom bar (`bottom`, its height), on the screen's
 * sides (kept past a book fold, as the bar under them), coming and going with the bars and fading under a pull.
 */
export function VideoChrome({
  visible,
  drag,
  bottom,
  children,
}: {
  visible: boolean;
  drag: Readonly<SharedValue<number>>;
  bottom: number;
  children: ReactNode;
}) {
  const foldSide = useFoldRoom();
  // Dark from the controls' middle down to the screen's foot (over the bottom bar's own shade, so no edge shows where
  // they meet), fading out well above them: the controls read over any video.
  const middle = (VIDEO_SHADE_PAST + TALK_LINE_H / 2) / (VIDEO_SHADE_PAST + TALK_LINE_H + bottom);
  return (
    <Chrome
      visible={visible}
      drag={drag}
      style={[styles.videoBar, { bottom }, foldSide ? padPastFold(foldSide, SCREEN_X) : {}]}
    >
      <LinearGradient
        pointerEvents="none"
        colors={VIDEO_SHADE}
        locations={[0, Math.min(0.9, middle), 1]}
        style={[styles.videoShade, { bottom: -bottom }]}
      />
      {children}
    </Chrome>
  );
}

/**
 * Android's way back from the viewer: Material 3's navigation icon, the arrow as an icon button with no plate (the
 * shade behind the bar keeps it readable), 48 to the touch with an icon button's 40 ripple.
 */
function BackArrow({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      android_ripple={rippleOf(RIPPLE, { borderless: true, radius: 20 })}
      style={styles.navIcon}
    >
      <Icon name="back" size={24} color={WHITE} />
    </Pressable>
  );
}

/** A round button over the picture, on its light plate. */
export function Round({
  icon,
  label,
  onPress,
  disabled = false,
  plate = PLATE,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  plate?: string;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      style={[styles.round, { backgroundColor: plate }]}
      contentStyle={styles.center}
    >
      <Icon name={icon} size={20} color={WHITE} />
    </PressScale>
  );
}

export function Action({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <PressScale
      to={0.92}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled }}
      style={styles.action}
      contentStyle={styles.actionIn}
    >
      <View style={[styles.circle, { backgroundColor: PLATE }]}>
        {busy ? <ActivityIndicator color={WHITE} /> : <Icon name={icon} size={20} color={WHITE} />}
      </View>
      <Text variant="caption" style={[styles.bold, styles.actionLabel, { color: WHITE }]} numberOfLines={2}>
        {label}
      </Text>
    </PressScale>
  );
}

/** The bars' shade: dark under their words, gone past them (it fades with the bars). */
export const SHADE_DOWN = ["rgba(0,0,0,0.72)", "rgba(0,0,0,0.4)", "rgba(0,0,0,0)"] as const;
export const SHADE_UP = ["rgba(0,0,0,0)", "rgba(0,0,0,0.4)", "rgba(0,0,0,0.78)"] as const;
export const SHADE_STOPS = [0, 0.55, 1] as const;
/** How far the shade runs past a bar into the picture. */
const SHADE_PAST = 56;
/** The shade behind a video's controls (as tall as the conversation line): how dark under them, how far above. */
const VIDEO_SHADE = ["rgba(0,0,0,0)", "rgba(0,0,0,0.42)", "rgba(0,0,0,0.42)"] as const;
const VIDEO_SHADE_PAST = 96;

/** The bars' and the buttons' styles, shared with the lightbox (`Lightbox`). */
export const viewerStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "transparent" },
  black: { backgroundColor: "#000" },
  pager: { flex: 1 },
  page: { alignItems: "center", justifyContent: "center" },
  // A video's controls, over the picture, on the screen's sides.
  videoBar: { position: "absolute", left: 0, right: 0, paddingHorizontal: SCREEN_X },
  videoShade: { position: "absolute", left: 0, right: 0, top: -VIDEO_SHADE_PAST },
  cantPlay: { gap: 10, paddingHorizontal: 32 },
  cantPlayText: { textAlign: "center" },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingBottom: 10,
  },
  title: { flex: 1, minWidth: 0, alignItems: "center" },
  titleLine: { textAlign: "center" },
  // Android's small app bar (AppBar.kt): 4 at its sides, the 48 arrow, then the title's box with its own 4 each side,
  // so the name starts at 56 and stops 8 short of the end. Title Large (22/28, regular), Label Medium (12/16, medium).
  appBar: { gap: 0, paddingHorizontal: 4, paddingBottom: 0 },
  navIcon: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  titleStart: { flex: 1, minWidth: 0, paddingHorizontal: 4 },
  titleLarge: { fontWeight: "400", letterSpacing: 0 },
  labelMedium: { fontWeight: "500", letterSpacing: 0.5 },
  shadeTop: { position: "absolute", top: 0, left: 0, right: 0, bottom: -SHADE_PAST },
  shadeBottom: { position: "absolute", top: -SHADE_PAST, left: 0, right: 0, bottom: 0 },
  bold: { fontWeight: "600" },
  round: { width: ROUND, height: ROUND, borderRadius: ROUND / 2 },
  center: { alignItems: "center", justifyContent: "center" },
  sides: { position: "absolute", left: 0, right: 0, height: ROUND },
  side: { position: "absolute", top: 0 },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0, paddingTop: 6 },
  actions: { flexDirection: "row", gap: 8, paddingHorizontal: SCREEN_X, paddingTop: 10 },
  // Four actions share the row evenly, a long label on two lines under its circle (a 320-point screen included).
  action: { flex: 1 },
  actionIn: { alignItems: "center", gap: 6 },
  actionLabel: { textAlign: "center" },
  circle: { width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center" },
});

const styles = viewerStyles;
