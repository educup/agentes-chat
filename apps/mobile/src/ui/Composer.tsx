import { joinDrafts, tooLongText, tooLongToSend } from "@agenteschat/client/lib/message-length";
import { applyFormat, FORMAT_KINDS, type FormatKind } from "@agenteschat/ui/format";
import { Canvas, Group, Path, Skia, vec } from "@shopify/react-native-skia";
import { BlurView } from "expo-blur";
import {
  type ComponentRef,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Platform,
  Pressable,
  Text as RNText,
  ScrollView,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  type TextStyle,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import {
  GestureDetector,
  useExclusiveGestures,
  useLongPressGesture,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  type EntryExitAnimationFunction,
  Extrapolation,
  FadeIn,
  FadeOut,
  interpolate,
  type SharedValue,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { PixelStop } from "@/agent/PixelMarks";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";
import { TINT_TEXT } from "./Button";
import { FADE_OUT, RISE_IN } from "./entrances";
import { Glass, liquidHere } from "./Glass";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import { PRESS_IN, PRESS_OUT, PressScale } from "./PressScale";
import { type AppColors, withAlpha } from "./palette";
import { TOUCH } from "./rhythm";
import { rippleOf } from "./ripple";
import { systemText } from "./Text";
import { useToast } from "./Toast";
import { useWide } from "./TwoPane";
import { motion, useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

/** The "@" (or, with `sigil: "#"`, the channel) being typed right before the caret. */
export interface ComposerToken {
  start: number;
  query: string;
  sigil?: "#";
}

export interface ComposerMentionState {
  /** What follows "@" ("th"), or "#" when `sigil` says so. */
  query: string;
  sigil?: "#";
  /** Replaces "@th" with "@handle " and puts the caret after it. */
  pick: (handle: string) => void;
}

/**
 * How a message goes while an agent works: "join" reaches it at its next pause (a tap on send), "now"
 * makes it stop what it is doing and read the message at once (the send button held). Without an agent at work it is "join".
 */
export type SendHow = "join" | "now";

/**
 * An agent at work in the conversation: with text, the choice shows (to anyone who writes there); the empty
 * field's button stops it, only for who may stop it (`stop` is left out otherwise).
 */
export interface ComposerWorking {
  stop?: {
    /** The stop button's label ("Parar o Theo"). */
    label: string;
    onStop: () => void;
  };
}

/**
 * The "+" as the attachment panel's anchor (iOS, `AttachPanel`): the panel measures its circle to grow out of it, and
 * its glyph makes way while the panel is open (`out`, 0 → 1).
 */
export interface PlusAnchor {
  ref: RefObject<ComponentRef<typeof View> | null>;
  out: SharedValue<number>;
}

export interface ComposerProps {
  placeholder: string;
  onSend: (text: string, how: SendHow) => void;
  /** Someone is working here (null otherwise). */
  working?: ComposerWorking | null;
  /**
   * The "+" for attachments and actions; left out where there are none (the agent's computer). On iOS a quiet glyph in
   * the capsule, at its start, so the field is one shape; on Android Material's tonal button beside it.
   */
  onPlus?: () => void;
  /**
   * The send button's own fill under white glyphs: in a conversation with an agent, its color for actions
   * (`actionTone`, as its requests' main button). The ink when left out.
   */
  accent?: string | undefined;
  /** The "+" as the attachment panel's anchor (`PlusAnchor`). */
  plusAnchor?: PlusAnchor;
  /**
   * Where the "@"/"#" picker and the formatting bar are drawn when the screen puts them outside the box it measures
   * (`createComposerFloat`, drawn by `ComposerFloat`): they come and go with the keys typed and the words selected, and
   * inside a box whose height insets a list they moved the list (and the field under the finger) each time. Without it
   * they sit at the top of the composer.
   */
  float?: ComposerFloatSlot;
  /** The field's `nativeID` (the chat links it to the keyboard's drag-to-dismiss area). */
  inputNativeID?: string;
  /** While "@…" is typed right before the caret (and the field is focused): the card above the field. */
  mention?: (state: ComposerMentionState) => ReactNode;
  /** The "@" (or "#") token at the caret (`mentionQuery`); the composer doesn't know the rules itself. */
  mentionAt?: (text: string, caret: number) => ComposerToken | null;
  /** The text after a pick (`insertMention`). */
  insertMention?: (text: string, token: ComposerToken, handle: string) => { text: string; caret: number };
  /**
   * Text handed in from another screen ("Falar com o Theo" leaves "@theo " here): put in the field when it is
   * empty, and the field focused. Once per request (`at`). With `join` (a refused message coming back to be
   * changed) it goes in before whatever is being typed, so neither text is lost.
   */
  prefill?: { text: string; at: number; join?: boolean } | null;
  /**
   * An edit at the caret from outside the field ("Citar" puts a quote there): `apply` gets the words and the caret and
   * returns the new words and caret (null: nothing changes), once per request (`at`), and the field is focused.
   */
  insert?: { at: number; apply: (text: string, caret: number) => { text: string; caret: number } | null } | null;
  /** A change here brings the keyboard up ("Responder" on a message). */
  focusAt?: number;
  /** Right above the field ("Respondendo a Ana"). */
  banner?: ReactNode;
  /**
   * What waits to go with the message (photos, videos, files): inside the field on a row of its own across it, over the
   * words and the send button, as the phone's own messages hold them; the send button stays beside the words.
   */
  attachments?: ReactNode;
  /** Something waits above the field to go with the message (photos, files): send shows and sends with no words. */
  sendEmpty?: boolean;
  /**
   * The words are past the length limit (said above the field, the send held): this takes them as a text file
   * instead ("Enviar como arquivo"), and the field empties. Absent where no more files fit: the words say it.
   */
  onLongAsFile?: (text: string) => void;
  /** Each change that leaves text in the field ("está digitando…" for the others; the screen throttles it). */
  onType?: (text: string) => void;
  /** The words on opening (a draft put back) and every change of them after (what the draft names, over the field). */
  onText?: (text: string) => void;
  /** The field took the focus. */
  onFocusField?: () => void;
  /**
   * The field's height as laid out, which is its row's (`COMPOSER_FIELD` on one line, more with more lines or files):
   * the conversation's dock lays the ground under its box from it (`DockBox`).
   */
  onFieldHeight?: (height: number) => void;
  /**
   * Where the words wait when the person leaves before sending (a conversation, a thread): they are back in the field
   * when the person returns, until sent or erased. Kept while the app runs.
   */
  draftKey?: string;
  /** The button in the empty field that opens the GIFs and stickers (null where neither can be sent). */
  media?: { label: string; onPress: () => void } | null;
  /**
   * Voice messages (null where they are off): `mic` in a field with no words (files may wait); while the mic is held,
   * `overlay` covers the field. Hands free or paused, `bar` is the take's row above the field, in the field's own
   * capsule (same height, radius, ring and inset), the field and the "+" stay usable, and the field's send hands the
   * words to `send`, which sends them with the take (and the files) as one message. `above` sits over the row (the
   * slide-to-cancel hint, the recording line).
   */
  voice?: {
    mic: ReactNode | null;
    overlay: ReactNode | null;
    bar: ReactNode | null;
    send: ((text: string) => Promise<boolean>) | null;
    above: ReactNode | null;
    active: boolean;
    /** Goes up each time a take was too short: the field shakes, as a refused entry does. */
    nope?: number;
  } | null;
}

const ANDROID = Platform.OS === "android";
/**
 * iOS 26 and later: the field (the "+" in it) and a voice take's bar are the system's Liquid Glass, as the toolbar's
 * search field is, with what passes under them showing through (`FieldGlass`). On the glass the quiet buttons are plain
 * glyphs, as the system's own field draws its microphone: no disc. The one that acts (send, stop) stays a filled
 * circle. iOS before it and Android keep their surfaces (`fieldSurface`), and so do wide windows (`useFieldGlass`).
 */
const LIQUID = liquidHere;

/**
 * Whether the field stands on the glass here (`LIQUID`): in a phone's window. A wide one (an iPad, the iPhone Duo's
 * inner display, ADR 0212) keeps the raised field.
 */
export function useFieldGlass(): boolean {
  const wide = useWide();
  return LIQUID && !wide;
}

/** The pill's height, and the "+"'s room beside it. */
const FIELD = 48;
/** The field's one-line height: the dock reads where the top of its last line is from it (`dockGroundTop`). */
export const COMPOSER_FIELD = FIELD;
/**
 * The round buttons in the pill (send, stop, the stickers, the mic) and the formatting bar's: 36 on iOS; on Android
 * Material's icon button, a 40dp container in the field's 48 (IconButtonSmallTokens).
 */
const SEND = ANDROID ? 40 : 36;
/** Material's icon in an icon button, 24dp (IconButtonSmallTokens): every glyph of the field's buttons on Android. */
const ANDROID_GLYPH = 24;
/** How far the "+"'s glyph slides as the attachment panel takes its place. */
const PLUS_SLIDE = 12;
/**
 * Space around the send button inside the pill: it sits centered on the first line. It is also the slop that takes the
 * button to the field's 48 under the finger, up to the pill's own edges.
 */
const INSET = (FIELD - SEND) / 2;
/**
 * The slop of a button's own box in the pill, on Android: a touch outside a view's box never reaches what is inside it
 * there, so the box takes the button's slop too, and the field's 48 reach the button (the field holds them).
 */
const BOX_SLOP = ANDROID ? INSET : undefined;
/**
 * The field's ring (the system's separator, so the capsule's edge reads on any ground) and its soft shadow; a voice
 * take's bar wears the same.
 */
const FIELD_SHADOW = (line: string) => `0px 0px 0px 0.5px ${line}, 0px 6px 18px -10px rgba(0, 0, 0, 0.25)`;
/** The field on the glass: nothing of its own over it. */
const GLASS_SURFACE: ViewStyle = {};
/**
 * The surface of the pill, the "+" and a voice take's bar. iOS: raised, with its ring and shadow (`FIELD_SHADOW`); on
 * the glass (`glass`, `useFieldGlass`), none of its own: the glass under it (`FieldGlass`). Android: Material's text
 * field, a tonal fill one step off the page with no elevation (FilledTextFieldTokens), the tone of Android's bars.
 */
const fieldSurface = (colors: AppColors, glass: boolean): ViewStyle =>
  ANDROID
    ? { backgroundColor: colors.chrome }
    : glass
      ? GLASS_SURFACE
      : { backgroundColor: colors.raised, boxShadow: FIELD_SHADOW(colors.separator) };

/** A quiet button's fill in the field (the stickers, the mic at rest): the neutral one, none on the glass. */
export const quietFill = (colors: AppColors, glass: boolean): string => (glass ? "transparent" : colors.chip);
/**
 * The quiet plate of a line over the field (the reply bar, the no-AI line, the stalled team's line): the sunken fill;
 * none on the glass, where they stand on the box's own ground as its other lines do (who is typing, who won't answer),
 * never a dark plate beside the glass. The box's ground goes solid behind whatever stands over the field (`DockBox`),
 * so their words never sit over a message's.
 */
export const linePlate = (colors: AppColors, glass: boolean): ViewStyle | null =>
  glass ? null : { backgroundColor: colors.sunken };
/**
 * What a voice take is drawn on in the field (`useVoiceComposer`): the field's own surface, or none on the glass, which
 * shows through while the field's words are out of sight under the take.
 */
export const takeSurface = (colors: AppColors, glass: boolean): string | null =>
  ANDROID ? colors.chrome : glass ? null : colors.raised;

/**
 * How much of the system's thinnest material lies under the field's glass (`FieldGlass`, expo-blur's 0 to 100): enough
 * that the words of a message passing behind the field never read behind the words typed in it, only its colors, as
 * the system's soft edge blurs what scrolls under its bars. Its tint lifts a dark ground: at 45 the field over the dark
 * page or sky is the tone of the bar's own glass buttons over the same ground (60 read lighter than them, a gray fill);
 * on a light ground it changes next to nothing.
 */
const FROST = 45;

/**
 * The system's Liquid Glass under the pill, the "+", a voice take's bar and the formatting bar where the field stands
 * on it (`on`), as round as they are; nothing elsewhere. Under the glass, cut to the same shape, a blur of what passes
 * behind (`FROST`): the glass alone bent the words of a message passing under the field and left them readable behind
 * the words being typed. Behind what they hold, and it takes no touch: a touch on the field lands where it always did.
 * The glass isn't clipped to its box: its own shadow around it is what sets it off a plain page.
 */
export function FieldGlass({ on, radius }: { on: boolean; radius: number }) {
  const { scheme } = useTheme();
  if (!on) return null;
  return (
    <>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "hidden" }]}>
        <BlurView
          intensity={FROST}
          tint={scheme === "dark" ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight"}
          style={StyleSheet.absoluteFill}
        />
      </View>
      <Glass
        liquid
        interactive={false}
        style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "visible", pointerEvents: "none" }]}
      />
    </>
  );
}

/** Out of sight as a held take comes in (its `FADE_IN`: `motion.base` on the strong ease-out). */
const VEIL_IN = { duration: motion.base, easing: motion.easeOut };
/** Back as the take goes (its `FADE_OUT`: `motion.fast` on the timing's own ease, which a fade out keeps). */
const VEIL_OUT = { duration: motion.fast, easing: Easing.inOut(Easing.quad) };

/**
 * The field's own parts under a take held on the glass (`veiled`), where the take has no surface to cover them: they
 * fade out as the take fades in over them and back in as it fades out, on the take's own timings (`VEIL_IN`,
 * `VEIL_OUT`), each the other's complement, so the two cross and are never drawn over each other whole. At once with
 * Reduce Motion, as the take comes and goes then.
 */
function useVeil(veiled: boolean, reduced: boolean) {
  const shown = useSharedValue(veiled ? 0 : 1);
  useEffect(() => {
    const to = veiled ? 0 : 1;
    shown.set(reduced ? to : withTiming(to, veiled ? VEIL_IN : VEIL_OUT));
  }, [veiled, reduced, shown]);
  const style = useAnimatedStyle(() => ({ opacity: shown.get() }));
  return { shown, style };
}

/** Words left in a conversation's field, by `draftKey`, while the app runs. */
const DRAFTS = new Map<string, string>();

/** How long the send button is held to stop the agent and send; the ring around it fills meanwhile. */
const HOLD_SEND_MS = 600;
/**
 * The ring waits this long before it shows and starts to fill (it still closes at `HOLD_SEND_MS`): a quick tap on send
 * never flashes it.
 */
const RING_DELAY_MS = 120;
/** Around the send button, 4 past it on every side. */
const RING = SEND + 8;
const RING_PATH = (() => {
  // Paths are immutable in this Skia: they are made with a builder.
  const path = Skia.PathBuilder.Make();
  path.addCircle(RING / 2, RING / 2, RING / 2 - 2);
  return path.build();
})();
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
/**
 * The send button comes in from 0.85 and fading, on the strong ease-out with no overshoot, and leaves the same way:
 * it shows dozens of times a conversation, so it is quick and plain. Reduced motion keeps only the fade.
 */
const SEND_MS = 140;
const SEND_FROM = 0.85;
const SEND_IN: EntryExitAnimationFunction = () => {
  "worklet";
  return {
    initialValues: { opacity: 0, transform: [{ scale: SEND_FROM }] },
    animations: {
      opacity: withTiming(1, { duration: SEND_MS, easing: EASE_OUT }),
      transform: [{ scale: withTiming(1, { duration: SEND_MS, easing: EASE_OUT }) }],
    },
  };
};
const SEND_OUT: EntryExitAnimationFunction = () => {
  "worklet";
  return {
    initialValues: { opacity: 1, transform: [{ scale: 1 }] },
    animations: {
      opacity: withTiming(0, { duration: SEND_MS, easing: EASE_OUT }),
      transform: [{ scale: withTiming(SEND_FROM, { duration: SEND_MS, easing: EASE_OUT }) }],
    },
  };
};
const SEND_FADE_IN = FadeIn.duration(SEND_MS);
const SEND_FADE_OUT = FadeOut.duration(SEND_MS);
/** The formatting bar and the sticker button fade in and out; built once, never while the field redraws. */
const BAR_IN = FadeIn.duration(140);
const BAR_OUT = FadeOut.duration(100);
/**
 * The formatting bar's buttons, the send button's size, 4 inside the bar. iOS: 2 apart, their slop above and below
 * only (36 by 44 each). Android: Material's 40dp icon buttons 8 apart with 4 of slop on every side, so each is a 48dp
 * target of its own, touching its neighbours' and never overlapping them, all inside the bar.
 */
const FORMAT_GAP = ANDROID ? 8 : 2;
const FORMAT_SLOP = ANDROID ? 4 : { top: 4, bottom: 4 };
/**
 * "Enviar como arquivo" on Android: its line takes the room of a 48dp target inside its own box, a touch outside the
 * box never reaching it there.
 */
const AS_FILE_PAD = (TOUCH - (systemText("footnote").lineHeight ?? TOUCH)) / 2;

/** Where a composer's floating parts go when the screen draws them outside its measured box (`ComposerProps.float`). */
export interface ComposerFloatSlot {
  get: () => ReactNode;
  set: (node: ReactNode) => void;
  subscribe: (listener: () => void) => () => void;
}

/** A slot for one composer's floating parts, made once per screen (`useState(createComposerFloat)`). */
export function createComposerFloat(): ComposerFloatSlot {
  let node: ReactNode = null;
  const listeners = new Set<() => void>();
  return {
    get: () => node,
    set: (next) => {
      if (next === node) return;
      node = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Draws what the composer put in its slot, where the screen places this: the "@"/"#" picker or the formatting bar. It
 * redraws in the same frame as the composer (the slot is set in a layout effect), so nothing lags the keys.
 */
export function ComposerFloat({ slot }: { slot: ComposerFloatSlot }) {
  const node = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  return <>{node}</>;
}

/** `fn` as of the last render, behind a function that never changes: what it is handed to isn't redrawn for it. */
function useLatest<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

const sameToken = (a: ComposerToken | null, b: ComposerToken | null) =>
  a === b || (a !== null && b !== null && a.start === b.start && a.query === b.query && a.sigil === b.sigil);

/**
 * The field's shake each time `count` goes up (a voice take too short to send): a few points either way, settling,
 * on the UI thread; none with Reduce Motion.
 */
function useShake(count: number, reduced: boolean) {
  const shake = useSharedValue(0);
  useEffect(() => {
    if (!count || reduced) return;
    const step = (to: number, duration: number) => withTiming(to, { duration, easing: Easing.linear });
    shake.set(withSequence(step(-6, 45), step(6, 70), step(-4, 60), step(3, 50), step(0, 45)));
  }, [count, reduced, shake]);
  return useAnimatedStyle(() => ({ transform: [{ translateX: shake.get() }] }));
}

/**
 * The center of the app: one raised capsule that holds everything, the "+" for attachments and actions at its start,
 * the words, then its round buttons at the end: the quiet ones (stickers, the mic) on a neutral fill, the one that acts
 * (send, stop) in ink, or in the agent's color in a conversation with one (`accent`), the only filled circle. One line
 * keeps them all on the same center line; longer text grows the capsule upward and everything stays at the bottom.
 * GIFs and stickers (`media`) have their button at the empty field's end: they go as a message of their own, never
 * with words.
 * Formatting has no button in the row: while words are selected in the field, a bar of them (bold, italic, lists…)
 * shows right over it and writes Markdown around the selection, which stays selected.
 *
 * A key typed redraws the field once, for its words: where the caret went, whether words are selected and the "@"
 * being typed are kept as the keys go and redraw only when what they show changes, and the "+" and the send button
 * are pieces of their own that the words leave alone.
 *
 * While an agent works: the empty field's button is "Parar" (a rounded square), one
 * tap and it stops, no question asked (what it did stays and can continue); with text, a tap on send joins
 * what it is doing and holding the button (a ring of ink fills around it) stops it and sends. A light tap on
 * send (iOS only: Material's sends and picks play nothing on Android), a firm one on stop. The first time words go
 * into an agent's work with a tap, a toast says so, once: a line under the field came and went with the send button
 * and moved the conversation each time.
 *
 * On Android the pill is Material's text field (a tonal fill, no shadow) and its buttons Material's icon buttons: 40dp
 * in the field's 48, 24dp glyphs, the "+" a 40dp tonal circle in its 48 beside it.
 *
 * On iOS 26 and later, in a phone's window, the pill and the formatting bar are the system's Liquid Glass
 * (`useFieldGlass`), as the toolbar's search field, over a blur of what passes behind them (`FieldGlass`): the "+",
 * the stickers and the mic are plain glyphs on it, send and stop the one filled circle.
 */
export function Composer({
  placeholder,
  onSend,
  working = null,
  onPlus,
  plusAnchor,
  accent,
  float,
  inputNativeID,
  mention,
  mentionAt,
  insertMention,
  prefill,
  insert,
  focusAt,
  banner,
  attachments,
  sendEmpty = false,
  onLongAsFile,
  onType,
  onText,
  onFocusField,
  onFieldHeight,
  draftKey,
  media,
  voice,
}: ComposerProps) {
  const { colors, shadows, reducedMotion } = useTheme();
  const { t, i18n } = useTranslation();
  // An empty field is one line high on iOS (`oneLineIos`): emptied from code right after typing, a multiline field
  // kept the height of the words that had gone (its height is measured from the text the native side last reported,
  // and a late report of the old words won over the empty value: an empty five-line field after a long message).
  const { fontScale } = useWindowDimensions();
  const glass = useFieldGlass();
  const emptyCap = Platform.OS === "ios" ? { maxHeight: oneLineIos(fontScale) } : null;
  const toast = useToast();
  const [text, setText] = useState(() => (draftKey ? (DRAFTS.get(draftKey) ?? "") : ""));
  const tooLong = tooLongToSend(text);
  // Every change of the words is the draft too; an empty field leaves none behind.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the conversation the field belongs to
  useEffect(() => {
    if (!draftKey) return;
    if (text.trim()) DRAFTS.set(draftKey, text);
    else DRAFTS.delete(draftKey);
  }, [text]);
  // A draft put back on opening counts too, and so does the screen's own reading changing (agents loaded later).
  useEffect(() => onText?.(text), [text, onText]);
  // The words as the keys left them, and where the caret and the selection are: read by what the next key, a pick or
  // a format does, never drawn themselves. The field's own events keep them current, in whichever order they come.
  const textRef = useRef(text);
  textRef.current = text;
  // A draft put back: the caret at its end, until the field says where it is.
  const caret = useRef(text.length);
  const range = useRef({ start: 0, end: 0 });
  // What is drawn from them, set only when it changes: the "@"/"#" being typed, and whether words are selected.
  const [token, setToken] = useState<ComposerToken | null>(null);
  const tokenRef = useRef<ComposerToken | null>(null);
  const [selecting, setSelecting] = useState(false);
  const selectingRef = useRef(false);
  // A selection the composer sets (after a pick or a format), held until the field reports its own.
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  // Whether the person has held send once or was told how; read the first time it matters.
  const taught = useRef<boolean | null>(null);
  const input = useRef<TextInputInstance | null>(null);

  const retoken = (value: string, at: number) => {
    const next = mentionAt ? mentionAt(value, at) : null;
    if (sameToken(next, tokenRef.current)) return;
    tokenRef.current = next;
    setToken(next);
  };

  const prefillAt = prefill?.at;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per request (its time), whatever the text
  useEffect(() => {
    if (!prefill) return;
    const handed = prefill.text;
    const current = textRef.current;
    const next = prefill.join ? joinDrafts(handed, current) : current.trim() ? current : handed;
    put(next);
    input.current?.focus();
  }, [prefillAt]);
  const insertAt = insert?.at;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per request (its time), whatever the text
  useEffect(() => {
    const next = insert?.apply(textRef.current, caret.current);
    if (!next) return;
    put(next.text, next.caret);
    input.current?.focus();
  }, [insertAt]);
  useEffect(() => {
    if (focusAt) input.current?.focus();
  }, [focusAt]);
  const typed = text.trim().length > 0;
  const take = voice?.send ?? null;
  const has = typed || sendEmpty || Boolean(take);
  // The mic held: the field is the recording, nothing else shows around it.
  const holding = Boolean(voice?.overlay);
  // Held on the glass, where the take has no surface of its own (`takeSurface`): what the field holds goes out of
  // sight under it, as the field's own surface hides it elsewhere, crossing with the take as it comes and goes.
  const veiled = holding && glass;
  const veil = useVeil(veiled, reducedMotion);
  const shownToken = focused && mention ? token : null;
  const stopMode = Boolean(working?.stop) && !has && !voice?.active;
  const button = has || stopMode;
  const mediaButton = media && !has ? media : null;
  // Files waiting don't take it away: a take started then goes with them.
  const mic = voice && !typed ? voice.mic : null;
  // The mic that comes back for the send button (the words sent or erased) comes in as the button does; the one the
  // field opens with is just there.
  const micReturns = useRef(false);
  if (typed) micReturns.current = true;
  // A take too short to send: the field shakes once, as a refused entry does (with the haptic and the line saying so).
  const shakeStyle = useShake(voice?.nope ?? 0, reducedMotion);

  // Words set from here leave no words selected. iOS reports no selection change for text set from code, so what
  // was selected before stayed "selected": the formatting bar floated over the field emptied by a send.
  const unselect = () => {
    if (!selectingRef.current) return;
    selectingRef.current = false;
    setSelecting(false);
  };
  /**
   * New words with the caret at `at` (the end by default), as a pick leaves them, or words handed back (a draft, a take
   * that didn't go): caret, token and selection all follow the new words, which no selection event will report.
   */
  const put = (next: string, at = next.length) => {
    textRef.current = next;
    caret.current = at;
    range.current = { start: at, end: at };
    unselect();
    setText(next);
    setSelection({ start: at, end: at });
    retoken(next, at);
  };
  /**
   * The words went: the field empties, its caret at the start, the focus kept. The caret is set with the words, as
   * `put` does: on iOS a multiline field emptied from code with no selection kept the height of the lines it had (a
   * two-line message left an empty two-line field after it was sent).
   */
  const clear = () => put("", 0);

  const send = (how: SendHow) => {
    const value = textRef.current.trim();
    if (take) {
      if (tooLong) return;
      clear();
      void take(value).then((sent) => {
        if (!sent && value) put(joinDrafts(value, textRef.current));
      });
      return;
    }
    if ((!value && !sendEmpty) || tooLong) return;
    // The tap answers at once (its haptic is the press's): the field emptied and the button gone in this frame. The
    // send itself (the copy in the conversation, which redraws the whole list) follows on the next one: done in the
    // same render, the field waited for the conversation's redraw and the button felt slow on a long conversation.
    clear();
    const joining = working ? how : "join";
    requestAnimationFrame(() => onSend(value, joining));
  };

  const wasTaught = () => {
    taught.current ??= readValueSync(STORED.stopSendTaught) === "1";
    return taught.current;
  };
  const markTaught = () => {
    if (wasTaught()) return;
    taught.current = true;
    writeValueSync(STORED.stopSendTaught, "1");
  };
  const press = () => {
    // Past the limit the words can't go (the line above the field says why and offers the way out): the tap is
    // answered, never met with nothing.
    if (tooLong) {
      haptics.warning();
      return;
    }
    if (has) {
      if (!ANDROID) haptics.light();
      const joins = Boolean(working) && !take;
      send("join");
      // Once ever: the words went into the agent's work, and holding would have stopped it to read them now.
      if (joins && !wasTaught()) {
        markTaught();
        toast({ title: t("mobile.composer.holdToStop"), icon: "send" });
      }
      return;
    }
    if (!working?.stop) return;
    haptics.firm();
    working.stop.onStop();
  };
  // The button held while an agent works here: it stops and reads this at once. The haptic is the hold's own.
  const holdSend = () => {
    send("now");
    markTaught();
  };
  const holdHint = working && has && !take && !tooLong ? t("mobile.composer.holdToStop") : null;
  // The send button keeps these between the keys typed (it is drawn again only for what it shows).
  const onButton = useLatest(press);
  const onHold = useLatest(holdSend);

  const formatting = focused && selecting && !holding;
  const format = useLatest((kind: FormatKind) => {
    if (!ANDROID) haptics.selection();
    const { start, end } = range.current;
    const next = applyFormat(textRef.current, start, end, kind, { link: t("composer.format.linkText") });
    textRef.current = next.value;
    caret.current = next.end;
    range.current = { start: next.start, end: next.end };
    setText(next.value);
    setSelection({ start: next.start, end: next.end });
    retoken(next.value, next.end);
  });

  const pick = useLatest((handle: string) => {
    const at = tokenRef.current;
    if (!at || !insertMention) return;
    if (!ANDROID) haptics.selection();
    const next = insertMention(textRef.current, at, handle);
    put(next.text, next.caret);
  });

  // Over the field, in the screen's slot when it gives one: the formatting bar while words are selected, else the
  // picker while "@…" or "#…" is typed. Each is made again only when what it shows changes, so the keys typed between
  // leave it as it is.
  const formatBar = useMemo(
    () =>
      formatting ? (
        <Animated.View
          entering={reducedMotion ? undefined : BAR_IN}
          exiting={reducedMotion ? undefined : BAR_OUT}
          style={styles.formatBleed}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={styles.formatRow}
          >
            <View
              accessibilityRole="toolbar"
              accessibilityLabel={t("composer.format.toolbar")}
              // On the glass as the field under it (iOS 26 and later), raised elsewhere.
              style={[
                styles.format,
                glass ? null : { backgroundColor: colors.raised, boxShadow: `${shadows.e1}, ${shadows.top}` },
              ]}
            >
              <FieldGlass on={glass} radius={(SEND + 8) / 2} />
              {FORMAT_KINDS.map((kind) => (
                <PressScale
                  key={kind}
                  to={0.9}
                  haptic={false}
                  onPress={() => format(kind)}
                  accessibilityRole="button"
                  accessibilityLabel={t(`composer.format.${kind}`)}
                  // The send button's size: the slop reaches the finger's target without pushing the field.
                  hitSlop={FORMAT_SLOP}
                  style={styles.formatButton}
                >
                  <View style={styles.center}>
                    <Icon name={kind} size={ANDROID ? ANDROID_GLYPH : 20} color={colors.ink2} />
                  </View>
                </PressScale>
              ))}
            </View>
          </ScrollView>
        </Animated.View>
      ) : null,
    [formatting, reducedMotion, colors, shadows, t, format, glass],
  );
  const picker = useMemo(
    () => (shownToken && mention ? mention({ query: shownToken.query, sigil: shownToken.sigil, pick }) : null),
    [shownToken, mention, pick],
  );
  const floating = formatBar ?? picker;
  // Handed to the slot after every draw, in the same frame (a layout effect), and taken back when the field goes.
  useLayoutEffect(() => {
    float?.set(floating);
  });
  useLayoutEffect(() => () => float?.set(null), [float]);

  return (
    <View>
      {float ? null : floating}
      {banner}
      {tooLong ? (
        <View accessibilityRole="alert" style={[styles.tooLong, ANDROID && styles.tooLongCentered]}>
          <RNText
            maxFontSizeMultiplier={CHROME_MAX_SCALE}
            style={[systemText("footnote", weights.regular), { color: colors.danger }]}
          >
            {tooLongText(t, i18n.language, text.trim().length)}
            {onLongAsFile ? "" : ` ${t("channel.tooLong.fix")}`}
          </RNText>
          {onLongAsFile ? (
            // iOS: an 18-point line, 13 of slop around it gives the 44-point target. Android: the line in a 48dp box of
            // its own (`AS_FILE_PAD`), Material's press drawn over it.
            <Pressable
              accessibilityRole="button"
              hitSlop={ANDROID ? undefined : 13}
              android_ripple={rippleOf(colors.ripple)}
              style={ANDROID ? styles.asFile : undefined}
              onPress={() => {
                onLongAsFile(textRef.current.trim());
                clear();
              }}
            >
              <RNText
                maxFontSizeMultiplier={CHROME_MAX_SCALE}
                style={[systemText("footnote", weights.semibold), styles.tooLongAct, { color: colors.ink }]}
              >
                {t("channel.tooLong.asFile")}
              </RNText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {voice?.above ?? null}
      {voice?.bar ? (
        <Animated.View
          entering={reducedMotion ? undefined : RISE_IN}
          exiting={reducedMotion ? undefined : FADE_OUT}
          style={[styles.bar, fieldSurface(colors, glass)]}
        >
          <FieldGlass on={glass} radius={FIELD / 2} />
          {voice.bar}
        </Animated.View>
      ) : null}
      <View style={styles.row}>
        {/* Android: beside the capsule, a circle on the same surface, on the words' last line. */}
        {onPlus && ANDROID ? (
          <PlusButton label={t("mobile.a11y.attach")} onPress={onPlus} glass={glass} anchor={plusAnchor} />
        ) : null}
        <Animated.View
          style={[
            styles.field,
            fieldSurface(colors, glass),
            { paddingLeft: onPlus && !ANDROID ? INSET : 16, paddingRight: button || mediaButton || mic ? INSET : 14 },
            shakeStyle,
          ]}
          // The row's height: the field is its tallest (the "+" is one line of it).
          onLayout={onFieldHeight ? (e) => onFieldHeight(e.nativeEvent.layout.height) : undefined}
        >
          <FieldGlass on={glass} radius={FIELD / 2} />
          {/* What goes with the message: a row of its own across the field, over the words and the send button. */}
          {attachments ? <Animated.View style={[styles.attachRow, veil.style]}>{attachments}</Animated.View> : null}
          {/* iOS: at the capsule's start, on the words' last line, a quiet button as the mic is at its end; under a
              take held on the glass it goes with the words. */}
          {onPlus && !ANDROID ? (
            <Animated.View style={veil.style}>
              <PlusButton inside label={t("mobile.a11y.attach")} onPress={onPlus} glass={glass} anchor={plusAnchor} />
            </Animated.View>
          ) : null}
          {/* The placeholder is ours, on one line (cut with "…"): a long one wrapped and grew the empty field. */}
          <Animated.View style={[styles.inputBox, veil.style]}>
            {!text ? (
              <View style={styles.placeholder} pointerEvents="none">
                <RNText numberOfLines={1} style={[placeholderText, { color: colors.faint }]}>
                  {placeholder}
                </RNText>
              </View>
            ) : null}
            <TextInput
              ref={input}
              {...(inputNativeID ? { nativeID: inputNativeID } : {})}
              value={text}
              onChangeText={(next) => {
                textRef.current = next;
                setText(next);
                retoken(next, caret.current);
                if (next.trim()) onType?.(next);
              }}
              {...(selection ? { selection } : {})}
              // The caret moves with every key: kept, not drawn. Only a change in what shows (the "@" picker, words
              // selected for the formatting bar) redraws the field.
              onSelectionChange={(e) => {
                const { start, end } = e.nativeEvent.selection;
                caret.current = end;
                range.current = { start, end };
                retoken(textRef.current, end);
                if (end > start !== selectingRef.current) {
                  selectingRef.current = end > start;
                  setSelecting(end > start);
                }
                if (selection) setSelection(undefined);
              }}
              multiline
              onFocus={() => {
                setFocused(true);
                onFocusField?.();
              }}
              onBlur={() => setFocused(false)}
              accessibilityLabel={placeholder}
              style={[inputText, styles.inputFill, { color: colors.ink }, text ? null : emptyCap]}
            />
          </Animated.View>
          {mediaButton ? (
            <Animated.View
              entering={reducedMotion ? undefined : BAR_IN}
              exiting={reducedMotion ? undefined : BAR_OUT}
              hitSlop={BOX_SLOP}
              style={styles.sendBox}
            >
              {/* The veil on the button inside: the box's own opacity is its entrance's and its exit's. */}
              <PressScale
                to={0.9}
                onPress={mediaButton.onPress}
                accessibilityRole="button"
                accessibilityLabel={mediaButton.label}
                hitSlop={INSET}
                style={[styles.media, { backgroundColor: quietFill(colors, glass) }, veil.style]}
              >
                <View style={styles.center}>
                  <Icon name="sticker" size={ANDROID ? ANDROID_GLYPH : 20} color={colors.muted} />
                </View>
              </PressScale>
            </Animated.View>
          ) : null}
          {button ? (
            <SendButton
              stop={stopMode}
              label={stopMode && working?.stop ? working.stop.label : t("mobile.a11y.send")}
              onPress={onButton}
              holdHint={holdHint}
              accent={accent}
              onHold={onHold}
              shown={veil.shown}
            />
          ) : null}
          {voice?.overlay ?? null}
          {mic ? (
            <Animated.View
              entering={micReturns.current ? (reducedMotion ? SEND_FADE_IN : SEND_IN) : undefined}
              hitSlop={BOX_SLOP}
              style={styles.micBox}
            >
              {mic}
            </Animated.View>
          ) : null}
        </Animated.View>
      </View>
    </View>
  );
}

/**
 * The "+". On iOS in the capsule (`inside`), at its start: a quiet round button as the mic is at its end, a plain glyph
 * on the glass, so the field reads as one shape and only the send button is filled. On Android beside the capsule, on
 * its surface (`fieldSurface`): Material's 40dp tonal icon button centered in the same 48, which its slop fills. A
 * piece of its own, so the keys typed in the field never draw it again.
 */
const PlusButton = memo(function PlusButton({
  label,
  onPress,
  glass,
  anchor,
  inside = false,
}: {
  label: string;
  onPress: () => void;
  glass: boolean;
  anchor?: PlusAnchor | undefined;
  /** In the capsule (iOS): a quiet round button of the field's own, its glyph in the quiet tone (`quietFill`). */
  inside?: boolean;
}) {
  const { colors } = useTheme();
  const out = anchor?.out;
  // The glyph makes way for the panel growing out of this circle: right and out, back once it has gone. The circle and
  // its target stay, so the tap that closes the panel lands where the one that opened it did.
  const glyph = useAnimatedStyle(() => {
    const o = out ? out.get() : 0;
    return {
      opacity: interpolate(o, [0, 0.75], [1, 0], Extrapolation.CLAMP),
      transform: [{ translateX: o * PLUS_SLIDE }],
    };
  });
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={inside ? INSET : BOX_SLOP}
      style={
        inside
          ? [styles.media, { backgroundColor: quietFill(colors, glass) }]
          : [styles.plus, fieldSurface(colors, glass)]
      }
    >
      {inside ? null : <FieldGlass on={glass} radius={FIELD / 2} />}
      {/* Measured where it doesn't move: the glyph inside slides. */}
      <View ref={anchor?.ref} collapsable={false} style={styles.center}>
        <Animated.View style={glyph}>
          <Icon name="plus" size={ANDROID ? ANDROID_GLYPH : 22} color={inside ? colors.muted : colors.ink} />
        </Animated.View>
      </View>
    </PressScale>
  );
});

/** The ring's circle on Android: its radius (the stroke's middle, 2 inside the ring's box) and its length. */
const RING_R = RING / 2 - 2;
const RING_LENGTH = 2 * Math.PI * RING_R;
const RingCircle = Animated.createAnimatedComponent(Circle);

/**
 * The hold's ring on Android, in plain vector drawing: a Skia canvas that shows what is under it is a texture view of
 * its own there, made each time the button shows with words while an agent works. The same track and ink as iOS's,
 * from the top and clockwise, its share drawn by the stroke's dash on the UI thread; nothing shows before it starts.
 */
function HoldRing({ ring, track, ink }: { ring: SharedValue<number>; track: string; ink: string }) {
  const trackProps = useAnimatedProps(() => ({ opacity: ring.value > 0.001 ? 1 : 0 }));
  const arcProps = useAnimatedProps(() => ({
    opacity: ring.value > 0.001 ? 1 : 0,
    strokeDashoffset: RING_LENGTH * (1 - ring.value),
  }));
  return (
    <View style={styles.ring} pointerEvents="none">
      <Svg width={RING} height={RING}>
        <RingCircle
          cx={RING / 2}
          cy={RING / 2}
          r={RING_R}
          fill="none"
          stroke={track}
          strokeWidth={2}
          animatedProps={trackProps}
        />
        <RingCircle
          cx={RING / 2}
          cy={RING / 2}
          r={RING_R}
          fill="none"
          stroke={ink}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeDasharray={RING_LENGTH}
          transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
          animatedProps={arcProps}
        />
      </Svg>
    </View>
  );
}

/**
 * The field's round button: the send arrow, or the stop square. It comes in (`SEND_IN`: from 0.85, fading, no
 * overshoot) on the glyph it shows, its value born with it: iOS draws a glyph still turning inside that entrance
 * blurry. On a button already there the two swap in place, one turning away as the other turns in.
 *
 * With `holdHint` (an agent at work and text to send), a tap sends and holding fills a ring of ink around the button
 * (Skia on iOS, `HoldRing` on Android), linear, for as long as the hold takes; the ring and its track show only after
 * `RING_DELAY_MS`, so a tap never flashes them. Let go early and it empties fast. The ring closed, a firm haptic lands
 * with it and the message goes "now". Both run on the UI thread; React hears of the tap and the hold only.
 *
 * Drawn again only when what it shows changes (its glyph, its label, the hold): its gestures are set up on the native
 * side each time it is, and a field that redrew it with every key did that with every key.
 */
const SendButton = memo(function SendButton({
  stop,
  label,
  onPress,
  holdHint,
  onHold,
  shown,
  accent,
}: {
  stop: boolean;
  label: string;
  onPress: () => void;
  /** What holding does, said to a screen reader; null when holding does nothing more than a tap. */
  holdHint: string | null;
  onHold: () => void;
  /**
   * How much of it shows (`useVeil`): out of sight under a voice take held on the glass (files waiting keep it in the
   * field), crossing with the take as it comes and goes. On the button itself: its box's opacity is its entrance's.
   */
  shown?: SharedValue<number>;
  /** Its fill under white glyphs (`ComposerProps.accent`); the ink, under the page's color, when left out. */
  accent?: string | undefined;
}) {
  const { colors, reducedMotion } = useTheme();
  const fill = accent ?? colors.ink;
  const onFill = accent ? TINT_TEXT : colors.bg;
  const hold = holdHint !== null;
  const veilStyle = useAnimatedStyle(() => ({ opacity: shown ? shown.get() : 1 }));
  const mode = useSharedValue(stop ? 1 : 0);
  const ring = useSharedValue(0);
  const pressed = useSharedValue(0);
  const held = useSharedValue(false);
  const trackOpacity = useDerivedValue(() => (ring.value > 0.001 ? 1 : 0));
  const holdNow = () => {
    haptics.firm();
    onHold();
  };
  const longPress = useLongPressGesture({
    enabled: hold,
    minDuration: HOLD_SEND_MS,
    maxDistance: 24,
    // The field's 48 to the finger, as the plain button's: the view takes the same slop (iOS routes the touch by it).
    hitSlop: INSET,
    onBegin: () => {
      "worklet";
      held.value = false;
      pressed.value = reducedMotion ? 1 : withTiming(1, PRESS_IN);
      // Linear, as time passes, and only once the touch has lasted past a tap: it still closes when the hold lands.
      ring.value = withDelay(
        RING_DELAY_MS,
        withTiming(1, { duration: HOLD_SEND_MS - RING_DELAY_MS, easing: Easing.linear }),
      );
    },
    onActivate: () => {
      "worklet";
      held.value = true;
      ring.value = withTiming(0, { duration: 200, easing: EASE_OUT });
      scheduleOnRN(holdNow);
    },
    onFinalize: () => {
      "worklet";
      pressed.value = reducedMotion ? 0 : withTiming(0, PRESS_OUT);
      if (held.value) return;
      cancelAnimation(ring);
      ring.value = withTiming(0, { duration: 150, easing: EASE_OUT });
    },
  });
  const tap = useTapGesture({
    enabled: hold,
    maxDuration: HOLD_SEND_MS - 20,
    hitSlop: INSET,
    onDeactivate: () => {
      "worklet";
      scheduleOnRN(onPress);
    },
  });
  const gesture = useExclusiveGestures(longPress, tap);
  const pressStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 - 0.1 * pressed.value }] }));
  useEffect(() => {
    const to = stop ? 1 : 0;
    // Both springs give their mass: with Reanimated 4's default of 4 they overshoot by half and take seconds to settle.
    mode.value = reducedMotion ? to : withSpring(to, { damping: 16, stiffness: 320, mass: 1 });
  }, [stop, reducedMotion, mode]);
  const sendGlyph = useAnimatedStyle(() => ({
    opacity: 1 - mode.value,
    transform: [{ scale: 1 - 0.6 * mode.value }, { rotate: `${45 * mode.value}deg` }],
  }));
  const stopGlyph = useAnimatedStyle(() => ({
    opacity: mode.value,
    transform: [{ scale: 0.4 + 0.6 * mode.value }, { rotate: `${-45 * (1 - mode.value)}deg` }],
  }));
  const glyphs = (
    <>
      <Animated.View style={[styles.glyph, sendGlyph]}>
        <Icon name="send" size={ANDROID ? ANDROID_GLYPH : 18} color={onFill} />
      </Animated.View>
      <Animated.View style={[styles.glyph, stopGlyph]}>
        <PixelStop size={13} color={onFill} moving={stop} />
      </Animated.View>
    </>
  );
  return (
    <Animated.View
      entering={reducedMotion ? SEND_FADE_IN : SEND_IN}
      exiting={reducedMotion ? SEND_FADE_OUT : SEND_OUT}
      hitSlop={BOX_SLOP}
      style={styles.sendBox}
    >
      {holdHint !== null ? (
        <>
          {ANDROID ? (
            <HoldRing ring={ring} track={colors.line2} ink={fill} />
          ) : (
            <Canvas style={styles.ring} pointerEvents="none">
              <Group origin={vec(RING / 2, RING / 2)} transform={[{ rotate: -Math.PI / 2 }]}>
                <Path path={RING_PATH} style="stroke" strokeWidth={2} color={colors.line2} opacity={trackOpacity} />
                <Path
                  path={RING_PATH}
                  style="stroke"
                  strokeWidth={2.5}
                  strokeCap="round"
                  color={fill}
                  start={0}
                  end={ring}
                />
              </Group>
            </Canvas>
          )}
          <GestureDetector gesture={gesture}>
            <Animated.View
              accessible
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityHint={holdHint}
              hitSlop={INSET}
              style={[styles.send, { backgroundColor: fill }, pressStyle, veilStyle]}
            >
              {glyphs}
            </Animated.View>
          </GestureDetector>
        </>
      ) : (
        <PressScale
          to={0.9}
          haptic={false}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={label}
          hitSlop={INSET}
          // Android: Material's state layer in the glyph's color, on the ink (the theme's ripple vanishes on it).
          android_ripple={rippleOf(withAlpha(onFill, 0.2), { foreground: true })}
          style={[styles.send, { backgroundColor: fill }, veilStyle]}
        >
          {glyphs}
        </PressScale>
      )}
    </Animated.View>
  );
});

/**
 * The field's text: one line is exactly the send button's height, so text, "+" and send share a center
 * line. iOS draws a multiline field's `lineHeight` from the top (the text sits low), so there the line
 * keeps the font's own height and the padding centers it; Android centers it itself.
 */
const body = systemText("body");
/** The field's padding over and under its words on iOS. */
const IOS_PAD_V = 8;
const inputText: TextStyle = {
  flex: 1,
  minWidth: 0,
  minHeight: SEND,
  maxHeight: 140,
  fontSize: body.fontSize,
  fontWeight: body.fontWeight,
  letterSpacing: body.letterSpacing,
  paddingHorizontal: 0,
  ...Platform.select<TextStyle>({
    ios: { paddingTop: IOS_PAD_V, paddingBottom: IOS_PAD_V },
    // The one line centered in the send button's height: the field is exactly as tall.
    default: {
      lineHeight: body.lineHeight,
      paddingTop: (SEND - (body.lineHeight ?? SEND)) / 2,
      paddingBottom: (SEND - (body.lineHeight ?? SEND)) / 2,
      textAlignVertical: "center",
      includeFontPadding: false,
    },
  }),
};

/**
 * One line of the field on iOS at the system's text size: the body's line (the font's size and a fifth, as SF draws
 * it) and the padding over and under it, never under the send button's height.
 */
const oneLineIos = (fontScale: number) =>
  Math.max(SEND, Math.ceil((body.fontSize ?? 17) * fontScale * 1.2) + IOS_PAD_V * 2);

/** The placeholder's words, as the field's own text sits on its first line. */
const placeholderText: TextStyle = {
  fontSize: body.fontSize,
  fontWeight: body.fontWeight,
  letterSpacing: body.letterSpacing,
  ...Platform.select<TextStyle>({ android: { lineHeight: body.lineHeight, includeFontPadding: false } }),
};

const styles = StyleSheet.create({
  // Why the words can't go, then the way out after them, or under them when it doesn't fit.
  tooLong: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 12,
    rowGap: 4,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  // Android: the line and "Enviar como arquivo" on one middle line, the latter in its 48dp box.
  tooLongCentered: { alignItems: "center" },
  asFile: { paddingVertical: AS_FILE_PAD },
  tooLongAct: { textDecorationLine: "underline" },
  inputBox: { flex: 1, minWidth: 0 },
  // The field's whole width; its thumbnails sit as far from the field's rounded corner as their own corner is round
  // (12, the field's own padding over them included).
  attachRow: { width: "100%", paddingTop: 12 - INSET },
  inputFill: { flex: 0, width: "100%" },
  // Over the empty field's one line, centered on it.
  placeholder: { position: "absolute", left: 0, right: 0, bottom: 0, height: SEND, justifyContent: "center" },
  // To the screen edges (past the composer's own inset), so on a narrow phone the last buttons scroll in instead of
  // being cut at the padding. Two points over the top too: the bar's outline is drawn outside it, and the scroll view
  // clips what overflows its content, so the ring was cut along the bar's top edge; the bar itself stays put.
  formatBleed: { marginHorizontal: -10, marginTop: -2 },
  formatRow: { paddingHorizontal: 10, paddingTop: 2, paddingBottom: 8 },
  // The buttons and 4 around them: 44 on iOS, 48 on Android.
  format: { flexDirection: "row", height: SEND + 8, padding: 4, gap: FORMAT_GAP, borderRadius: (SEND + 8) / 2 },
  formatButton: { width: SEND, height: SEND, borderRadius: SEND / 2 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  // The capsule's one-line height: a circle beside it. Android: the send button's 40 centered in that 48's height,
  // its edge on the row's own (the field's other end is), 8 from the field.
  plus: ANDROID
    ? { width: SEND, height: SEND, borderRadius: SEND / 2, marginVertical: INSET }
    : { width: FIELD, height: FIELD, borderRadius: FIELD / 2 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  field: {
    flex: 1,
    minWidth: 0,
    minHeight: FIELD,
    borderRadius: FIELD / 2,
    flexDirection: "row",
    // Attachments take a line of their own over the words (`attachRow`).
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: 8,
    paddingVertical: INSET,
  },
  // A take's row above the field: the field's capsule at its one-line height, its controls INSET from every edge.
  bar: {
    marginBottom: 8,
    height: FIELD,
    borderRadius: FIELD / 2,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: INSET,
  },
  sendBox: { width: SEND, height: SEND },
  // Around the button, 4 past it on every side.
  ring: { position: "absolute", left: (SEND - RING) / 2, top: (SEND - RING) / 2, width: RING, height: RING },
  // Above the overlay: the finger that holds it stays on the same button while the field changes.
  micBox: { width: SEND, height: SEND, zIndex: 2 },
  // Android: the press's ripple stays in the circle.
  send: { width: SEND, height: SEND, borderRadius: SEND / 2, ...(ANDROID ? { overflow: "hidden" as const } : null) },
  media: { width: SEND, height: SEND, borderRadius: SEND / 2 },
  glyph: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
});
