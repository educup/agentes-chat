import { ProviderError } from "./types";

/**
 * Video generation (ADR 0293): one catalog of video models, apart from the chat models' `MODEL_CATALOG` and the image
 * models' `IMAGE_CATALOG`, so they never show up in model pickers, the router or Automático. Pure data and arithmetic:
 * the apps import it (`@agenteschat/providers/videos`) to list and price models without the SDKs. Only the Model
 * Gateway calls a provider's `startVideo` and `checkVideo`.
 *
 * A clip takes minutes, so a request is a job at its provider: `startVideo` hands it over and answers with the job's
 * id, `checkVideo` says whether it is still working, failed, or done with the video's bytes.
 */

/** The shapes a clip can take (each model takes some of them). */
export type VideoAspect = "16:9" | "9:16" | "1:1" | "4:3" | "3:4";
export const VIDEO_ASPECTS: readonly VideoAspect[] = ["16:9", "9:16", "1:1", "4:3", "3:4"];
export const isVideoAspect = (value: unknown): value is VideoAspect => VIDEO_ASPECTS.includes(value as VideoAspect);

/** How sharp: 720p or 1080p. Larger clips don't fit a Drive file (`MAX_VIDEO_BYTES`). */
export type VideoResolution = "720p" | "1080p";
export const VIDEO_RESOLUTIONS: readonly VideoResolution[] = ["720p", "1080p"];
export const isVideoResolution = (value: unknown): value is VideoResolution =>
  VIDEO_RESOLUTIONS.includes(value as VideoResolution);

/** The longest clip one request makes, in seconds: longer pieces are made scene by scene. */
export const MAX_VIDEO_SECONDS = 15;
/** The longest prompt a request takes, in characters. */
export const MAX_VIDEO_PROMPT_CHARS = 4000;
/** The largest video kept (a Drive file's limit): bigger answers are refused, not cut. */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

/** Who makes a video model: providers of `PROVIDERS` that have a video API. */
export type VideoProviderId = "gemini" | "openrouter";

/** A price per second of video, in nano-USD (1e-9 USD), by resolution: with sound, and without where it is apart. */
export interface VideoSecondPrice {
  audio: number;
  /** Without sound, where the model can leave it out and it costs less; absent: the same as with it. */
  silent?: number;
}

export interface VideoModelInfo {
  provider: VideoProviderId;
  /** What people read: the maker's name for it. */
  label: string;
  /** The id sent to the provider's API. */
  apiModel: string;
  /** The lengths it makes, in seconds, ascending. */
  seconds: readonly number[];
  aspects: readonly VideoAspect[];
  resolutions: readonly VideoResolution[];
  /** Its clips carry sound (speech, effects, music) made with the picture. */
  audio: boolean;
  /** Sound can be left out (`audio: false` in a request); otherwise a clip always has it. */
  audioOptional: boolean;
  /** It starts from a picture (the first frame), and ends on one too when `lastFrame` is true. */
  firstFrame: boolean;
  lastFrame: boolean;
  /** The most seconds when it starts and ends on a picture, where that is shorter. */
  framedSecondsMax?: number;
  /**
   * What a second costs by resolution. The provider's reported cost wins where it reports one (OpenRouter's
   * `usage.cost`): these then reserve the budget before the call, and price a call that reported nothing.
   */
  price: Partial<Record<VideoResolution, VideoSecondPrice>>;
  /** The provider reports what each clip cost. */
  reportsCost: boolean;
  /** The day its price was read on the maker's page (each clip is priced at its time). */
  pricedAt: string;
}

const usd = (value: number) => Math.round(value * 1e9);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const WIDE_AND_TALL: readonly VideoAspect[] = ["16:9", "9:16"];

/**
 * Video models by id, the default first: a workspace's default is the first one it has a key for (ADR 0293). Prices
 * from each maker's page or OpenRouter's model list (`GET /api/v1/videos/models`) on 2026-12-09. Google retired Veo
 * from the Gemini API on 2026-10-22; with a Gemini key, clips come from Gemini Omni Flash. Update the table when prices
 * change: usage rows keep the cost of their time.
 */
export const VIDEO_CATALOG: Record<string, VideoModelInfo> = {
  "gemini-omni-1.2-flash": {
    provider: "gemini",
    label: "Gemini Omni Flash",
    apiModel: "gemini-omni-1.2-flash",
    seconds: range(3, 15),
    aspects: WIDE_AND_TALL,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: false,
    firstFrame: true,
    lastFrame: true,
    // Two pictures (start and end) make an interpolation of at most 10 s; Google refuses longer.
    framedSecondsMax: 10,
    price: { "720p": { audio: usd(0.069504) }, "1080p": { audio: usd(0.104256) } },
    reportsCost: false,
    pricedAt: "2026-12-09",
  },
  "openrouter:google/veo-3.1-fast": {
    provider: "openrouter",
    label: "Veo 3.1 Fast",
    apiModel: "google/veo-3.1-fast",
    seconds: [4, 6, 8],
    aspects: WIDE_AND_TALL,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: true,
    firstFrame: true,
    lastFrame: true,
    price: { "720p": { audio: usd(0.1), silent: usd(0.08) }, "1080p": { audio: usd(0.12), silent: usd(0.1) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
  "openrouter:google/veo-3.1": {
    provider: "openrouter",
    label: "Veo 3.1",
    apiModel: "google/veo-3.1",
    seconds: [4, 6, 8],
    aspects: WIDE_AND_TALL,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: true,
    firstFrame: true,
    lastFrame: true,
    price: { "720p": { audio: usd(0.4), silent: usd(0.2) }, "1080p": { audio: usd(0.4), silent: usd(0.2) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
  "openrouter:google/gemini-omni-1.2-flash": {
    provider: "openrouter",
    label: "Gemini Omni Flash (OpenRouter)",
    apiModel: "google/gemini-omni-1.2-flash",
    seconds: range(3, 15),
    aspects: WIDE_AND_TALL,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: false,
    firstFrame: true,
    lastFrame: true,
    framedSecondsMax: 10,
    price: { "720p": { audio: usd(0.069504) }, "1080p": { audio: usd(0.104256) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
  "openrouter:bytedance/seedance-2.0": {
    provider: "openrouter",
    label: "Seedance 2.0",
    apiModel: "bytedance/seedance-2.0",
    seconds: range(4, 15),
    aspects: VIDEO_ASPECTS,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: true,
    firstFrame: true,
    lastFrame: true,
    // Billed per video token (about 21,600 a second at 720p and 48,600 at 1080p, at 24 frames a second): the
    // reported cost settles it, these reserve it with room.
    price: { "720p": { audio: usd(0.16) }, "1080p": { audio: usd(0.4) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
  "openrouter:x-ai/grok-imagine-video-1.5": {
    provider: "openrouter",
    label: "Grok Imagine Video 1.5",
    apiModel: "x-ai/grok-imagine-video-1.5",
    seconds: range(1, 15),
    aspects: VIDEO_ASPECTS,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: false,
    firstFrame: true,
    lastFrame: true,
    price: { "720p": { audio: usd(0.14) }, "1080p": { audio: usd(0.25) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
  "openrouter:alibaba/wan-3.0": {
    provider: "openrouter",
    label: "Wan 3.0",
    apiModel: "alibaba/wan-3.0",
    seconds: range(2, 15),
    aspects: VIDEO_ASPECTS,
    resolutions: ["720p", "1080p"],
    audio: true,
    audioOptional: false,
    firstFrame: true,
    lastFrame: true,
    price: { "720p": { audio: usd(0.1) }, "1080p": { audio: usd(0.2) } },
    reportsCost: true,
    pricedAt: "2026-12-09",
  },
};

/** The catalog's ids, in the order a workspace's default is picked. */
export const VIDEO_MODEL_IDS = Object.keys(VIDEO_CATALOG);

export const videoModelInfo = (model: string): VideoModelInfo | undefined =>
  Object.hasOwn(VIDEO_CATALOG, model) ? VIDEO_CATALOG[model] : undefined;

export const isVideoModel = (model: string) => videoModelInfo(model) !== undefined;

/** A picture a clip starts or ends on, base64. */
export interface VideoFrame {
  mediaType: string;
  data: string;
}

export interface VideoRequest {
  /** An id of `VIDEO_CATALOG` (the gateway sends the provider's own). */
  model: string;
  prompt: string;
  seconds: number;
  aspect: VideoAspect;
  resolution: VideoResolution;
  /** With sound; only a model whose sound is optional leaves it out. */
  audio: boolean;
  firstFrame?: VideoFrame;
  lastFrame?: VideoFrame;
  signal?: AbortSignal;
}

/** What each video call carries besides the request: the key. */
export interface VideoCallOptions {
  apiKey: string;
}

/** A clip handed to its provider: the job to ask about (`checkVideo`). */
export interface VideoJob {
  jobId: string;
}

export interface MadeVideo {
  mediaType: string;
  bytes: Uint8Array;
}

/** Where a job stands: still working (how far, when the provider says), failed, or done with the video. */
export type VideoCheck =
  | { state: "working"; progress?: number }
  | { state: "failed"; error: ProviderError }
  | { state: "done"; video: MadeVideo; costNanoUsd?: number };

/** A provider refusing a prompt or a clip (its safety rules) says this: people read it was refused, not that it broke. */
export const VIDEO_BLOCKED_WORDS = "the provider refused to make this video";

/** A refusal of the prompt or of the clip made, with the provider's words when it gave any. */
export const videoBlockedError = (said?: string) =>
  new ProviderError(
    `${VIDEO_BLOCKED_WORDS}${said ? `: ${said}` : ""}`,
    false,
    400,
    undefined,
    said ? said.replace(/\s+/g, " ").trim().slice(0, 300) : undefined,
  );

/** Whether a failure is the provider refusing the prompt or the clip (`videoBlockedError`). */
export const isVideoBlocked = (error: unknown) =>
  error instanceof ProviderError && error.message.startsWith(VIDEO_BLOCKED_WORDS);

/** Width over height. */
function ratioOf(aspect: VideoAspect): number {
  const [w, h] = aspect.split(":").map(Number);
  return (w ?? 1) / (h ?? 1);
}

/** The model's aspect nearest to the one asked (its own when it takes it). */
export function nearestVideoAspect(info: Pick<VideoModelInfo, "aspects">, aspect: VideoAspect): VideoAspect {
  if (info.aspects.includes(aspect)) return aspect;
  const want = Math.log(ratioOf(aspect));
  let best = info.aspects[0] ?? "16:9";
  for (const a of info.aspects) {
    if (Math.abs(Math.log(ratioOf(a)) - want) < Math.abs(Math.log(ratioOf(best)) - want)) best = a;
  }
  return best;
}

/** The model's length nearest to the one asked, the shorter on a tie; 8 s when none is asked (or its nearest). */
export function nearestVideoSeconds(info: Pick<VideoModelInfo, "seconds">, seconds?: number): number {
  const want = seconds !== undefined && Number.isFinite(seconds) ? seconds : 8;
  let best = info.seconds[0] ?? 8;
  for (const s of info.seconds) if (Math.abs(s - want) < Math.abs(best - want)) best = s;
  return best;
}

/** A clip's size in pixels, by its shape and resolution (the short side is the resolution's). */
export function videoPixels(aspect: VideoAspect, resolution: VideoResolution): { width: number; height: number } {
  const short = resolution === "1080p" ? 1080 : 720;
  const ratio = ratioOf(aspect);
  const long = Math.round((short * Math.max(ratio, 1 / ratio)) / 2) * 2;
  return ratio >= 1 ? { width: long, height: short } : { width: short, height: long };
}

/** What one second costs at a resolution, with or without sound (nano-USD). */
function secondPrice(info: VideoModelInfo, resolution: VideoResolution, audio: boolean): number {
  const price = info.price[resolution] ?? info.price["1080p"] ?? info.price["720p"];
  if (!price) throw new Error(`${info.label} has no price at ${resolution}`);
  return !audio && info.audioOptional && price.silent !== undefined ? price.silent : price.audio;
}

/** The most a request can cost (reserved against the agent's budget before the call). */
export function maxVideoCostNanoUsd(
  model: string,
  request: Pick<VideoRequest, "seconds" | "resolution" | "audio">,
): number {
  const info = videoModelInfo(model);
  if (!info) throw new Error(`Video model ${model} is not in the catalog`);
  return Math.ceil(secondPrice(info, request.resolution, request.audio) * request.seconds);
}

/** What a clip cost, settled when it is done: the provider's reported cost, else the catalog's price of its seconds. */
export function videoCostNanoUsd(
  model: string,
  request: Pick<VideoRequest, "seconds" | "resolution" | "audio">,
  reported?: number,
): number {
  if (reported !== undefined && Number.isFinite(reported) && reported >= 0) return Math.round(reported);
  return maxVideoCostNanoUsd(model, request);
}

/** A typical clip's price in USD (8 s, 720p, with sound), for a model's line in a list. */
export function typicalVideoCostUsd(model: string): number | null {
  const info = videoModelInfo(model);
  if (!info) return null;
  const seconds = nearestVideoSeconds(info);
  return maxVideoCostNanoUsd(model, { seconds, resolution: info.resolutions[0] ?? "720p", audio: true }) / 1e9;
}

/** What a video's first bytes say it is (never trusted from the answer): MP4/MOV by its `ftyp` box, else WebM. */
export function videoTypeOf(bytes: Uint8Array): string | null {
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return "video/webm";
  return null;
}

/** A provider's video bytes as a `MadeVideo`: refused over `MAX_VIDEO_BYTES` or when they aren't a video. */
export function madeVideo(bytes: Uint8Array): MadeVideo {
  if (bytes.byteLength > MAX_VIDEO_BYTES) throw new ProviderError("the provider's video is too large to keep", false);
  const mediaType = videoTypeOf(bytes);
  if (!mediaType) throw new ProviderError("could not read the provider's video", true);
  return { mediaType, bytes };
}

/** A base64 video of a provider's answer as a `MadeVideo` (`madeVideo`), refused before decoding when too large. */
export function decodeVideo(data: string): MadeVideo {
  const clean = data.replace(/^data:[^;,]+;base64,/, "").replace(/\s+/g, "");
  if (clean.length > Math.ceil((MAX_VIDEO_BYTES * 4) / 3) + 4)
    throw new ProviderError("the provider's video is too large to keep", false);
  return madeVideo(new Uint8Array(Buffer.from(clean, "base64")));
}
