/**
 * The launch splash: pure pieces the screen and the tests share. No React Native imports. Times in seconds, sizes in
 * points.
 *
 * Hide and seek. It starts on the native launch image (the app's agent in the middle), then the app shows faintly
 * behind a fogged glass (the home already drawn under the splash) while the agent counts with its eyes closed. Once
 * the app is ready it finds you: wide eyes, a jump, the glass bursts into pixels and the app is there, the agent
 * smiling as it goes.
 */
export const LAUNCH = {
  /** How long it waits before one line says why it is still here. */
  lineAfter: 2.5,
  /** The glass fogging in over the native image's plain background, as the app shows faintly behind it. */
  fogIn: 0.35,
  /** The shortest it counts before it may find you: long enough to read as a game, not a blink. */
  counting: 0.9,
  /** Leaving with reduced motion: the glass and the agent fade together. */
  reducedExit: 0.25,
  /** Waiting on something the person can act on (a server that doesn't answer): the agent's height, as a share. */
  waitingAgent: 0.3,
} as const;

/** The native Vilin launch image is 120 pt wide. */
export const NATIVE_IMAGE = 120;
/** Found you, seconds from that moment: the jump, the glass bursting, the smile, the agent going. */
export const FOUND = {
  jump: 0.3,
  /** How high it jumps (points). */
  height: 36,
  glass: 0.28,
  burst: 0.5,
  fadeAt: 0.5,
  fade: 0.3,
} as const;

/** From finding you until the app alone shows. */
export const FOUND_TOTAL = FOUND.fadeAt + FOUND.fade;

/** Whether one line says why it waits: only once it's late, then why (no network, or just slow). */
export function waitLine(late: boolean, offline: boolean): "offline" | "slow" | null {
  if (!late) return null;
  return offline ? "offline" : "slow";
}

const clamp01 = (x: number) => {
  "worklet";
  return x < 0 ? 0 : x > 1 ? 1 : x;
};
const outCubic = (x: number) => {
  "worklet";
  return 1 - (1 - clamp01(x)) ** 3;
};

/** How far up it is in its jump (points, 0 on the ground). */
export function jumpAt(e: number): number {
  "worklet";
  if (e <= 0 || e >= FOUND.jump) return 0;
  return Math.sin((e / FOUND.jump) * Math.PI) * FOUND.height;
}

/** How much of the glass is left (1 → 0 as it bursts). */
export function glassAt(e: number): number {
  "worklet";
  return 1 - outCubic(e / FOUND.glass);
}

/** The agent's own opacity as it goes. */
export function agentAt(e: number): number {
  "worklet";
  return 1 - clamp01((e - FOUND.fadeAt) / FOUND.fade);
}

/** One pixel of the burst glass: its direction (radians), how far it flies (points) and its tone (0 light, 1 sky). */
export interface Shard {
  angle: number;
  reach: number;
  tone: 0 | 1;
}

const hash = (i: number) => {
  const s = Math.sin(i * 91.7) * 43758.5453;
  return s - Math.floor(s);
};

/** The burst's pixels: the same every launch. */
export const SHARDS: readonly Shard[] = Array.from({ length: 70 }, (_, i) => ({
  angle: hash(i) * Math.PI * 2,
  reach: 100 + hash(i + 9) * 300,
  tone: i % 3 === 0 ? 1 : 0,
}));

/** Where a shard is `e` seconds after the burst (offset from the agent's center) and its side; null once gone. */
export function shardAt(shard: Shard, e: number): { dx: number; dy: number; side: number } | null {
  "worklet";
  const k = e / FOUND.burst;
  if (k <= 0 || k >= 1) return null;
  const d = shard.reach * outCubic(k);
  return { dx: Math.cos(shard.angle) * d, dy: Math.sin(shard.angle) * d, side: 7 * (1 - k) };
}
