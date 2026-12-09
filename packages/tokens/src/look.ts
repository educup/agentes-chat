/** An agent's look, the allow-list the server keeps too: plain values every platform and `@agenteschat/client` share. */

/** The agent symbol's preset colors (sky is the default identity); a custom "#rrggbb" is allowed too. */
export const AGENT_COLORS = ["sky", "indigo", "violet", "rose", "amber", "green", "teal", "graphite"] as const;
export type AgentColor = (typeof AGENT_COLORS)[number] | `#${string}`;

/** Mirrors `isHexColor` in packages/ui/src/agent/engine.js, which imports nothing so plain pages can load it. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export const AGENT_EYES = ["round", "dots", "wide", "happy", "sleepy"] as const;
export type AgentEyes = (typeof AGENT_EYES)[number];

/** Pixel accessories drawn by the agent engine (`ACCESSORIES` in `@agenteschat/ui`'s agent engine; same list, "none" first). */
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

export interface AgentAppearance {
  color?: AgentColor;
  eyes?: AgentEyes;
  accessory?: AgentAccessory;
  /**
   * Its own image (ADR 0282), shown instead of the drawn look: the server's address for it, or, in an import bundle
   * only, the picture itself as a `data:` URL. The drawn look stays beside it for what draws only one (stickers).
   */
  image?: string;
}

/** The drawn look with all three parts, as the editors hold it: the image has its own calls. */
export type DrawnLook = Required<Omit<AgentAppearance, "image">>;

/** A canonical id (lower-case UUID), as Postgres writes one: the only spelling an image's address carries. */
const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** An agent image's address as the server writes it (`/api/app/agent-images/{orgId}/{agentId}/{hash}.webp`). */
const IMAGE_ADDRESS = new RegExp(`^/api/app/agent-images/(${ID})/(${ID})/([0-9a-f]{16}\\.webp)$`);
/** A picture carried in an import bundle: PNG, JPEG or WebP as base64, up to the server's 2 MB once decoded. */
const IMAGE_DATA = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_DATA_CHARS = 3_000_000;

/**
 * An agent image's address read back (ADR 0282): its workspace, its agent and its file, or null for anything that
 * isn't exactly one the server writes (canonical ids, a content hash). Every reader of a stored address goes through
 * it, so no part of a blob's key ever comes from anything else.
 */
export function parseAgentImageAddress(v: unknown): { orgId: string; agentId: string; file: string } | null {
  const m = typeof v === "string" ? IMAGE_ADDRESS.exec(v) : null;
  return m?.[1] && m[2] && m[3] ? { orgId: m[1], agentId: m[2], file: m[3] } : null;
}

/** Whether `v` is an image a look may carry: the server's address, or a bundle's picture. Nothing else is ever drawn. */
export const isAgentImage = (v: unknown): v is string =>
  typeof v === "string" && (IMAGE_ADDRESS.test(v) || (v.length <= IMAGE_DATA_CHARS && IMAGE_DATA.test(v)));

const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;

/** Only known values (the backend's allow-list); anything else falls back to the default look. */
export function normalizeAppearance(raw: unknown): AgentAppearance {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    color:
      pick(AGENT_COLORS, o.color) ??
      (typeof o.color === "string" && HEX_COLOR.test(o.color) ? (o.color.toLowerCase() as AgentColor) : undefined),
    eyes: pick(AGENT_EYES, o.eyes),
    accessory: pick(AGENT_ACCESSORIES, o.accessory),
    ...(isAgentImage(o.image) ? { image: o.image } : {}),
  };
}
