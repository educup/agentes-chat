/**
 * Pure helpers shared by the app's screens: agent looks, names, grammar,
 * times and the fuse of a request. No React Native, no i18n (screens turn
 * the keys into words).
 */

import { isFeminineName } from "@agenteschat/client/lib/grammar";
import { plainLine } from "@agenteschat/client/lib/markdown";
import { isAgentImage } from "@agenteschat/tokens/look";
import { type AgentColorName, isHexColor } from "@agenteschat/ui/agent/engine";

/**
 * Why a change of an agent's image (ADR 0282) didn't go through, for its toast: `unsupported` when the server is from
 * before agents had images (its answer to the call is "Route not found", there being no such route), else `failed`.
 */
export function agentImageRefusal(error: unknown): "unsupported" | "failed" {
  const e = error as { status?: unknown; message?: unknown } | null;
  return e?.status === 404 && typeof e.message === "string" && /^route not found$/i.test(e.message)
    ? "unsupported"
    : "failed";
}

/** The preset colors; a custom "#rrggbb" ("Personalizar") is a color too. */
export const AGENT_COLORS = ["sky", "indigo", "violet", "rose", "amber", "green", "teal", "graphite"] as const;
export type AgentColor = AgentColorName;
export const AGENT_EYES = ["round", "dots", "wide", "happy", "sleepy"] as const;
export type AgentEyes = (typeof AGENT_EYES)[number];
export const AGENT_ACCESSORIES = [
  "none",
  "hat",
  "cap",
  "headphones",
  "bow",
  "crown",
  "antenna",
  "headset",
  "beanie",
  "party",
  "flower",
  "scarf",
] as const;
export type AgentAccessory = (typeof AGENT_ACCESSORIES)[number];

export interface AgentLook {
  color: AgentColor;
  eyes: AgentEyes;
  accessory?: AgentAccessory;
  /** Its own image's address (ADR 0282), shown instead of the drawn look. */
  image?: string;
}

const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;

/** A stored color the engine can draw: a preset or a custom "#rrggbb" (lowercased), else undefined. */
export const colorOf = (v: unknown): AgentColor | undefined =>
  pick(AGENT_COLORS, v) ?? (isHexColor(v) ? (v.toLowerCase() as AgentColor) : undefined);

/** The look the engine draws: only known values (the backend's allow-list), else the default agent. */
export function agentLook(agent: { appearance?: unknown } | null | undefined): AgentLook {
  const raw = agent?.appearance;
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const accessory = pick(AGENT_ACCESSORIES, o.accessory);
  return {
    color: colorOf(o.color) ?? "sky",
    eyes: pick(AGENT_EYES, o.eyes) ?? "round",
    ...(accessory && accessory !== "none" ? { accessory } : {}),
    // Only the server's address: a bundle's picture (`data:`) is never an agent's face here.
    ...(isAgentImage(o.image) && !o.image.startsWith("data:") ? { image: o.image } : {}),
  };
}

/** Which grammar keys to use with a name (`mobile.grammar.*F` / `*M`), by the web's rule. */
export const genderOf = (name: string): "F" | "M" => (isFeminineName(name) ? "F" : "M");

/** The letter on a person's avatar. */
export function initialOf(name: string) {
  const first = name.trim().charAt(0);
  return first ? first.toUpperCase() : "?";
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Whole days between the day of `iso` and today (0 = today), in local time. */
export function daysAgo(iso: string, now = new Date()) {
  return Math.round((startOfDay(now) - startOfDay(new Date(iso))) / 86_400_000);
}

/** How a time is said in a list: the clock today, "Ontem", the weekday this week, else the date. */
export type WhenKind = "time" | "yesterday" | "weekday" | "date";
export function whenKind(iso: string, now = new Date()): WhenKind {
  const days = daysAgo(iso, now);
  if (days <= 0) return "time";
  if (days === 1) return "yesterday";
  if (days < 7) return "weekday";
  return "date";
}

/** The time `useNow` keeps, and how often its interval reads it. */
export interface PacedClock {
  every: number;
  now: number;
}

/**
 * `useNow`'s clock once asked to move every `every` ms, at `at`. The same pace keeps the time its interval last read, so
 * every draw in between reads the same and a count steps evenly; a new pace reads it afresh, as the time kept can be a
 * whole interval of the old pace old (a minute's, just as a count of seconds starts).
 */
export const pacedClock = (clock: PacedClock, every: number, at: number): PacedClock =>
  clock.every === every ? clock : { every, now: at };

/** "Bom dia", "Boa tarde", "Boa noite" by the hour. */
export function greetingKey(now = new Date()): "morning" | "afternoon" | "evening" {
  const h = now.getHours();
  if (h >= 5 && h < 12) return "morning";
  if (h >= 12 && h < 18) return "afternoon";
  return "evening";
}

export { firstName } from "@agenteschat/client/lib/format";

/** Ids that are safe to put in a route. */
export const isSafeId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id);

/** One line of text for previews: no Markdown marks, spaces collapsed. */
export const previewOf = plainLine;
