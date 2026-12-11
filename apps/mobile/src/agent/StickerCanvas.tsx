import { drawnKey } from "@agenteschat/ui/agent/engine";
import { STICKER_STILL_T, type StickerLook, type StickerMood, stickerSeed } from "@agenteschat/ui/agent/stickers";
import { Canvas, createPicture, Picture, type SkPicture } from "@shopify/react-native-skia";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSharedValue } from "react-native-reanimated";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { frameClock } from "./clock";
import { useLivePaused } from "./live";
import { replay } from "./skia-ctx";
import { STICKER_FPS, stickerFrame } from "./sticker";
import type { StickerStage } from "./sticker-stage";

/** The stage of the list the stickers are in (none: they stand still). */
export const StickerStageContext = createContext<StickerStage | null>(null);

const noStage = () => () => undefined;

/** Whether the sticker that goes by `id` on its list's stage may play now. */
export function useStickerLive(id: string | undefined): boolean {
  const stage = useContext(StickerStageContext);
  return useSyncExternalStore(stage?.subscribe ?? noStage, () => Boolean(stage && id && stage.isLive(id)));
}

/**
 * Still stickers kept across mounts, most recently used last (as `AgentAvatar` keeps still faces): a row scrolled back
 * into view, the picker's grid. The still frame depends only on the look, the theme, the mood and the size.
 */
const KEPT_STILLS = 200;
const stills = new Map<string, SkPicture>();
function keptStill(key: string, make: () => SkPicture): SkPicture {
  const hit = stills.get(key);
  if (hit) {
    stills.delete(key);
    stills.set(key, hit);
    return hit;
  }
  const made = make();
  stills.set(key, made);
  const oldest = stills.size > KEPT_STILLS ? stills.keys().next().value : undefined;
  if (oldest !== undefined) stills.delete(oldest);
  return made;
}

function StickerCanvasView({
  look,
  mood,
  size,
  seed,
  live,
  playFor,
  from,
}: {
  look: StickerLook;
  mood: StickerMood;
  size: number;
  /** Keeps stickers side by side out of step: the agent's id. */
  seed: string;
  live: boolean;
  /** Plays once, for this many seconds from when it shows, then stands at its still frame; without it, it loops. */
  playFor?: number;
  /** When that one play started on the frame clock, if before it showed here (it then goes on, not again). */
  from?: number;
}) {
  const reduced = useReducedMotion();
  const [shownAt] = useState(() => frameClock.time());
  const start = from ?? shownAt;
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (playFor === undefined) return;
    const id = setTimeout(() => setDone(true), Math.max(0, start + playFor - frameClock.time()) * 1000);
    return () => clearTimeout(id);
  }, [playFor, start]);
  // Playing while on its list's stage (`live`), on a screen that shows (`LivePause`), with motion allowed, until a play
  // that runs once is done; otherwise its still frame.
  const paused = useLivePaused();
  const playing = live && !reduced && !done && !paused;
  const { color, eyes, accessory } = look;
  const dark = useTheme().scheme === "dark";
  // By the colors it resolves to: `sky` follows the workspace's accent.
  const drawn = drawnKey(color);
  // Kept by `drawn` (what `color` draws as now) and drawn with `color`.
  const still = useMemo(
    () =>
      keptStill([drawn, eyes ?? "", accessory ?? "", dark, mood, size].join("|"), () =>
        drawSticker({ color, eyes, accessory, dark }, mood, size, STICKER_STILL_T),
      ),
    [color, drawn, eyes, accessory, dark, mood, size],
  );
  // Its frames go to the canvas as a value on the clock (`STICKER_FPS`), with no render of the sticker for each. Mounted
  // playing, it starts on the clock's step, never on its still frame for the frame before the clock's next.
  const [first] = useState(() => {
    if (!playing) return { step: Number.NaN, picture: still };
    const step = stepOf(frameClock.time());
    return {
      step,
      picture: drawSticker({ color, eyes, accessory, dark }, mood, size, momentOf(step, start, playFor, seed)),
    };
  });
  const firstStep = useRef(first.step);
  const frame = useSharedValue<SkPicture>(first.picture);
  useLayoutEffect(() => {
    if (!playing) return;
    // The step drawn as it mounted, if it was playing then: not drawn again.
    let step = firstStep.current;
    firstStep.current = Number.NaN;
    const show = (now: number) => {
      // In steps of its rate: the same step again draws nothing new.
      const t = stepOf(now);
      if (t === step) return;
      step = t;
      frame.value = drawSticker({ color, eyes, accessory, dark }, mood, size, momentOf(t, start, playFor, seed));
    };
    show(frameClock.time());
    return frameClock.subscribe(show);
  }, [playing, color, eyes, accessory, dark, mood, size, seed, start, playFor, frame]);
  return (
    <Canvas style={{ width: size, height: size }}>
      <Picture picture={playing ? frame : still} />
    </Canvas>
  );
}

/** The clock's moment in whole steps of the sticker's rate. */
const stepOf = (now: number) => Math.floor(now * STICKER_FPS) / STICKER_FPS;

/**
 * The moment of its loop a sticker draws at step `t`: its seed ahead of the clock, or, playing once (`playFor`), how far
 * into that play it is.
 */
function momentOf(t: number, start: number, playFor: number | undefined, seed: string): number {
  return playFor === undefined ? t + stickerSeed(seed) : Math.min(Math.max(0, t - start), playFor);
}

/** One frame of a sticker at `at` (its loop's moment), recorded as a picture. */
function drawSticker(look: StickerLook, mood: StickerMood, size: number, at: number): SkPicture {
  const ops = stickerFrame(look, mood, size, at);
  return createPicture((canvas) => replay(canvas, ops), { width: size, height: size });
}

/**
 * An agent's sticker on a Skia canvas, drawn by the shared agent engine: never any other way. While `live` it plays
 * on the one frame clock, at `STICKER_FPS`, its seed keeping it out of step with its neighbors; with reduced motion,
 * on a screen that isn't showing or with the app in the background it holds its still frame. A sticker that plays
 * once (`playFor`) ends on a frame drawn like its still one, so stopping shows no jump.
 */
export const StickerCanvas = memo(
  StickerCanvasView,
  (a, b) =>
    a.mood === b.mood &&
    a.size === b.size &&
    a.seed === b.seed &&
    a.live === b.live &&
    a.playFor === b.playFor &&
    a.from === b.from &&
    a.look.color === b.look.color &&
    a.look.eyes === b.look.eyes &&
    a.look.accessory === b.look.accessory,
);
