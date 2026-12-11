import { canTalk, planKeepsOut, writesDm } from "@agenteschat/client/lib/audience";
import type { Wallpaper } from "@agenteschat/client/lib/wallpaper";
import { actionTone } from "@agenteschat/ui/agent/engine";
import { LinearGradient } from "expo-linear-gradient";
import { type ComponentProps, type ComponentRef, type ReactNode, type RefObject, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { KeyboardStickyView, type useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { markChatOpening, PERF_BENCH } from "@/lib/perf-bench";
import { Button, padPastFold, Text, useFoldRoom } from "@/ui";
import { COMPOSER_FIELD, ComposerFloat, type ComposerFloatSlot, useFieldGlass } from "@/ui/Composer";
import { EDGE_BLUR, EdgeBlur } from "@/ui/EdgeBlur";
import { useColors } from "../../shared/hooks";
import { agentLook } from "../../shared/logic";
import { type useAwayAsk, WaitingHereBar } from "../asks";
import { ChatPeek } from "../ChatPeek";
import { DOCK_FADE, WallpaperUnder } from "../ChatWallpaper";
import type { useComposerRequest } from "../composer-request";
import { dockGroundTop } from "../dock-height";
import type { KeyboardValues } from "../list-end";
import { insertRef, refQuery } from "../mentions";
import { NoAiBanner } from "../NoAiBanner";
import type { noAiBanner } from "../no-ai-banner";
import { AgentPlanOwnerOnly } from "../PlanOwnerOnly";
import { AgentLocked, AgentNoDm, UnavailableLines } from "../ReachLines";
import { SelectingBar } from "../SelectingWords";
import type { SelectingStore } from "../selecting";
import { TeamStalledLine } from "../TeamStalledLine";
import { withOpacity } from "../turn";
import type { ListPlacement } from "./ChatList";
import { DOCK_SIDE } from "./constants";
import { ChatComposer, FarGate, ToLatest } from "./parts";
import type { ChatData } from "./useChatData";
import type { ChatRows } from "./useChatRows";
import type { ChatSend } from "./useChatSend";
import type { ConversationActions } from "./useConversationActions";
import type { FollowEnd } from "./useFollowEnd";
import { LineAskBar, LiveTypingLine, LiveWorkingLine } from "./work-line";

const COMPOSER_INPUT_ID = "chat-composer";
/** The box's room over the field (its top padding). */
const BOX_TOP = 6;
/** The ground going up for something over the field, or back down under the field's last line. */
const GROUND_MOVE = { duration: 180, easing: Easing.out(Easing.cubic) };
/**
 * iOS (`EDGE_BLUR`): the conversation's soft edge over the box (`EdgeBlur`), from `EDGE_LEAD` above where its ground
 * starts down to where the ground is solid, so a message blurs on its way under the field instead of going sharp into
 * its glass. Android keeps Material's plain fade.
 */
const EDGE_LEAD = 32;

/** A style handed to an animated view (the capsule's and its neighbours' rest at the dock's sides). */
type AnimatedViewStyle = ComponentProps<typeof Animated.View>["style"];

/**
 * The conversation's dock, riding the keyboard: the agent peeking from behind it, the way back to the latest messages,
 * the "@" picker, and the composer's box with what stands over the field (the connection, a missing AI, who won't
 * answer, a request out of view, who works while there is no conversation yet) or what stands in its place. A
 * conversation shown over the whole window folded like a book keeps the picker and what is in the box to the half past
 * the fold, the box's background still across the screen (ADR 0212); in a pane they stay as they are.
 */
export function ChatDock({
  lift,
  peekAgentId,
  showList,
  settled,
  pull,
  boxHeight,
  far,
  atEnd,
  gap,
  readHold,
  unseen,
  jumpRest,
  toEnd,
  floatRest,
  composerFloat,
  selecting,
  onQuoteText,
  composerRef,
  onComposerBoxLayout,
  bottomPad,
  walled,
  wallSize,
  backdrop,
  keyboardAt,
  banner,
  org,
  notices,
  member,
  awayAsk,
  seeAsk,
  runs,
  lineBase,
  consultData,
  canStop,
  stopRun,
  waitingFirst,
  waitingHere,
  seeWaiting,
  live,
  meId,
  threadId,
  seeConsult,
  openBrowserLine,
  lineStop,
  returnLine,
  dmAgent,
  channel,
  capsuleRest,
  placeholder,
  sendFromField,
  working,
  plusFromField,
  plusAnchor,
  composerMedia,
  channelId,
  prefill,
  captionBack,
  quoteInsert,
  replyAt,
  composerBanner,
  composerAttachments,
  pending,
  canAttach,
  longFromField,
  mentionCard,
  onType,
  onText,
  onFocusField,
  orgId,
  dmAgentId,
  quote,
  voiceOn,
  afterVoice,
  voiceFromField,
  voiceAsk,
  onRecording,
  admin,
  join,
}: Pick<
  ChatData,
  | "gap"
  | "walled"
  | "backdrop"
  | "org"
  | "notices"
  | "member"
  | "runs"
  | "canStop"
  | "stopRun"
  | "live"
  | "lineStop"
  | "dmAgent"
  | "channel"
  | "working"
  | "dmAgentId"
  | "admin"
  | "join"
> &
  Pick<ChatRows, "lineBase" | "consultData"> &
  Pick<
    FollowEnd,
    "far" | "atEnd" | "readHold" | "unseen" | "toEnd" | "seeAsk" | "waitingFirst" | "waitingHere" | "seeWaiting"
  > &
  Pick<ListPlacement, "peekAgentId" | "pull"> &
  Pick<ConversationActions, "seeConsult" | "openBrowserLine" | "returnLine"> &
  Pick<
    ChatSend,
    | "sendFromField"
    | "plusFromField"
    | "plusAnchor"
    | "composerMedia"
    | "captionBack"
    | "quoteInsert"
    | "replyAt"
    | "composerBanner"
    | "composerAttachments"
    | "pending"
    | "canAttach"
    | "longFromField"
    | "mentionCard"
    | "onType"
    | "onText"
    | "onFocusField"
    | "quote"
    | "voiceOn"
    | "afterVoice"
    | "voiceFromField"
    | "voiceAsk"
    | "onRecording"
  > & {
    lift: number;
    showList: boolean;
    settled: boolean;
    boxHeight: SharedValue<number>;
    jumpRest: AnimatedViewStyle;
    floatRest: AnimatedViewStyle;
    capsuleRest: AnimatedViewStyle;
    composerFloat: ComposerFloatSlot;
    /** A message's words open to select ("Select text"): the bar that copies or quotes them, over the box. */
    selecting: SelectingStore;
    /** "Quote" on the selected passage: into the field as a quote (`useChatSend`'s `quoteText`). */
    onQuoteText: (text: string, messageId: string) => void;
    composerRef: RefObject<ComponentRef<typeof View> | null>;
    onComposerBoxLayout: (e: LayoutChangeEvent) => void;
    bottomPad: number;
    wallSize: { width: number; height: number } | null;
    keyboardAt: ReturnType<typeof useReanimatedKeyboardAnimation>;
    banner: ReturnType<typeof noAiBanner>;
    awayAsk: ReturnType<typeof useAwayAsk>;
    meId: string | null;
    threadId: string | null;
    channelId: string;
    orgId: string;
    placeholder: string;
    prefill: ReturnType<typeof useComposerRequest> | null;
  }) {
  // Measuring builds only: where the dock's part of the screen's first render starts (`perf-bench`).
  if (PERF_BENCH) markChatOpening("dock");
  const { t } = useTranslation();
  const room = useFoldRoom();
  // With an agent, the send button in its color, as its requests' main button (`actionTone`); the ink elsewhere.
  const sendTone = useMemo(() => (dmAgent ? actionTone(agentLook(dmAgent).color) : undefined), [dmAgent]);
  // The field's row as laid out, for the box's ground (`DockBox`); only while the box holds the field.
  const fieldRow = useSharedValue(0);
  const onFieldHeight = useCallback((height: number) => fieldRow.set(height), [fieldRow]);
  const fieldShown =
    !org?.deletion &&
    member &&
    !(dmAgent && (!canTalk(dmAgent) || planKeepsOut(dmAgent))) &&
    channel?.can?.post !== false;
  return (
    <KeyboardStickyView offset={{ opened: lift }} style={styles.composerDock} pointerEvents="box-none">
      {/* First in the dock, so everything in it draws over the face. Unseen until a pull past the end: it
          mounts after the push. */}
      {peekAgentId && showList && settled ? <ChatPeek agentId={peekAgentId} pull={pull} dock={boxHeight} /> : null}
      {/* Right above the composer and its working line, in the same dock: it rides the keyboard with them and
          moves with the box in the same frame when the field grows a line (placed from the box's measured
          height it came a render later). */}
      {showList ? (
        // Far up with nothing new below shows it too: the line's crossing (`far`) redraws the gate alone.
        <FarGate
          far={far}
          away={!atEnd}
          shown={gap || readHold || (!atEnd && (unseen.messages > 0 || unseen.working.length > 0))}
        >
          <Animated.View style={[styles.jumpAt, jumpRest]} pointerEvents="box-none">
            <ToLatest unseen={unseen} onPress={toEnd} />
          </Animated.View>
        </FarGate>
      ) : null}
      {/* The "@" picker, right above the box and outside it: the box's height insets the list, and the picker
          comes and goes with each key typed. */}
      {/* Its rest padding moves on the UI thread with the keyboard; the fold's room is added around it. */}
      <View pointerEvents="box-none" style={room && padPastFold(room, 0)}>
        <Animated.View style={[styles.float, floatRest]} pointerEvents="box-none">
          <SelectingBar store={selecting} onQuote={onQuoteText} />
          <ComposerFloat slot={composerFloat} />
        </Animated.View>
      </View>
      <DockBox
        ref={composerRef}
        onLayout={onComposerBoxLayout}
        bottomPad={bottomPad}
        side={room && padPastFold(room, DOCK_SIDE)}
        wall={walled && wallSize ? { ...backdrop, size: wallSize } : null}
        boxHeight={boxHeight}
        field={fieldShown ? fieldRow : null}
        keyboardAt={keyboardAt}
        lift={lift}
      >
        {banner && !org?.deletion ? <NoAiBanner banner={banner} /> : null}
        {channel?.name === "general" && !threadId && !dmAgentId && !org?.deletion ? <TeamStalledLine /> : null}
        <UnavailableLines notices={notices} />
        {/* A request waiting out of view, with "Ver" (and the working line's stop while one agent works).
            Who is working sits here only while there is no conversation yet: once there is one, it is the
            conversation's last line (`WORK_FOOTER`), scrolling with it. */}
        {member && awayAsk ? (
          <LineAskBar
            away={awayAsk}
            onSee={seeAsk}
            runs={runs}
            consults={lineBase}
            consultData={consultData}
            canStop={canStop}
            onStop={stopRun}
          />
        ) : null}
        {member && waitingFirst ? (
          <WaitingHereBar
            count={waitingHere.length}
            agentId={waitingFirst.asker?.type === "agent" ? waitingFirst.asker.id : null}
            onSee={seeWaiting}
          />
        ) : null}
        {member && !awayAsk && !waitingFirst && !showList ? (
          <LiveWorkingLine
            runs={runs}
            consults={lineBase}
            consultData={consultData}
            onSeeConsult={seeConsult}
            onOpenBrowser={openBrowserLine}
            stop={lineStop}
            rest={returnLine}
          />
        ) : null}
        {/* People typing or recording, right above the composer: never inside the agents' working line. */}
        {member && !awayAsk && !waitingFirst ? (
          <LiveTypingLine typing={live.typing} meId={meId} threadId={threadId} />
        ) : null}
        {org?.deletion ? (
          // Being deleted, it reads as ever and takes no message, nor anyone joining (ADR 0088 §7).
          <Text variant="footnote" tone="muted" style={styles.readOnly}>
            {t("deleting.composer")}
          </Text>
        ) : member && dmAgent && !canTalk(dmAgent) ? (
          <AgentLocked agent={dmAgent} />
        ) : member && dmAgent && !writesDm(org, dmAgent) ? (
          // My roles don't write to agents in DMs (ADR 0085 addendum of 2026-12-02): the history stays readable.
          <AgentNoDm agent={dmAgent} />
        ) : member && dmAgent && planKeepsOut(dmAgent) ? (
          // Its audience takes me, but its plan answers only its owner: why, and the way out, before I write.
          <AgentPlanOwnerOnly agent={dmAgent} />
        ) : member && channel?.can?.post === false ? (
          // The channel's exceptions keep me from sending here (ADR 0134): reading stays open.
          <Text variant="footnote" tone="muted" style={styles.readOnly}>
            {t("channel.perms.readOnlyComposer")}
          </Text>
        ) : member ? (
          <Animated.View style={capsuleRest}>
            <ChatComposer
              placeholder={placeholder}
              onSend={sendFromField}
              working={working}
              // GIFs and stickers in the "+", with the photos, and beside the mic in the empty field.
              onPlus={plusFromField}
              plusAnchor={plusAnchor}
              accent={sendTone}
              media={composerMedia}
              draftKey={threadId ? `${channelId}:${threadId}` : channelId}
              inputNativeID={COMPOSER_INPUT_ID}
              float={composerFloat}
              mentionAt={refQuery}
              insertMention={insertRef}
              prefill={prefill ?? captionBack}
              insert={quoteInsert}
              focusAt={replyAt}
              banner={composerBanner}
              attachments={composerAttachments}
              sendEmpty={pending.length > 0}
              {...(canAttach ? { onLongAsFile: longFromField } : {})}
              mention={mentionCard}
              onType={onType}
              onText={onText}
              onFocusField={onFocusField}
              onFieldHeight={onFieldHeight}
              orgId={orgId}
              channelId={channelId}
              threadId={threadId}
              agentId={dmAgentId}
              replyTo={quote?.id ?? null}
              authorId={meId ?? ""}
              voiceOn={voiceOn}
              onVoiceSent={afterVoice}
              prepareVoice={voiceFromField}
              voiceAsk={voiceAsk}
              onRecording={onRecording}
            />
          </Animated.View>
        ) : (
          <>
            {admin ? (
              <Text variant="footnote" tone="muted" style={styles.readOnly}>
                {t("channel.adminReading")}
              </Text>
            ) : null}
            <Button
              variant="primary"
              wide
              label={t("mobile.chat.join")}
              disabled={join.isPending}
              onPress={() => join.mutate()}
            />
          </>
        )}
      </DockBox>
    </KeyboardStickyView>
  );
}

/**
 * The composer's box: what stands over the field and the field (or what stands in its place), on the conversation's
 * own ground. The conversation fades under the box, no hard edge above it: over a background, into the background
 * itself (`wall`), lined up with the one behind as the keyboard moves the box; without one, a short fade (`DOCK_FADE`),
 * then the page: the first line over the field never sits over words.
 *
 * Where the ground starts: at the box's top. Where the field is glass (iOS 26 and later, `useFieldGlass`),
 * the conversation already runs under the box (its end room is the box's height) and the ground starts lower when
 * nothing stands over the field (`dockGroundTop`): from the top of the field's last line, fading in down it, so the
 * rows passing under the box show through the glass and dissolve as they go under (the system's soft edge under its
 * bars, in the ground's own colors), blurred behind the field itself so their words never read behind the ones typed
 * (`FieldGlass`). A line, a bar or a banner over the field, or no field, takes it back to the box's top and its short
 * fade, a short ease each way. Its own piece, so a preview draws the box the conversation draws.
 */
export function DockBox({
  ref,
  onLayout,
  bottomPad,
  side,
  wall,
  boxHeight,
  field,
  keyboardAt,
  lift,
  children,
}: {
  ref?: RefObject<ComponentRef<typeof View> | null>;
  onLayout?: (e: LayoutChangeEvent) => void;
  /** Under the field: the home indicator's room (part of it hides behind the open keyboard, `lift`). */
  bottomPad: number;
  /** The box's sides past the fold (ADR 0212), when the conversation spans it. */
  side?: StyleProp<ViewStyle>;
  /** The conversation's background and the screen's size it is painted at; null without one. */
  wall: { wallpaper: Wallpaper; strength: number; size: { width: number; height: number } } | null;
  /** The box's height as laid out (`onLayout` sets it). */
  boxHeight: SharedValue<number>;
  /** The field's row height (`Composer`'s `onFieldHeight`); null where the box holds no field. */
  field: SharedValue<number> | null;
  keyboardAt: KeyboardValues;
  lift: number;
  children: ReactNode;
}) {
  const c = useColors();
  const glass = useFieldGlass();
  // Where the ground starts and how long it fades in: the box's top and `DOCK_FADE`, or the field's last line, down it.
  const from = useSharedValue(0);
  const fade = useSharedValue(DOCK_FADE);
  useAnimatedReaction(
    () => (glass && field ? dockGroundTop(boxHeight.get(), field.get(), bottomPad, BOX_TOP, COMPOSER_FIELD) : 0),
    (now, was) => {
      const length = now > 0 ? COMPOSER_FIELD : DOCK_FADE;
      // Something coming over the field or going: eased. The field growing a line: with it, at once.
      if (was === null || was > 0 === now > 0) {
        from.set(now);
        fade.set(length);
      } else {
        from.set(withTiming(now, GROUND_MOVE));
        fade.set(withTiming(length, GROUND_MOVE));
      }
    },
    [glass, field, bottomPad],
  );
  const ground = useAnimatedStyle(() => ({ top: from.get() }));
  const fadeBand = useAnimatedStyle(() => ({ height: fade.get() }));
  const edgeAt = useAnimatedStyle(() => ({ top: from.get() - EDGE_LEAD, height: EDGE_LEAD + fade.get() }));
  return (
    <View ref={ref} onLayout={onLayout} style={[styles.composer, { paddingBottom: bottomPad }, side]}>
      {/* Under the ground: the blur that grows toward the foot; the ground's own fade is its wash. */}
      {EDGE_BLUR ? (
        <Animated.View pointerEvents="none" style={[styles.edge, edgeAt]}>
          <EdgeBlur edge="bottom" color={c.bg} hold={0} wash={false} style={StyleSheet.absoluteFill} />
        </Animated.View>
      ) : null}
      {wall ? (
        <WallpaperUnder
          wallpaper={wall.wallpaper}
          strength={wall.strength}
          width={wall.size.width}
          height={wall.size.height}
          box={boxHeight}
          keyboard={keyboardAt}
          lift={lift}
          from={from}
          fade={fade}
        />
      ) : (
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, ground]}>
          <Animated.View style={fadeBand}>
            <LinearGradient colors={[withOpacity(c.bg, 0), c.bg]} style={styles.grow} />
          </Animated.View>
          <View style={[styles.grow, { backgroundColor: c.bg }]} />
        </Animated.View>
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  edge: { position: "absolute", left: 0, right: 0 },
  composer: { paddingHorizontal: DOCK_SIDE, paddingTop: BOX_TOP },
  readOnly: { textAlign: "center", paddingHorizontal: 16, paddingVertical: 12 },
  composerDock: { position: "absolute", left: 0, right: 0, bottom: 0 },
  // Over the list, at the dock's top right, centered over the capsule's last button (its 6 inset and half its 36)
  // under it; the list under the rest of its row still takes the touches.
  jumpAt: { alignSelf: "flex-end", marginRight: DOCK_SIDE + 4, marginBottom: 10 },
  // The composer's side inset, so the picker and the pills line up with the field under them.
  float: { paddingHorizontal: DOCK_SIDE },
});
