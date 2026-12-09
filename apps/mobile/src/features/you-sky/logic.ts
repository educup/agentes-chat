/**
 * Swipe right on Chats to open You (ADR 0035, addendum of 2026-12-05): the numbers and the math of the move, run
 * on the UI thread (worklets) and tested without a phone. A pull brings the workspace's sky in from the screen's left
 * edge, one to one with the finger and resisting past `REACH`; the bar's mark (the workspace's logo with your photo on
 * its corner, or your photo alone in a personal workspace) forms inside it cell by cell, in the order the agent engine
 * forms a body (`drawAgent`'s `progress`). Past `COMMIT` the mark is whole and opens its eyes, with one tap; back under
 * `UNARM` it comes apart again. Letting go armed, or with a flick, sweeps the sky over the whole screen and pushes
 * You on the way (`PUSH_AT`), whose own sky starts as that same cover and lifts into its band as soon as the push's
 * crossfade is over (`YouSkyCover`): two equal skies cross, so the push has no seam. Let go short, the sky springs
 * back.
 */
import { brand } from "@agenteschat/i18n/brand";
import { rubberband } from "../chat/pull";

/**
 * The switch. On: a swipe right on Chats and a tap on the bar's mark open You through the sky. Off: the mark opens
 * it with the plain push and nothing else changes, the one place to turn the move off if it misbehaves on a phone.
 */
export const SWIPE_TO_YOU = true;

/** How far the sky follows the finger freely; past it the pull resists. */
export const REACH = 124;
/**
 * Pulled this far the mark is whole, opens its eyes (one tap) and a release opens You; back under `UNARM` it comes
 * apart again, so a finger resting on the line never flickers it.
 */
export const COMMIT = 108;
export const UNARM = 84;
/**
 * How far a release's speed carries the pull (seconds of travel at that speed), as in the message's swipe to reply: a
 * flick that would have crossed the line opens too; a slow pull let go early stays a pull.
 */
export const FLICK_S = 0.08;
/**
 * The pull takes a move to the right of 20 points: before a row's own swipe (24, `SwipeRow`), so the rows' left swipe
 * keeps its actions and a right swipe on a row is this one; 8 up, down or to the left first leaves it to the list.
 */
export const START = 20;
/**
 * Android: not from the screen's left edge, where the system's back gesture lives (on a tab root it leaves the app).
 */
export const ANDROID_EDGE = 32;
/** The sky's edge dissolves in the dither over this much at most. */
export const DISSOLVE = 44;
/** Covering the screen, the sky reaches this far past its right edge: its dissolve falls out of sight. */
export const PAST_EDGE = 56;

/** The mark in the sky: the bar's own (`tabHeader`), a quarter larger. */
export const MARK_SCALE = 1.25;
/** How far behind the sky's edge the mark's middle rides as it comes in. */
export const MARK_BEHIND = 70;
/** The mark's height: where the finger came down, kept clear of the bar above and the tab bar below. */
export const MARK_TOP = 170;
export const MARK_FOOT = 230;
/** A pull let go shorter than this had no mark worth taking apart: the open's sweep starts from bare sky. */
export const HAD_MARK = 45;
/** Cells a side as the mark forms: the logo's (the engine's mark has 12) and your photo's on its corner. */
export const LOGO_CELLS = 12;
export const PHOTO_CELLS = 11;
/** Where your photo's cells take their noise from: apart from the logo's, so the two never arrive in step. */
export const PHOTO_SEED: readonly [number, number] = [17, 31];
/** Forming past this, the engine draws the eyes (`drawAgent`): only the armed mark gets there. */
export const EYES_AT = 0.92;
/** The color a cell arrives in before it takes its own (the engine's forming spark). */
export const SPARK = "#eef7ff";

/** The open's sweep over the screen: a spring seeded with the release's speed that stops at the far edge. */
export const SWEEP = { duration: 220, dampingRatio: 1, overshootClamping: true } as const;
/**
 * How far into the sweep You is pushed: its screen mounts on the JS thread while the sky finishes covering Chats on the
 * UI thread, so the crossfade starts about when the cover is whole instead of after it.
 */
export const PUSH_AT = 0.4;
/** How thick the sky is as it first comes in (a share of the full sky): already sky, not a haze over the list. */
export const FIRST_DENS = 0.6;
/** The share of the sweep the mark takes to go back into the sky (it closes its eyes first). */
export const MELT = 0.6;
/** The mark's swell as its eyes open: 5% up and back with a touch of give. */
export const POP = 0.05;
/** The push's crossfade (iOS; Android plays its own fade). */
export const PUSH_FADE_MS = 160;
/** The cover on You lifting into its band once the push's crossfade is over, then its fade over what it drew. */
export const LIFT_MS = 320;
export const COVER_FADE_MS = 120;
/** The longest the cover on You stays for any reason: past it, it goes, whatever happened. */
export const COVER_MAX_MS = 2000;
/**
 * How long after Chats comes to the front its sky's views mount (sooner on a first touch): the first pull draws from
 * its first frame instead of waiting for the canvas, and the screen's own first frames aren't shared with it.
 */
export const SKY_READY_MS = 500;
/** After Chats leaves, how long its sky waits before going back to rest (out of sight under You by then). */
export const REST_AFTER_MS = 600;
/** A push asked for that never happened (Chats still in front this long after): the sky goes back. */
export const PUSH_GRACE_MS = 900;

/** The You screen opened by the sky starts under the same sky and lifts it (`YouSkyCover`), pushed with a crossfade. */
export const YOU_SKY_PARAM = "sky";
export const youSkyHref = `/me?${YOU_SKY_PARAM}=1`;

/** Whether a route's params say You was opened by the sky. */
export const isFromSky = (params: unknown): boolean =>
  typeof params === "object" && params !== null && (params as Record<string, unknown>)[YOU_SKY_PARAM] === "1";

/**
 * The push's options: a crossfade, so the sky over Chats and the one You starts under cross with no seam (a slide
 * would move one away from the other). Dropped once You is up, so going back slides as from any pushed screen.
 */
export const YOU_SKY_PUSH = { animation: "fade", animationDuration: PUSH_FADE_MS } as const;

const clamp01 = (x: number) => {
  "worklet";
  return Math.min(1, Math.max(0, x));
};

/** How far the sky reaches for a finger `tx` points to the right: one to one up to `REACH`, resisting past it. */
export function bandReach(tx: number): number {
  "worklet";
  const x = Math.max(0, tx);
  return x <= REACH ? x : REACH + rubberband(x - REACH, REACH);
}

/** Whether the pull is armed at finger `tx`, given whether it was: on at `COMMIT`, off again only under `UNARM`. */
export function armedAt(tx: number, was: boolean): boolean {
  "worklet";
  return was ? tx >= UNARM : tx >= COMMIT;
}

/** Whether a release opens You: armed, or flicked hard enough to have crossed the line. */
export function opensOn(tx: number, vx: number, armed: boolean): boolean {
  "worklet";
  return armed || Math.max(0, tx) + Math.max(0, vx) * FLICK_S >= COMMIT;
}

/** Whether the open has swept far enough to push You (once: the caller acts on the change to true). */
export function pushDue(opening: boolean, sweep: number): boolean {
  "worklet";
  return opening && sweep >= PUSH_AT;
}

/** How thick the sky is at a pull's progress `p`: `FIRST_DENS` as it comes in, full at the line. */
export function pullDens(p: number): number {
  "worklet";
  return FIRST_DENS + (1 - FIRST_DENS) * clamp01(p);
}

/** How far along the pull is, 0 at rest to 1 at the line. */
export function pullProgress(reach: number): number {
  "worklet";
  return clamp01(reach / COMMIT);
}

/** How formed the logo is at a pull: most of it on the way, whole (eyes and all) only once armed. */
export function logoForming(p: number, armed: boolean): number {
  "worklet";
  return armed ? 1 : clamp01(p) * EYES_AT;
}

/** How formed your photo is at a pull: it starts after the logo and is whole only once armed. */
export function photoForming(p: number, armed: boolean): number {
  "worklet";
  return armed ? 1 : clamp01((p - 0.2) / 0.8) * 0.97;
}

/** The engine's forming noise (`drawAgent`): a stable 0..1 per cell. */
export function formNoise(x: number, y: number): number {
  "worklet";
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * How far cell (cx, cy) of an n-cell grid has arrived at `progress`, in `drawAgent`'s order: from the bottom-left with
 * its noise. At or under 0 it hasn't (the sky shows), under 0.08 it is a spark, past that it is the mark's own.
 */
export function cellArrival(cx: number, cy: number, n: number, seedX: number, seedY: number, progress: number): number {
  "worklet";
  const u = (cx + 0.5) / n;
  const v = (cy + 0.5) / n;
  const order = 0.55 * formNoise(cx + seedX, cy + seedY) + 0.45 * ((1 - v) * 0.6 + u * 0.4);
  return progress * 1.15 - order;
}

/** What the sky over Chats draws in a frame (the shader's uniforms, `BandSky`). */
export interface BandState {
  /** How far it reaches from the left edge. */
  reach: number;
  /** How much sky there is (thin as it comes in, full once it covers). */
  dens: number;
  /** How much of the sky round the mark is taken into it (a clearing). */
  clearing: number;
  logoP: number;
  photoP: number;
  /** 1 while the mark is in the sky. */
  markOn: number;
  /** The mark's middle, from the left edge. */
  markX: number;
  /** The whole layer's opacity (reduced motion: a plain fade). */
  opacity: number;
}

/**
 * The sky over Chats at a moment: pulling (`reach`, `armed`), or opening (`opening`: the sweep's progress
 * `sweep`, from where the release left it, `fromReach` and `fromArmed`), as wide as `full` once it covers the screen.
 * Reduced motion: nothing forms or travels; the full sky and the whole mark fade in with the pull.
 */
export function bandState(
  reach: number,
  armed: boolean,
  opening: boolean,
  sweep: number,
  fromReach: number,
  fromArmed: boolean,
  full: number,
  reduced: boolean,
): BandState {
  "worklet";
  if (reduced) {
    const p = opening ? 1 : pullProgress(reach);
    return {
      reach: full,
      dens: 1,
      clearing: 0,
      logoP: 1,
      photoP: 1,
      markOn: p > 0 ? 1 : 0,
      markX: COMMIT - MARK_BEHIND,
      opacity: p,
    };
  }
  if (!opening) {
    const p = pullProgress(reach);
    return {
      reach,
      dens: pullDens(p),
      clearing: p,
      logoP: logoForming(p, armed),
      photoP: photoForming(p, armed),
      markOn: reach > 0.5 ? 1 : 0,
      markX: reach - MARK_BEHIND,
      opacity: reach > 0.5 ? 1 : 0,
    };
  }
  const p0 = pullProgress(fromReach);
  const k = clamp01(sweep);
  const had = fromReach > HAD_MARK;
  const melt = had ? 1 - clamp01(k / MELT) : 0;
  const dens0 = pullDens(p0);
  const logo0 = logoForming(p0, fromArmed);
  return {
    reach: fromReach + (full - fromReach) * k,
    dens: dens0 + (1 - dens0) * clamp01(k / MELT),
    clearing: p0 * melt,
    // Going back into the sky it closes its eyes first (under `EYES_AT`), then comes apart.
    logoP: melt >= 1 ? logo0 : Math.min(logo0, EYES_AT) * melt,
    photoP: photoForming(p0, fromArmed) * melt,
    markOn: had && melt > 0 ? 1 : 0,
    markX: fromReach - MARK_BEHIND,
    opacity: 1,
  };
}

/** Where the mark rides: its middle's height for a finger that came down at `touchY` on a screen `height` tall. */
export function markHeight(touchY: number, height: number): number {
  "worklet";
  return Math.max(MARK_TOP, Math.min(touchY, height - MARK_FOOT));
}

/**
 * How Chats gives way as the sky comes in: a little less than the finger moves; the sky fills the room it leaves.
 */
export function contentShift(reach: number): number {
  "worklet";
  return 0.8 * Math.max(0, reach);
}

/** Which face the bar's mark has: Vilin (no workspace logo), the workspace's logo, or your photo alone. */
export type MarkKind = "brand" | "image" | "personal";

/** The mark's box and the shapes the sky forms in it, in points (the shader's uniforms). */
export interface MarkGeometry {
  box: [number, number];
  /** The logo's square in the box: x, y, side, its corners' radius. */
  logo: [number, number, number, number];
  /** The logo's bottom-left radius (the agent's cut corner) and its cells a side. */
  logoCut: [number, number];
  /** Your photo's ring on the logo's corner: its middle, its radius, 1 when there is one. */
  photo: [number, number, number, number];
  photoN: number;
}

/**
 * The mark's shapes as the bar draws them (`tabHeader`: a logo `org` points with a `me` photo in a `ring` on its corner
 * inside a box `room` points larger), `MARK_SCALE` larger. Vilin uses the brand icon's radius. A workspace logo uses its tile (corners 0.3 of it, the bottom-left 0.09, `OrgAvatar`);
 * your photo alone, `PersonAvatar`'s (0.3 all round).
 */
export function markGeometry(kind: MarkKind, org: number, me: number, ring: number, room: number): MarkGeometry {
  const size = org * MARK_SCALE;
  if (kind === "personal")
    return {
      box: [size, size],
      logo: [0, 0, size, 0.3 * size],
      logoCut: [0.3 * size, LOGO_CELLS],
      photo: [0, 0, 0, 0],
      photoN: PHOTO_CELLS,
    };
  const box = (org + room) * MARK_SCALE;
  const radius = ((me + ring * 2) * MARK_SCALE) / 2;
  const photo: [number, number, number, number] = [box - radius, box - radius, radius, 1];
  if (kind === "brand") {
    const corner = (brand.iconRadiusPercent / 100) * size;
    return {
      box: [box, box],
      logo: [0, 0, size, corner],
      logoCut: [corner, LOGO_CELLS],
      photo,
      photoN: PHOTO_CELLS,
    };
  }
  return {
    box: [box, box],
    logo: [0, 0, size, 0.3 * size],
    logoCut: [0.09 * size, LOGO_CELLS],
    photo,
    photoN: PHOTO_CELLS,
  };
}

/** Smoothstep, as the shaders' `smooth01`. */
const smooth01 = (a: number, b: number, x: number) => {
  const e = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return e * e * (3 - 2 * e);
};

/**
 * The band's field at a cell's middle (points from the canvas' top-left), as the shader computes it before You's lift:
 * solid from the left edge, its last stretch dissolving, a little fuller at the top and near where it came from,
 * thinned round the mark while it is made. For the tests: the shader (`./shader.ts`) is the one drawn.
 */
export function bandField(
  x: number,
  y: number,
  height: number,
  st: Pick<BandState, "reach" | "dens" | "clearing">,
  mark: { x: number; y: number },
): number {
  if (x >= st.reach) return 0;
  const d = Math.min(DISSOLVE, st.reach * 0.55);
  const span = Math.max(60, st.reach);
  const base = 0.4 + 0.22 * (1 - y / height);
  let f = st.dens * (1 - smooth01(st.reach - d, st.reach, x)) * (base + 0.16 * (1 - smooth01(0, span, x)));
  if (st.clearing > 0) {
    const dx = (x - mark.x) / 40;
    const dy = (y - mark.y) / 46;
    f *= 1 - 0.75 * st.clearing * Math.exp(-(dx * dx + dy * dy));
  }
  return f;
}
