import {
  type Message,
  mayDeleteMessage,
  useApi,
  usePinMessage,
  useResolveComment,
  useToggleReaction,
} from "@agenteschat/client";
import { textOrMedia } from "@agenteschat/client/lib/media";
import { plainLines } from "@agenteschat/ui/markdown";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useCallback, useImperativeHandle, useMemo, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { useScreenReaderOn } from "@/lib/screen-reader";
import { useOrg } from "@/providers/org";
import { Text, useTheme, useToast } from "@/ui";
import { type MenuItem, SystemMenu, SystemMenuActions, SystemMenuPreview } from "@/ui/SystemMenu";
import { useColors, useOrgId } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { CHAT_TEXT_MAX_SCALE, nameInk, QUICK_REACTIONS } from "./logic";
import { useRowLook } from "./look";
import { useRowDirectory, useRowMeId } from "./row-data";
import { useRowEnv } from "./row-env";
import {
  confirmMessageDeletion,
  type MessageAction,
  type MessageActionHands,
  type MessageActionsContext,
  messageActionsOf,
} from "./sheets";

const noop = () => {};
/** The system closes its menu by itself: what runs once it is gone runs now (`MessageMenuFor` waits for it). */
const runNow = (then?: () => void) => then?.();
/** The menu's close not heard (`onClosed`): what waits for it runs anyway after this long. */
const CLOSE_FALLBACK_MS = 700;

/** A message still on its way has no reactions: the server doesn't know it yet. */
const NO_REACTIONS: readonly string[] = [];

/** Taller than this share of the screen, a message's menu shows its start (`MessagePreview`), not the whole of it. */
const TALL_SHARE = 0.36;
/** The lines of its words the preview shows. */
const PREVIEW_LINES = 6;
const PREVIEW_SIDE = 16;
const PREVIEW_MAX = 420;

/** A message's action as the system's menu takes it. */
const menuItemOf = (a: MessageAction): MenuItem => ({
  key: a.key,
  label: a.label,
  icon: a.symbol,
  destructive: a.danger,
  onPress: a.onPress ?? noop,
});

/** The writes a menu's actions make, mounted with its actions (`MenuWrites`). */
type Writes = Pick<MessageActionHands, "toggle" | "pin" | "resolve">;

/**
 * A message's row under the system's menu, with the same actions as the app's sheet (`messageActionsOf`): the
 * conversation wraps every row in it, a message still on its way included (its menu holds only what works before the
 * server has it, copying its words), so the row stays mounted when it turns sent.
 *
 * Built only once a finger lands on the row (`onArm`): the list mounts a row each time it scrolls into view, and each
 * built its actions (their queries, its text's charts), what they read (the words, the directory, the toast, the query
 * client) and the system's menu views that only a hold reads. Until then the row has the menu's frame and nothing in
 * it. A hold starts with the finger landing, and its menu shows half a second later, long after the actions are
 * built. With a screen reader on, every menu is built as its row mounts, since its menu also opens without a touch.
 */
export function MessageMenuFor({ context, children }: { context: MessageActionsContext; children: ReactNode }) {
  const reader = useScreenReaderOn();
  const [touched, setTouched] = useState(false);
  const arm = useCallback(() => setTouched(true), []);
  const armed = touched || reader;
  // "Select text" opens the words in this row's place once the menu is gone: the row drops its menu while its
  // words are selected, and its words take the focus, which the closing menu still holds.
  const afterClose = useRef<(() => void) | null>(null);
  const closed = useCallback(() => {
    const run = afterClose.current;
    afterClose.current = null;
    run?.();
  }, []);
  const afterMenu = useCallback(
    (run: () => void) => {
      afterClose.current = run;
      setTimeout(closed, CLOSE_FALLBACK_MS);
    },
    [closed],
  );
  const menuContext = useMemo<MessageActionsContext>(() => {
    const select = context.onSelectText;
    if (!select) return context;
    return {
      ...context,
      onSelectText: (m) => {
        afterClose.current = () => select(m);
        setTimeout(closed, CLOSE_FALLBACK_MS);
      },
    };
  }, [context, closed]);
  // A message taller than a third of the screen isn't lifted whole: the menu shows its start (`MessagePreview`). Lifted
  // whole, a long one filled the screen and the menu sat over half of it. Measured as the finger lands, each time (its
  // words may have grown since).
  const screen = useWindowDimensions();
  const [tall, setTall] = useState(false);
  const sized = useCallback(
    (size: { height: number }) => setTall(size.height > screen.height * TALL_SHARE),
    [screen.height],
  );
  const previewWidth = Math.min(screen.width - 2 * PREVIEW_SIDE, PREVIEW_MAX);
  return (
    <SystemMenu
      actions={armed ? <BuiltMenu context={menuContext} afterMenu={afterMenu} /> : null}
      preview={armed && tall ? <MessagePreview message={context.message} width={previewWidth} /> : null}
      onArm={armed ? undefined : arm}
      onSize={sized}
      onClosed={closed}
    >
      {children}
    </SystemMenu>
  );
}

/** The menu's actions and their writes, once a finger landed on the row (`MessageMenuFor`). */
function BuiltMenu({ context, afterMenu }: { context: MessageActionsContext; afterMenu: (run: () => void) => void }) {
  const { t } = useRowEnv();
  const orgId = useOrgId();
  const meId = useRowMeId();
  const dir = useRowDirectory();
  const toast = useToast();
  const qc = useQueryClient();
  const api = useApi();
  const { org } = useOrg();
  const writes = useRef<Writes | null>(null);
  const actions = messageActionsOf(context, runNow, {
    t,
    orgId,
    meId,
    dir,
    toast,
    qc,
    toggle: (input, options) => writes.current?.toggle(input, options),
    pin: (input, options) => writes.current?.pin(input, options),
    resolve: (input, options) => writes.current?.resolve(input, options),
    ...(mayDeleteMessage(qc, org, meId, context.message)
      ? {
          confirmDelete: (message) => afterMenu(() => confirmMessageDeletion({ t, toast, qc, orgId }, api, message)),
        }
      : {}),
  });
  return (
    <>
      <MenuWrites messageId={context.message.id} into={writes} />
      <SystemMenuActions
        palette={{
          label: t("mobile.chat.react"),
          items: context.message.local ? NO_REACTIONS : QUICK_REACTIONS,
          onPick: actions.react,
        }}
        groups={actions.groups.map((g) => g.map(menuItemOf))}
      />
    </>
  );
}

/** The menu's writes, mounted with its actions: a row nobody holds never subscribes to them. */
function MenuWrites({ messageId, into }: { messageId: string; into: RefObject<Writes | null> }) {
  const orgId = useOrgId();
  const toggle = useToggleReaction(orgId, messageId).mutate;
  const pin = usePinMessage(orgId).mutate;
  const resolve = useResolveComment(orgId).mutate;
  useImperativeHandle(into, () => ({ toggle, pin, resolve }), [toggle, pin, resolve]);
  return null;
}

/**
 * A long message's start, shown by its menu in place of the whole message: who wrote it and its first lines, in the
 * conversation's text size (its words, else what it holds: "Photo", "File"). Its height is its own, measured.
 */
function MessagePreview({ message: m, width }: { message: Message; width: number }) {
  const { t } = useRowEnv();
  const dir = useRowDirectory();
  const c = useColors();
  const { scheme } = useTheme();
  const look = useRowLook();
  const [height, setHeight] = useState(0);
  const agent = m.author.type === "agent" && m.author.id ? dir.agentById.get(m.author.id) : undefined;
  const name = dir.nameOf(m.author) || t("mobile.chat.someone");
  const words = useMemo(() => {
    const text = textOrMedia(t, m.body, m.meta);
    return plainLines(text).join("\n") || text.trim();
  }, [t, m.body, m.meta]);
  return (
    <SystemMenuPreview width={width} height={height}>
      <View
        onLayout={(e) => setHeight(Math.ceil(e.nativeEvent.layout.height))}
        style={[styles.preview, { width, backgroundColor: c.raised }]}
      >
        <Text
          variant="footnote"
          tone="ink2"
          numberOfLines={1}
          style={[styles.name, agent ? { color: nameInk(agentLook(agent).color, scheme === "dark") } : null]}
        >
          {name}
        </Text>
        <Text
          variant="body"
          tone="ink"
          numberOfLines={PREVIEW_LINES}
          style={look.text}
          maxFontSizeMultiplier={CHAT_TEXT_MAX_SCALE}
        >
          {words}
        </Text>
      </View>
    </SystemMenuPreview>
  );
}

const styles = StyleSheet.create({
  preview: { paddingHorizontal: 16, paddingVertical: 12, gap: 4 },
  name: { fontWeight: "600", fontSize: 14, lineHeight: 19 },
});
