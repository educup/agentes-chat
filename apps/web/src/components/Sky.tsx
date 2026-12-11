import type { Agent, Message } from "@agenteschat/client";
import { useOverview } from "@agenteschat/client";
import { joinNames, whenAt } from "@agenteschat/client/lib/format";
import {
  type AgentColor,
  agentGradient,
  agentTones,
  cloudAt,
  cx,
  formingField,
  gradientOf,
  HEADER_AREA,
  headerField,
  Icon,
  isDarkSurface,
  Logo,
  mix,
  PixelSky,
  pixelBurst,
  pixelOf,
  SKY_TONES,
  type SkyOptions,
  skyHourOf,
  softTones,
  spriteTone,
  starAt,
  workspaceInk,
  workspaceTones,
} from "@agenteschat/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useCloseAfterUse } from "@/hooks/useCloseAfterUse";
import { useDirectory } from "@/hooks/useDirectory";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { lookOf } from "@/lib/look";
import { agentActivitySince, dayPart, isNewDay, lastVisit, markVisit } from "@/lib/welcome";

/*
 * The pixel sky inside the app. The sky is the
 * agents' world: it shows only where the subject is the agents, in the sky
 * blue or in one agent's own color. Everything around it stays neutral.
 */

const S = Math.sin;
const C = Math.cos;

/** An agent's color for drawing (its look, or the default sky). */
export const colorOf = (agent: { appearance?: unknown } | undefined | null): AgentColor =>
  lookOf(agent)?.color ?? "sky";

/* ---------- Channel: the greeting of a new day ---------- */

/** One greeting per workspace per page load: the first channel opened claims it. */
const greetings = new Map<string, { last: number | null; show: boolean; channelId?: string; closed?: boolean }>();
function claimGreeting(orgId: string, channelId: string) {
  let g = greetings.get(orgId);
  if (!g) {
    const last = lastVisit(orgId);
    g = { last, show: isNewDay(last) };
    greetings.set(orgId, g);
    markVisit(orgId);
  }
  if (g.show && !g.channelId) g.channelId = channelId;
  return g;
}

/**
 * The sky band at the top of a channel on the first visit of the day: a greeting and what its agents did since. It
 * closes by itself a while after the person starts using the page, never under the pointer, gliding shut.
 */
export function ChannelWelcome({
  channelId,
  messages,
  agents,
}: {
  channelId: string;
  messages: Message[] | undefined;
  agents: Agent[];
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const overview = useOverview(org.id);
  const [greeting] = useState(() => claimGreeting(org.id, channelId));
  const [closed, setClosed] = useState(greeting.closed ?? false);
  const reduced = usePrefersReducedMotion();
  const box = useRef<HTMLElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const faces = useRef<HTMLDivElement>(null);
  const shut = useRef<HTMLButtonElement>(null);
  const shows =
    greeting.show && greeting.channelId === channelId && !closed && messages !== undefined && greeting.last !== null;
  // Glides shut: its height and the room above it fold to nothing as it fades, the conversation takes the room (the
  // list keeps what is read in place), then it leaves. With reduced motion it only fades.
  const close = () => {
    if (greeting.closed) return;
    greeting.closed = true;
    const el = box.current;
    if (!el || typeof el.animate !== "function") return setClosed(true);
    const gone = () => setClosed(true);
    const fold = [
      { height: `${el.offsetHeight}px`, minHeight: "0px", marginTop: getComputedStyle(el).marginTop, opacity: 1 },
      { height: "0px", minHeight: "0px", marginTop: "0px", opacity: 0 },
    ];
    el.animate(reduced ? [{ opacity: 1 }, { opacity: 0 }] : fold, {
      duration: reduced ? 160 : 240,
      easing: "ease-out",
      fill: "forwards",
    }).finished.then(gone, gone);
  };
  useCloseAfterUse(box, close, shows);
  if (!shows || greeting.last === null || !messages) return null;
  const since = greeting.last;
  const activity = agentActivitySince(messages, since);
  const names = joinNames(
    activity.agentIds.slice(0, 3).map((id) => dir.liveAgentName(id) ?? t("channel.unknownAgent")),
    t,
  );
  const waiting = overview.data?.approvalsWaitingForMe ?? 0;
  const firstName = me.user.name.split(/\s+/)[0] ?? me.user.name;
  const crew = (activity.agentIds.length ? activity.agentIds : agents.map((a) => a.id)).slice(0, 3);
  return (
    <section className="sky-welcome" aria-label={t("sky.welcome.label")} ref={box}>
      <PixelSky
        options={{
          pixel: 4,
          palette: SKY_TONES,
          sprites: { area: 1100, max: 30 },
          calm: () => [text.current],
          clear: () => [faces.current, shut.current],
          base: (u, v) => 0.9 - 0.38 * u - 0.5 * v,
          blobs: (tt) => [
            [0.2 + 0.05 * S(tt * 0.21), 0.25 + 0.05 * C(tt * 0.17), 0.12, 0.14],
            [0.62 + 0.08 * S(tt * 0.13), 0.4 + 0.08 * C(tt * 0.19), 0.08, 0.14],
            [0.85 + 0.05 * C(tt * 0.15), 0.95, 0.14, -0.3],
            [0.45 + 0.1 * C(tt * 0.11), 1, 0.1, -0.16],
          ],
        }}
      />
      <div className="sky-welcome__text" ref={text}>
        <span className="sky-welcome__when">
          {t("sky.welcome.lastVisit", { when: whenAt(t, i18n.language, new Date(since).toISOString()) })}
        </span>
        <h2 className="sky-welcome__title">
          {t(`sky.welcome.${dayPart(new Date().getHours())}`, { name: firstName })}
        </h2>
        <p className="sky-welcome__lead">
          {activity.count === 0
            ? t("sky.welcome.quiet")
            : activity.agentIds.length === 1
              ? t("sky.welcome.activityOne", { names, count: activity.count })
              : t("sky.welcome.activityMany", { names, count: activity.count })}{" "}
          {waiting > 0 && t("sky.welcome.approvals", { count: waiting })}
        </p>
      </div>
      {crew.length > 0 && (
        <div className="sky-welcome__crew" aria-hidden="true" ref={faces}>
          {crew.map((id) => (
            <AgentAvatar key={id} agentId={id} name={dir.liveAgentName(id) ?? ""} size="lg" />
          ))}
        </div>
      )}
      <button
        type="button"
        className="sky-welcome__close"
        aria-label={t("sky.welcome.dismiss")}
        onClick={close}
        ref={shut}
      >
        <Icon name="close" size={16} />
      </button>
    </section>
  );
}

/* ---------- Agent page: the cover in the agent's color ---------- */

/** The faces and pills on a sky, which its pixel agents keep clear of (`SkyOptions.clear`). */
type Clear = SkyOptions["clear"];

/**
 * The agent page's cover: only the light tones of the agent's color, fading into the page at the bottom, with a pool
 * of light behind its face so the face's own dither never melts into the sky's. Pixels are 2px and the few pixel
 * agents are all faint, so the cover stays calm next to the page's text; faster while it works. `clear`: its face
 * (first) and the buttons on it; the pool follows the face, else sits at `at` (0..1 across) near the bottom.
 */
export function AgentCover({
  color,
  busy,
  at = 0.1,
  clear,
}: {
  color: AgentColor;
  busy: boolean;
  at?: number;
  clear?: Clear;
}) {
  const host = useRef<HTMLDivElement>(null);
  return (
    <div className="agp-cover__sky" data-busy={busy || undefined} aria-hidden="true" ref={host}>
      <PixelSky options={agentCoverOptions(color, { busy, clear, pool: facePool(host, clear, at) })} />
    </div>
  );
}

/** A deep navy the cover's tones are pulled toward at night (a new agent waiting for its AI, ADR 0164). */
const NIGHT_NAVY = "#040818";

/**
 * Where a cover's face is, in shares of its box (the face's upper quarter, which sits on the sky): the first element
 * `clear` gives; without one, `at` across near the bottom.
 */
export function facePool(
  host: { current: HTMLElement | null },
  clear: Clear | undefined,
  at = 0.1,
): () => [number, number] {
  return () => {
    const face = clear?.()[0];
    const box = host.current?.getBoundingClientRect();
    if (!face || !box?.width || !box.height) return [at, 0.83];
    const f = face.getBoundingClientRect();
    return [(f.left + f.width / 2 - box.left) / box.width, (f.top + f.height / 4 - box.top) / box.height];
  };
}

/**
 * What a face standing in its own color's light stands on, for the ink beside its body (`Avatar`'s `ground`): that
 * light end of its color, in either theme, dark only on a deep custom color.
 */
export const agentLightGround = (color: AgentColor) => (isDarkSurface(gradientOf(color)[0]) ? "dark" : "light");

/**
 * What the face inside a cover (`agentCoverOptions`) stands on: the pool of light behind it, near white in the light
 * theme and its color's light end in the dark one (`agentLightGround`). On a deep custom color that end is as dark as
 * the dark page (undefined: the page's own).
 */
export const agentCoverGround = (color: AgentColor) => (agentLightGround(color) === "light" ? "light" : undefined);

/**
 * The agent page's cover sky (AgentCover), as options: only the light tones of its color, fading into the page at the
 * bottom, a pool of light behind its face so the face's own dither never melts into the sky's, 2 px pixels and a few
 * faint pixel agents. The new agent's card and its conversation's band use it too (ADR 0164): `night` (0..1, read on
 * every frame) pulls the tones toward a deep navy while the agent has no AI, and back as it gets one.
 *
 * `surface` is the token of what the sky sits on (the page by default; the card's well, the chat card's face), so its
 * last tone is that color and it ends with no seam. On a dark surface it is the window's surface rising into its
 * color, as the app's other skies are there (`softTones`): the color near the top and as a glow behind the face, the
 * rest melting into the dark below. The light theme's sky is the same as before.
 */
export function agentCoverOptions(
  color: AgentColor,
  o: { busy?: boolean; clear?: Clear; pool: () => [number, number]; night?: () => number; surface?: string },
): SkyOptions {
  const busy = o.busy ?? false;
  // Read with the tones on each frame (the theme can change), before the field is drawn.
  let dark = false;
  return {
    pixel: 2,
    surface: o.surface ?? "--bg",
    palette: (surface) => {
      dark = isDarkSurface(surface);
      const night = o.night?.() ?? 0;
      const toNight = (tones: string[]) =>
        night <= 0.001 ? tones : tones.map((tone, i) => mix(tone, NIGHT_NAVY, night * (0.9 - i * 0.07)));
      // Dark: from the surface (0) up to the color (last); the field puts the color on top and behind the face.
      if (dark) return toNight(softTones(color, surface));
      // Light: mid to near white, then most of the way to the surface: no deep tones on the cover.
      const light = agentTones(color).slice(3);
      return toNight([...light, mix(light[light.length - 1] ?? surface, surface, 0.6)]);
    },
    body: spriteTone(color),
    speed: busy ? 2.6 : 1,
    rise: busy ? 2.4 : 1,
    near: 0,
    faint: 1,
    sprites: busy ? { area: 5300, max: 14 } : { area: 10560, max: 8 },
    clear: o.clear,
    light: 0,
    // Light: lighter toward the bottom and the right, where the page's text starts. Dark: the color at the top, the
    // surface at the bottom (the pool lifts the face's glow back toward the color).
    base: (u, v, tt) =>
      dark
        ? 0.86 - 0.16 * u - 0.82 * v + 0.05 * S(u * 4 + tt * 0.5)
        : 0.28 + 0.3 * u + 0.62 * v * v + 0.05 * S(u * 4 + tt * 0.5),
    blobs: () => {
      const [x, y] = o.pool();
      return [[x, y, 0.3, dark ? 0.55 : 0.75]];
    },
  };
}

/**
 * The banner of a profile card: an agent's cover sky in its color (faster while it works, no sprites in so short a
 * band), or a person's soft sky fading into the card.
 */
export function ProfileSky({ color, person, busy = false }: { color: AgentColor; person?: boolean; busy?: boolean }) {
  return (
    <PixelSky
      options={
        person
          ? {
              pixel: 4,
              surface: "--raised",
              palette: (bg) => softTones(color, bg),
              light: 0.04,
              base: (u, v, tt) => Math.max(0, 1 - v * 0.9) * (0.5 + 0.3 * u + 0.06 * S(u * 7 + tt * 0.5)),
            }
          : {
              pixel: 4,
              palette: agentTones(color),
              speed: busy ? 2.6 : 1,
              light: 0,
              base: (u, v, tt) => 0.86 - 0.22 * u - 0.46 * v + 0.06 * S(u * 5 + tt * 0.6),
            }
      }
    />
  );
}

/**
 * Behind an agent's computer while its screen opens: its sky, calm, filling the stage. `clear`: the words on it.
 * In light, its day sky. In dark, the window's surface rising into its color, as the app's other skies do there.
 */
export function ComputerSky({ color, clear, still = false }: { color: AgentColor; clear?: Clear; still?: boolean }) {
  return (
    <span className="cmp-sky" aria-hidden="true">
      <PixelSky
        options={{
          pixel: 4,
          surface: "--raised",
          palette: (bg) => (isDarkSurface(bg) ? softTones(color, bg) : agentTones(color)),
          body: spriteTone(color),
          // `still`: no agents passing, where the sky is too small to hold one whole (a DM column's cover).
          sprites: still ? 0 : { area: 1400, max: 12 },
          clear,
          light: 0,
          base: (u, v, tt) => 0.78 - 0.18 * u - 0.4 * v + 0.06 * S(u * 5 + tt * 0.5),
        }}
      />
    </span>
  );
}

/* ---------- Sign in and sign up ---------- */

/**
 * The sign-in screen's horizon: soft tones rising from the page
 * at the bottom, a few agents passing. Calm, so the one question above stays the subject. `clear`: the form, where a
 * short screen brings it down onto the horizon.
 */
export function AuthHorizon({ clear }: { clear?: Clear }) {
  const opts: SkyOptions = {
    pixel: 4,
    surface: "--bg",
    palette: (bg) => softTones("sky", bg),
    body: spriteTone("sky"),
    near: 0,
    ceil: 0.3,
    light: 0.06,
    sprites: 6,
    clear,
    base: (u, v, tt) => {
      const s = Math.max(0, (v - 0.2) / 0.8);
      const e = s * s * (3 - 2 * s);
      return 0.78 * e + 0.05 * S(u * 4 + tt * 0.4) * e;
    },
    blobs: (tt) => [
      [0.2 + 0.1 * C(tt * 0.17), 0.95, 0.06, 0.08],
      [0.8 + 0.1 * S(tt * 0.13), 0.92, 0.06, 0.08],
    ],
  };
  return (
    <span className="auth__horizon" aria-hidden="true">
      <PixelSky options={opts} />
    </span>
  );
}

/**
 * The `/download` page's sky: the sign-in horizon turned over, soft tones at the top fading into the page, where the
 * app (the agents' home on this computer) is offered. Two agents pass; the title and the button stay clear.
 */
export function DownloadSky({ clear }: { clear?: Clear }) {
  const opts: SkyOptions = {
    pixel: 4,
    surface: "--bg",
    palette: (bg) => softTones("sky", bg),
    body: spriteTone("sky"),
    near: 0,
    ceil: 0.05,
    light: 0.06,
    sprites: 2,
    clear,
    base: (u, v, tt) => {
      const s = Math.max(0, 1 - v / 0.9);
      const e = s * s * (3 - 2 * s);
      return 0.72 * e + 0.05 * S(u * 4 + tt * 0.4) * e;
    },
    blobs: (tt) => [
      [0.15 + 0.08 * C(tt * 0.15), 0.08, 0.07, 0.07],
      [0.85 + 0.08 * S(tt * 0.12), 0.1, 0.07, 0.07],
    ],
  };
  return (
    <span className="dlp__sky" aria-hidden="true">
      <PixelSky options={opts} />
    </span>
  );
}

/* ---------- Small moments ---------- */

/**
 * Where a picture an agent is making will show (`ImageMaking`): the picture forming out of the agent's sky, in its
 * soft tones over the conversation's background (`formingField`); whole and still with reduced motion.
 */
export function ImageSky({ color }: { color: AgentColor }) {
  const reduced = usePrefersReducedMotion();
  return (
    <PixelSky
      options={{
        pixel: 4,
        surface: "--bg",
        palette: (bg) => softTones(color, bg),
        light: 0,
        base: (u, v, t) => formingField(u, v, reduced ? null : t),
      }}
    />
  );
}

/**
 * The top of a card where an agent waits on a person (question, approval): a light drift in its color. `seeThrough`:
 * where the field is empty the card's own fill shows (a request card on the bubbles' fill), not the raised face.
 */
export function CardSky({ color, seeThrough = false }: { color: AgentColor; seeThrough?: boolean }) {
  return (
    <span className="ac-approval__sky" aria-hidden="true">
      <PixelSky
        options={{
          pixel: 3,
          surface: "--raised",
          seeThrough,
          palette: (bg) => softTones(color, bg),
          light: 0,
          base: (u, v, tt) => {
            const fade = Math.max(0, 1 - v);
            return fade * fade * (0.18 + 0.32 * u * u + 0.06 * S(u * 7 + tt * 0.5));
          },
        }}
      />
    </span>
  );
}

/** The whole app loading (the workspace's first load): the sky rises and agents pass through it. */
export function BootSplash() {
  const { t } = useTranslation();
  const [start] = useState(() => (typeof performance === "undefined" ? 0 : performance.now()));
  const mark = useRef<HTMLDivElement>(null);
  return (
    <div className="sky-boot" role="status" aria-live="polite">
      <PixelSky
        options={{
          pixel: 4,
          palette: SKY_TONES,
          sprites: { area: 700, max: 40 },
          rise: 2.2,
          light: 0.12,
          clear: () => [mark.current],
          base: (u, v, tt) => {
            const fill = Math.min(1, (performance.now() - start) / 1800);
            return -0.3 + 1.15 * fill * (0.35 + 0.65 * v) + 0.05 * S(u * 6 + tt);
          },
        }}
      />
      <div className="sky-boot__in" ref={mark}>
        <Logo size={40} />
        <span>{t("sky.boot")}</span>
      </div>
    </div>
  );
}

/**
 * Readies a burst of an agent's colors from `from` (an approval's agent
 * avatar, else the button): place and colors are read now, since the card may
 * collapse once decided. Call the result when the action went through.
 */
export function prepareBurst(from: HTMLElement): () => void {
  const avatar =
    from.closest(".ac-approval, [data-burst], .ac-details")?.querySelector<HTMLElement>(".ac-avatar") ?? null;
  const box = (avatar ?? from).getBoundingClientRect();
  const css = avatar ? getComputedStyle(avatar) : null;
  const [skyTop, skyBottom] = agentGradient("sky");
  const top = css?.getPropertyValue("--av-top").trim() || skyTop;
  const bottom = css?.getPropertyValue("--av-bottom").trim() || skyBottom;
  return () =>
    pixelBurst(
      { x: box.left + box.width / 2, y: box.top + box.height / 2 },
      [bottom, mix(bottom, top, 0.5), top, mix(top, "#ffffff", 0.5), "#ffffff"],
      bottom,
    );
}

/* ---------- Sidebar ---------- */

/** The sky rising from the sidebar's bottom: fuller the more agents are working. No pixel agents (product decision: they drew the eye for nothing). */
export function SidebarHorizon({ working, total }: { working: number; total: number }) {
  const share = total > 0 ? Math.min(1, working / Math.min(total, 3)) : 0;
  const target = 0.2 + 0.6 * share;
  // Eases toward the new level frame by frame (at once with reduced motion, followed as it changes, as the sky does).
  const reduced = usePrefersReducedMotion();
  const level = useRef({ now: target, target });
  level.current.target = target;
  if (reduced) level.current.now = target;
  const opts: SkyOptions = {
    pixel: 4,
    surface: "--side",
    palette: (bg) => softTones("sky", bg),
    near: 0,
    ceil: 0.3,
    light: 0.06,
    sprites: 0,
    base: (u, v, tt) => {
      const s = Math.max(0, (v - 0.1) / 0.9);
      const e = s * s * (3 - 2 * s);
      return level.current.now * e * 0.7 + 0.04 * S(u * 5 + tt * 0.6) * e;
    },
    blobs: (tt) => {
      const l = level.current;
      l.now += (l.target - l.now) * 0.04;
      return [
        [0.3 + 0.2 * S(tt * 0.2), 0.95, 0.05, 0.1 * l.now],
        [0.75 + 0.15 * C(tt * 0.17), 0.9, 0.04, 0.1 * l.now],
      ];
    },
  };
  return (
    <span className="sidebar__horizon" aria-hidden="true">
      <PixelSky options={opts} />
    </span>
  );
}

/** The two parts of the workspace's sky, in CSS pixels: the Mac app's title bar over the sidebar (0 elsewhere). */
const workspaceSkyLayout = { bar: 0, side: 0 };
const WORKSPACE_SKY_PX = 4;

/**
 * The workspace's sky behind its header (the sidebar's top) and, in the Mac app, the title bar above it as one
 * sky: the Cloud's is day with pixel clouds drifting by, a server of one's own the same sky at dusk with a few
 * stars (`@agenteschat/ui` sky/workspace). Both parts read one field over their joint height and the same clouds
 * and stars (from the clock), so they meet without a seam.
 */
export function WorkspaceSky({ part, rail = false }: { part: "bar" | "side"; rail?: boolean }) {
  const box = useRef<HTMLSpanElement>(null);
  const hour = skyHourOf(window.location.host);
  const ink = useRef({ bright: 0, dim: 0 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      workspaceSkyLayout[part] = el.getBoundingClientRect().height;
    };
    measure();
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    watch?.observe(el);
    return () => {
      watch?.disconnect();
      workspaceSkyLayout[part] = 0;
    };
  }, [part]);
  const opts: SkyOptions = {
    pixel: WORKSPACE_SKY_PX,
    // The icon rail is its own glass; the title bar keeps the sidebar's paper.
    surface: rail && part === "side" ? "--glass-solid" : "--side",
    palette: (bg) => {
      const colors = workspaceInk(hour, bg, true);
      ink.current = { bright: pixelOf(colors.bright), dim: pixelOf(colors.dim) };
      return workspaceTones(hour, bg);
    },
    sprites: 0,
    light: 0,
    base: (u, v, tt) => {
      const { bar, side } = workspaceSkyLayout;
      const total = bar + side || 1;
      return headerField(u, (part === "bar" ? v * bar : bar + v * side) / total, tt);
    },
    after: ({ buf, w, h, still }) => {
      const { bar, side } = workspaceSkyLayout;
      const offset = part === "bar" ? 0 : Math.round(bar / WORKSPACE_SKY_PX);
      const rows = Math.round((bar + side) / WORKSPACE_SKY_PX) || h;
      // The clock, not this sky's own time: the other part draws the same clouds and stars. Still, one fixed moment, so
      // a redraw (a resize, a theme) shows the same sky.
      const now = still ? 0 : performance.now() / 1000;
      const draw = hour === "day" ? cloudAt : starAt;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const k = draw(x, y + offset, w, rows, now, HEADER_AREA);
          if (k) buf[y * w + x] = k === 2 ? ink.current.bright : ink.current.dim;
        }
    },
  };
  return (
    <span
      ref={box}
      className={cx("workspace-sky", `workspace-sky--${part}`, rail && "workspace-sky--rail")}
      aria-hidden="true"
    >
      <PixelSky options={opts} />
    </span>
  );
}

/** Under the workspace's full-screen menu (MenuOverlay): a calm horizon in soft tones, no sprites. */
export function MenuHorizon() {
  const opts: SkyOptions = {
    pixel: 4,
    surface: "--bg",
    palette: (bg) => softTones("sky", bg),
    body: spriteTone("sky"),
    near: 0,
    ceil: 0.3,
    light: 0.04,
    sprites: 0,
    base: (u, v, tt) => {
      const s = Math.max(0, (v - 0.1) / 0.9);
      const e = s * s * (3 - 2 * s);
      return 0.32 * e + 0.04 * S(u * 5 + tt * 0.6) * e;
    },
    blobs: (tt) => [
      [0.3 + 0.2 * S(tt * 0.2), 0.95, 0.05, 0.04],
      [0.75 + 0.15 * C(tt * 0.17), 0.9, 0.04, 0.04],
    ],
  };
  return <PixelSky options={opts} />;
}

/* ---------- Onboarding ---------- */

/**
 * The onboarding rail's horizon: soft tones rising from the rail's surface into
 * the sky (no edge), a little higher with each step done; the guide sits on it, its sprites kept off it (`clear`).
 */
export function OnboardingHorizon({ progress, clear }: { progress: number; clear?: Clear }) {
  const target = 0.45 + 0.4 * Math.max(0, Math.min(1, progress));
  const reduced = usePrefersReducedMotion();
  const level = useRef({ now: target, target });
  level.current.target = target;
  if (reduced) level.current.now = target;
  const opts: SkyOptions = {
    pixel: 4,
    surface: "--side",
    palette: (bg) => softTones("sky", bg),
    body: spriteTone("sky"),
    near: 0,
    ceil: 0.3,
    light: 0.06,
    // Three on a full horizon, fewer on the short one under the steps of a short window.
    sprites: { area: 2000, max: 3 },
    clear,
    base: (u, v, tt) => {
      const s = Math.max(0, (v - 0.08) / 0.92);
      const e = s * s * (3 - 2 * s);
      return level.current.now * e * 0.85 + 0.05 * S(u * 4 + tt * 0.5) * e;
    },
    blobs: (tt) => {
      const l = level.current;
      l.now += (l.target - l.now) * 0.04;
      return [
        [0.2 + 0.1 * C(tt * 0.17), 0.95, 0.05, 0.1 * l.now],
        [0.8 + 0.1 * S(tt * 0.13), 0.92, 0.05, 0.1 * l.now],
      ];
    },
  };
  return (
    <span className="onb__horizon" aria-hidden="true">
      <PixelSky options={opts} />
    </span>
  );
}

/* ---------- Criar agente ---------- */

/** The live preview's cover: the draft agent's own sky, lighter right behind it so the body reads. */
export function AgentPreviewSky({ color, clear }: { color: AgentColor; clear?: Clear }) {
  return (
    <PixelSky
      options={{
        pixel: 4,
        palette: agentTones(color),
        body: spriteTone(color),
        sprites: 4,
        clear,
        light: 0,
        base: (u, v, tt) => {
          const dx = (u - 0.5) * 1.6;
          const dy = (v - 0.78) * 1.4;
          return 0.86 - 0.28 * u - 0.5 * v + 0.42 * Math.exp(-(dx * dx + dy * dy) / 0.12) + 0.06 * S(u * 5 + tt * 0.4);
        },
      }}
    />
  );
}

/** The created moment: the new agent's sky, a halo where it stands (`at`, in 0..1) and calm behind the words. */
export function AgentBornSky({
  color,
  at,
  calm,
  clear,
}: {
  color: AgentColor;
  at: [number, number];
  calm: () => (Element | null)[];
  clear?: Clear;
}) {
  return (
    <PixelSky
      options={{
        pixel: 4,
        palette: agentTones(color),
        body: spriteTone(color),
        sprites: { area: 1200, max: 18 },
        calm,
        clear,
        base: (u, v, tt) => 0.72 - 0.2 * u - 0.42 * v + 0.05 * S(u * 6 + tt * 0.5) + 0.04 * C(v * 7 - tt * 0.3),
        blobs: () => [[at[0], at[1], 0.06, 0.42]],
      }}
    />
  );
}

/** The onboarding's last card: a small sky, calm behind its text, its agents off the faces (`clear`). */
export function WelcomeSky({ calm, clear }: { calm: () => (Element | null)[]; clear?: Clear }) {
  return (
    <PixelSky
      options={{
        pixel: 4,
        palette: SKY_TONES,
        sprites: { area: 1300, max: 24 },
        calm,
        clear,
        base: (u, v) => 0.95 - 0.4 * u - 0.45 * v,
        blobs: (tt) => [
          [0.2 + 0.05 * S(tt * 0.21), 0.25 + 0.05 * C(tt * 0.17), 0.12, 0.12],
          [0.85 + 0.05 * C(tt * 0.15), 0.95, 0.14, -0.3],
          [0.5 + 0.1 * C(tt * 0.11), 1, 0.1, -0.16],
        ],
      }}
    />
  );
}

/** Wiki: the top of "agents that use this page" (a slow drift) or the glow behind a finished import. */
export function WikiSky({ variant }: { variant: "strip" | "glow" }) {
  return (
    <span className={`wiki-sky wiki-sky--${variant}`} aria-hidden="true">
      <PixelSky
        options={
          variant === "strip"
            ? {
                pixel: 2,
                surface: "--raised",
                palette: (bg) => softTones("sky", bg),
                light: 0,
                base: (u, v, tt) => {
                  const c = ((tt * 0.22) % 1.6) - 0.3;
                  const d = u - c;
                  return 0.08 + 0.45 * Math.exp(-(d * d) / 0.05) + 0.3 * (1 - v);
                },
              }
            : {
                pixel: 4,
                surface: "--raised",
                palette: (bg) => softTones("sky", bg),
                light: 0,
                base: (u, v, tt) => {
                  const dx = (u - 0.5) * 2.2;
                  const dy = (v - 0.6) * 1.3;
                  return 0.75 * Math.exp(-(dx * dx + dy * dy) / 0.22) + 0.05 * S(tt * 0.8 + u * 3);
                },
              }
        }
      />
    </span>
  );
}
