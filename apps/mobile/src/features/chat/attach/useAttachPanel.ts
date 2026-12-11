import { useIsFocused } from "expo-router";
import { type ComponentRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions, type View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import {
  Easing,
  type SharedValue,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { COMPOSER_FIELD, type PlusAnchor } from "@/ui/Composer";
import { displayCornerRadius } from "@/ui/display-corner";
import { motion, useTheme } from "@/ui/theme";
import { whenActive } from "./ask";
import { type AttachLanding, circleAt, type Flight, type Frame, type PanelFrames, panelFrames } from "./geometry";
import { type MenuOffer, type MenuRow, menuRows } from "./menu";
import type { AccessAnswer } from "./routes";

export type PanelMode = "closed" | "menu" | "photos" | "camera";
/** What the menu grows into. Kept apart from `mode`: it outlives it while the sheet fades on its way back to the menu. */
export type PanelSheet = "photos" | "camera";

/** The panel's one pace: every move is this spring, so the glass and the content keep one time. */
export const PANEL_SPRING = motion.snap;
/** Its way out and the photos' flight: the same length, no bounce (a bounce would argue with the tap that closed it). */
export const PANEL_OUT = motion.settle;
/** The menu and the sheet trading places. */
export const CROSSFADE_MS = 150;
/** The glass's own transition, in seconds (`glassEffectStyle`). */
export const GLASS_S = PANEL_SPRING.duration / 1000;
/** The "+"'s glyph leaves first, alone: the panel opens on the circle around it. */
const PLUS_LEAD_MS = 30;
const BLUR_MS = 160;
/** The thumbnails show under the landed copies a beat before the copies go with the panel. */
const HANDOFF_MS = 60;
/**
 * The longest the photos wait for their copies to be drawn before they leave anyway (a picture just taken is decoded
 * in about a tenth of a second; the library's are in memory already).
 */
const COPY_WAIT_MS = 350;
const EASE_FADE = Easing.out(Easing.quad);
const NONE: ReadonlySet<string> = new Set();

const fade = (to: number) => withTiming(to, { duration: CROSSFADE_MS, easing: EASE_FADE });

/**
 * What the conversation holds of the "+"'s panel, one object for the conversation's whole life, so nothing the panel
 * does draws the conversation again: the "+" it grows from, the photos flying to the field's thumbnails
 * (`AttachLanding`), and the way to open it, which the mounted panel answers (`AttachPanel`).
 */
export interface AttachLink extends AttachLanding {
  plusAnchor: PlusAnchor;
  /** Each thumbnail's frame in the window, by its file's id, measured as it is laid out (`AttachmentStrip`). */
  targets: SharedValue<Record<string, Frame>>;
  setFlying: (ids: ReadonlySet<string>) => void;
  /** The "+" tapped: the panel grows out of it, its menu offering what the conversation has. */
  open: (offer: MenuOffer) => void;
  /** The mounted panel's way to open (none while no panel is mounted). */
  opener: { current: ((offer: MenuOffer) => void) | null };
}

export function useAttachLink(): AttachLink {
  const plusRef = useRef<ComponentRef<typeof View>>(null);
  const plusOut = useSharedValue(0);
  const targets = useSharedValue<Record<string, Frame>>({});
  return useMemo<AttachLink>(() => {
    let flying = NONE;
    const listeners = new Set<() => void>();
    const opener: AttachLink["opener"] = { current: null };
    return {
      plusAnchor: { ref: plusRef, out: plusOut },
      targets,
      flying: {
        get: () => flying,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
      setFlying: (ids) => {
        if (ids === flying) return;
        flying = ids;
        for (const listener of listeners) listener();
      },
      onFrame: (id, frame) => targets.set({ ...targets.get(), [id]: frame }),
      opener,
      open: (offer) => opener.current?.(offer),
    };
  }, [plusOut, targets]);
}

export interface AttachPanel {
  mode: PanelMode;
  sheet: PanelSheet;
  /** From the tap that closes it until it is gone: its glass is already leaving. */
  closing: boolean;
  frames: PanelFrames | null;
  rows: MenuRow[];
  flights: Flight[];
  /**
   * The copies are drawn and on their way: from this frame on they show and the cells (or the preview) under them are
   * cut. Until then the copies are laid out over them unseen, so the photo never shows as an empty square.
   */
  launched: boolean;
  /** A copy has its picture (`onLoad`), or never will (`onError`): the flight leaves once each one has. */
  copyReady: (id: string) => void;
  /** 0 the "+"'s circle → 1 the menu. */
  open: SharedValue<number>;
  /** 0 the menu → 1 the sheet. */
  morph: SharedValue<number>;
  menuShown: SharedValue<number>;
  sheetShown: SharedValue<number>;
  /** The blur over the panel while it changes shape. */
  blur: SharedValue<number>;
  /** 0 the photos in the panel → 1 on their thumbnails in the field. */
  attach: SharedValue<number>;
  targets: SharedValue<Record<string, Frame>>;
  /** Back into the "+"; `then` once it is gone (a pick that isn't the panel's own: the files, a reminder…). */
  dismiss: (then?: () => void) => void;
  showSheet: (sheet: PanelSheet) => void;
  /**
   * Back into the "+", then the system's question (`request`): the panel never asks while it is up (`routes`). Given
   * in full, the panel grows again straight into the sheet; refused, the keyboard comes back if it was up.
   */
  askFor: (sheet: PanelSheet, request: () => Promise<AccessAnswer>) => void;
  backToMenu: () => void;
  /** The photos picked fly to their thumbnails while the panel goes back into the "+". */
  leaveWith: (flights: Flight[]) => void;
}

/**
 * The attachment panel's state (iOS), held by the panel alone: closed ⇄ menu ⇄ the photos or the camera, the values
 * it morphs on and every way in and out. It sits over the keyboard (`OverKeyboardView`), which stays up under it: when
 * the keyboard was up as it opened, the field gets the focus back as it goes, so the keyboard never leaves. A move
 * that waits on something new on the screen (the panel itself, the flying copies) starts once that is laid out, not
 * from the tap: started there, it is partly over by the time it shows.
 */
export function useAttachPanel(link: AttachLink): AttachPanel {
  const { reducedMotion } = useTheme();
  const screen = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<PanelMode>("closed");
  const [sheet, setSheet] = useState<PanelSheet>("photos");
  const [closing, setClosing] = useState(false);
  const [frames, setFrames] = useState<PanelFrames | null>(null);
  const [rows, setRows] = useState<MenuRow[]>([]);
  const [flights, setFlights] = useState<Flight[]>([]);
  const [launched, setLaunched] = useState(false);
  const flightsRef = useRef<Flight[]>([]);
  const drawn = useRef(new Set<string>());
  const copyWait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const closingRef = useRef(false);
  const lead = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handoff = useRef<ReturnType<typeof setTimeout> | null>(null);
  const opening = useRef(false);
  const launching = useRef(false);
  const keyboardWasUp = useRef(false);
  const afterClose = useRef<(() => void) | null>(null);
  const lastOffer = useRef<MenuOffer>({ paste: false, media: false });
  const alive = useRef(true);
  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const { plusAnchor, targets } = link;
  const plusOut = plusAnchor.out;

  const open = useSharedValue(0);
  const morph = useSharedValue(0);
  const menuShown = useSharedValue(1);
  const sheetShown = useSharedValue(0);
  const blur = useSharedValue(0);
  const attach = useSharedValue(0);

  // Gone with the conversation mid-way: nothing is left hidden in the field, and the "+" has its glyph back.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (lead.current !== null) clearTimeout(lead.current);
      if (handoff.current !== null) clearTimeout(handoff.current);
      if (copyWait.current !== null) clearTimeout(copyWait.current);
      link.setFlying(NONE);
      plusOut.set(0);
    };
  }, [link, plusOut]);

  // With reduced motion the panel takes each shape at once and only its contents fade.
  const move = useCallback(
    (to: number, spring: { duration: number; dampingRatio: number }) =>
      reducedMotion ? withTiming(to, { duration: 0 }) : withSpring(to, spring),
    [reducedMotion],
  );

  /** Gone: everything it drove is put back outright (nothing is left to see it move), then what waited runs. */
  const finish = useCallback(() => {
    handoff.current = null;
    if (copyWait.current !== null) clearTimeout(copyWait.current);
    copyWait.current = null;
    launching.current = false;
    closingRef.current = false;
    link.setFlying(NONE);
    flightsRef.current = [];
    setMode("closed");
    setClosing(false);
    setFlights([]);
    setLaunched(false);
    open.set(0);
    morph.set(0);
    menuShown.set(1);
    sheetShown.set(0);
    blur.set(0);
    attach.set(0);
    targets.set({});
    const then = afterClose.current;
    afterClose.current = null;
    if (then) then();
    // Taking the window over the keyboard away takes the keyboard with it while the field stays focused: given the
    // focus back as it goes, the keyboard stays up, as it was.
    else if (keyboardWasUp.current) KeyboardController.setFocusTo("current");
  }, [attach, blur, link, menuShown, morph, open, sheetShown, targets]);

  /** The copies are on their thumbnails: the thumbnails show under them, then the copies go with the panel. */
  const land = useCallback(() => {
    link.setFlying(NONE);
    handoff.current = setTimeout(finish, HANDOFF_MS);
  }, [finish, link]);

  const pulseBlur = useCallback(() => {
    if (reducedMotion) return;
    blur.set(
      withSequence(
        withTiming(1, { duration: 60, easing: EASE_FADE }),
        withTiming(0, { duration: BLUR_MS, easing: EASE_FADE }),
      ),
    );
  }, [blur, reducedMotion]);

  /** Out of the "+": into its menu, or straight into a sheet (`into`, access just given) with what the menu had. */
  const openPanel = useCallback(
    (offer: MenuOffer, into?: PanelSheet, keyboard?: boolean) => {
      const plus = plusAnchor.ref.current;
      if (modeRef.current !== "closed" || lead.current !== null || !plus) return;
      plus.measureInWindow((x, y, w, h) => {
        if (modeRef.current !== "closed" || lead.current !== null || w <= 0) return;
        const list = menuRows(offer);
        setRows(list);
        setFrames(
          panelFrames({
            screen: { w: screen.width, h: screen.height },
            insets,
            plus: circleAt({ x, y, w, h }, COMPOSER_FIELD),
            rows: list.length,
            displayRadius: displayCornerRadius("ios", screen.width, screen.height, insets.bottom),
          }),
        );
        setSheet(into ?? "photos");
        lastOffer.current = offer;
        keyboardWasUp.current = keyboard ?? KeyboardController.isVisible();
        afterClose.current = null;
        plusOut.set(reducedMotion ? 1 : withSpring(1, PANEL_SPRING));
        morph.set(0);
        sheetShown.set(0);
        menuShown.set(into ? 0 : 1);
        blur.set(reducedMotion ? 0 : 1);
        // The panel starts as the circle the glyph just left: mounted a beat later, never over the glyph leaving.
        lead.current = setTimeout(() => {
          lead.current = null;
          opening.current = true;
          setMode(into ?? "menu");
        }, PLUS_LEAD_MS);
      });
    },
    [blur, insets, menuShown, morph, plusAnchor, plusOut, reducedMotion, screen.height, screen.width, sheetShown],
  );

  useEffect(() => {
    link.opener.current = openPanel;
    return () => {
      link.opener.current = null;
    };
  }, [link, openPanel]);

  // The panel is laid out: it grows out of the circle. A spring rather than a curve: it holds the circle small long
  // enough to be seen as the circle. Straight into a sheet, it is one growth, from the circle to the sheet.
  useLayoutEffect(() => {
    if (mode === "closed" || !opening.current) return;
    opening.current = false;
    open.set(move(1, PANEL_SPRING));
    blur.set(withTiming(0, { duration: BLUR_MS, easing: EASE_FADE }));
    if (mode === "menu") return;
    morph.set(move(1, PANEL_SPRING));
    sheetShown.set(fade(1));
  }, [blur, mode, morph, move, open, sheetShown]);

  const dismiss = useCallback(
    (then?: () => void) => {
      if (lead.current !== null) {
        clearTimeout(lead.current);
        lead.current = null;
        plusOut.set(withSpring(0, PANEL_OUT));
        then?.();
        return;
      }
      if (modeRef.current === "closed") {
        then?.();
        return;
      }
      // Already on its way out (a second tap, the photos flying): that way stands.
      if (closingRef.current) return;
      closingRef.current = true;
      afterClose.current = then ?? null;
      // The glass leaves by its own transition over the same stretch (`closing`): under an animated opacity it
      // would draw nothing at all.
      setClosing(true);
      if (!reducedMotion) blur.set(withTiming(1, { duration: PANEL_OUT.duration, easing: EASE_FADE }));
      morph.set(move(0, PANEL_OUT));
      menuShown.set(fade(1));
      sheetShown.set(fade(0));
      open.set(
        reducedMotion
          ? withTiming(0, { duration: CROSSFADE_MS }, (finished) => {
              "worklet";
              if (finished) scheduleOnRN(finish);
            })
          : withSpring(0, PANEL_OUT, (finished) => {
              "worklet";
              if (finished) scheduleOnRN(finish);
            }),
      );
      // The same order read backwards: the panel goes, then the glyph comes back into the space it leaves.
      plusOut.set(withDelay(PLUS_LEAD_MS, withSpring(0, PANEL_OUT)));
    },
    [blur, finish, menuShown, morph, move, open, plusOut, reducedMotion, sheetShown],
  );

  /** Menu → sheet: one morph, whatever the sheet shows (the camera takes the grid's footprint). */
  const showSheet = useCallback(
    (next: PanelSheet) => {
      if (closingRef.current) return;
      setSheet(next);
      setMode(next);
      pulseBlur();
      morph.set(move(1, PANEL_SPRING));
      menuShown.set(fade(0));
      sheetShown.set(fade(1));
    },
    [menuShown, morph, move, pulseBlur, sheetShown],
  );

  const askFor = useCallback(
    (into: PanelSheet, request: () => Promise<AccessAnswer>) => {
      dismiss(() => {
        const keyboard = keyboardWasUp.current;
        const offer = lastOffer.current;
        // Gone with the window over it, the keyboard left the field focused: let go of it, so the question and what
        // the system shows after it have the screen, and a tap on the field brings the keyboard back as always.
        if (keyboard) void KeyboardController.dismiss();
        void (async () => {
          const answer = await request().catch((): AccessAnswer => "denied");
          if (!alive.current || !focusedRef.current) return;
          if (answer === "all") {
            await whenActive();
            if (alive.current && focusedRef.current && modeRef.current === "closed") openPanel(offer, into, keyboard);
          } else if (answer === "denied" && keyboard) KeyboardController.setFocusTo("current");
        })();
      });
    },
    [dismiss, openPanel],
  );

  const backToMenu = useCallback(() => {
    if (closingRef.current) return;
    setMode("menu");
    pulseBlur();
    morph.set(move(0, PANEL_SPRING));
    menuShown.set(fade(1));
    sheetShown.set(fade(0));
  }, [menuShown, morph, move, pulseBlur, sheetShown]);

  const launch = useCallback(() => {
    if (copyWait.current !== null) clearTimeout(copyWait.current);
    copyWait.current = null;
    setLaunched(true);
  }, []);

  const copyReady = useCallback(
    (id: string) => {
      drawn.current.add(id);
      const all = flightsRef.current;
      if (all.length > 0 && all.every((f) => drawn.current.has(f.id))) launch();
    },
    [launch],
  );

  const leaveWith = useCallback(
    (leaving: Flight[]) => {
      if (reducedMotion || leaving.length === 0) {
        // Nothing flies: the thumbnails come in with their own fade as the panel goes.
        dismiss();
        return;
      }
      if (closingRef.current) return;
      closingRef.current = true;
      afterClose.current = null;
      // Their thumbnails wait unseen from the frame they are laid out (`AttachmentStrip`).
      link.setFlying(new Set(leaving.map((f) => f.id)));
      launching.current = true;
      drawn.current = new Set();
      flightsRef.current = leaving;
      copyWait.current = setTimeout(launch, COPY_WAIT_MS);
      setFlights(leaving);
      setClosing(true);
    },
    [dismiss, launch, link, reducedMotion],
  );

  // The copies are drawn over their cells: they show, the cells go, they fly, and the panel goes back into the "+".
  // The flight is what says it is over.
  useLayoutEffect(() => {
    if (!launched || !launching.current) return;
    launching.current = false;
    blur.set(withTiming(1, { duration: PANEL_OUT.duration, easing: EASE_FADE }));
    sheetShown.set(fade(0));
    morph.set(withSpring(0, PANEL_OUT));
    open.set(withSpring(0, PANEL_OUT));
    plusOut.set(withDelay(PLUS_LEAD_MS, withSpring(0, PANEL_OUT)));
    attach.set(
      withSpring(1, PANEL_OUT, (finished) => {
        "worklet";
        if (finished) scheduleOnRN(land);
      }),
    );
  }, [attach, blur, land, launched, morph, open, plusOut, sheetShown]);

  return {
    mode,
    sheet,
    closing,
    frames,
    rows,
    flights,
    launched,
    copyReady,
    open,
    morph,
    menuShown,
    sheetShown,
    blur,
    attach,
    targets,
    dismiss,
    showSheet,
    askFor,
    backToMenu,
    leaveWith,
  };
}
