import { describe, expect, test } from "bun:test";
import {
  createGeminiProvider,
  createOpenRouterProvider,
  isVideoBlocked,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_SECONDS,
  madeVideo,
  maxVideoCostNanoUsd,
  nearestVideoAspect,
  nearestVideoSeconds,
  ProviderError,
  providerCause,
  typicalVideoCostUsd,
  VIDEO_MODEL_IDS,
  type VideoCheck,
  type VideoRequest,
  videoCostNanoUsd,
  videoModelInfo,
  videoPixels,
  videoTypeOf,
} from "../src";
import { createFakeProvider, fakeVideoMp4 } from "../src/fake";

/** A tiny MP4 (its `ftyp` box, then the prompt): what a provider's clip looks like to the checks here. */
const MP4 = fakeVideoMp4("a lighthouse at dusk");
const MP4_B64 = Buffer.from(MP4).toString("base64");

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

/** A transport answering each request with the next scripted answer (the last one repeats). No network. */
function answers(...replies: (Response | (() => Response))[]) {
  const sent: Sent[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const raw = init?.body;
    sent.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : null,
    });
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    if (!reply) throw new Error("no scripted answer");
    return typeof reply === "function" ? reply() : reply.clone();
  }) as unknown as typeof fetch;
  return { fetcher, sent };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const mp4 = (bytes: Uint8Array = MP4) =>
  new Response(bytes, {
    status: 200,
    headers: { "content-type": "video/mp4", "content-length": String(bytes.length) },
  });

const request = (over: Partial<VideoRequest> = {}): VideoRequest => ({
  model: "google/veo-3.1-fast",
  prompt: "a lighthouse at dusk, the camera slowly pushing in",
  seconds: 8,
  aspect: "16:9",
  resolution: "720p",
  audio: true,
  ...over,
});

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("the video catalog", () => {
  test("every model has lengths within the cap, a price at each resolution it makes, and a priced date", () => {
    for (const id of VIDEO_MODEL_IDS) {
      const info = videoModelInfo(id);
      if (!info) throw new Error(`${id} is not in the catalog`);
      expect(info.seconds.length).toBeGreaterThan(0);
      expect(Math.max(...info.seconds)).toBeLessThanOrEqual(MAX_VIDEO_SECONDS);
      for (const r of info.resolutions) expect(info.price[r]?.audio).toBeGreaterThan(0);
      expect(info.pricedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // A silent price only where sound can be turned off.
      if (!info.audioOptional) for (const p of Object.values(info.price)) expect(p?.silent).toBeUndefined();
    }
  });

  test("ids name their provider: OpenRouter's are prefixed, Gemini's direct ones aren't", () => {
    for (const id of VIDEO_MODEL_IDS) {
      const info = videoModelInfo(id);
      if (!info) throw new Error(`${id} is not in the catalog`);
      expect(id.startsWith("openrouter:")).toBe(info.provider === "openrouter");
    }
    expect(videoModelInfo("gemini-omni-1.2-flash")?.provider).toBe("gemini");
    expect(videoModelInfo("nope")).toBeUndefined();
  });

  test("the nearest length, shape and size a model makes", () => {
    const veo = videoModelInfo("openrouter:google/veo-3.1-fast");
    if (!veo) throw new Error("missing");
    expect(nearestVideoSeconds(veo, 10)).toBe(8);
    expect(nearestVideoSeconds(veo, 5)).toBe(4);
    expect(nearestVideoSeconds(veo)).toBe(8);
    expect(nearestVideoAspect(veo, "1:1")).toBe("16:9");
    expect(nearestVideoAspect(veo, "3:4")).toBe("9:16");
    expect(videoPixels("16:9", "720p")).toEqual({ width: 1280, height: 720 });
    expect(videoPixels("9:16", "1080p")).toEqual({ width: 1080, height: 1920 });
    expect(videoPixels("1:1", "720p")).toEqual({ width: 720, height: 720 });
  });

  test("worst case per second and resolution; silent only where sound is optional; the reported cost wins", () => {
    const fast = "openrouter:google/veo-3.1-fast";
    expect(maxVideoCostNanoUsd(fast, { seconds: 8, resolution: "720p", audio: true })).toBe(800_000_000);
    expect(maxVideoCostNanoUsd(fast, { seconds: 8, resolution: "720p", audio: false })).toBe(640_000_000);
    expect(maxVideoCostNanoUsd(fast, { seconds: 4, resolution: "1080p", audio: true })).toBe(480_000_000);
    const omni = "gemini-omni-1.2-flash";
    expect(maxVideoCostNanoUsd(omni, { seconds: 10, resolution: "720p", audio: false })).toBe(
      maxVideoCostNanoUsd(omni, { seconds: 10, resolution: "720p", audio: true }),
    );
    expect(videoCostNanoUsd(fast, { seconds: 8, resolution: "720p", audio: true }, 123_456)).toBe(123_456);
    expect(videoCostNanoUsd(fast, { seconds: 8, resolution: "720p", audio: true })).toBe(800_000_000);
    expect(typicalVideoCostUsd(fast)).toBeCloseTo(0.8, 6);
    expect(typicalVideoCostUsd("nope")).toBeNull();
  });

  test("a video is read from its bytes, never from what the answer says it is", () => {
    expect(videoTypeOf(MP4)).toBe("video/mp4");
    expect(videoTypeOf(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0]))).toBe("video/webm");
    expect(videoTypeOf(new TextEncoder().encode("<html>nope</html>"))).toBeNull();
    expect(() => madeVideo(new TextEncoder().encode("<html>nope</html>"))).toThrow(ProviderError);
    expect(() => madeVideo(new Uint8Array(MAX_VIDEO_BYTES + 1))).toThrow(/too large/);
  });
});

describe("OpenRouter (Videos API)", () => {
  test("starts a job with the length, shape, resolution, sound and frames as data URLs", async () => {
    const { fetcher, sent } = answers(json({ id: "job-1", polling_url: "x", status: "pending" }, 202));
    const job = await createOpenRouterProvider({ fetch: fetcher }).startVideo?.(
      request({
        firstFrame: { mediaType: "image/png", data: "AAAA" },
        lastFrame: { mediaType: "image/jpeg", data: "BBBB" },
      }),
      { apiKey: "sk-or-test" },
    );
    expect(job).toEqual({ jobId: "job-1" });
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/videos");
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer sk-or-test");
    // EducUp Chat sends no third-party attribution.
    expect(sent[0]?.headers.get("http-referer")).toBeNull();
    expect(sent[0]?.headers.get("x-openrouter-title")).toBeNull();
    expect(sent[0]?.body).toEqual({
      model: "google/veo-3.1-fast",
      prompt: "a lighthouse at dusk, the camera slowly pushing in",
      duration: 8,
      aspect_ratio: "16:9",
      resolution: "720p",
      generate_audio: true,
      frame_images: [
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" }, frame_type: "first_frame" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" }, frame_type: "last_frame" },
      ],
    });
  });

  test("a refused prompt is a refusal; no credit keeps OpenRouter's words", async () => {
    const refused = answers(json({ error: { code: 400, message: "Input was flagged by moderation" } }, 400));
    const one = await failure(
      createOpenRouterProvider({ fetch: refused.fetcher }).startVideo?.(request(), { apiKey: "k" }) ??
        Promise.resolve(),
    );
    expect(isVideoBlocked(one)).toBe(true);
    const broke = answers(json({ error: { code: 402, message: "Insufficient credits" } }, 402));
    const two = await failure(
      createOpenRouterProvider({ fetch: broke.fetcher }).startVideo?.(request(), { apiKey: "k" }) ?? Promise.resolve(),
    );
    expect(two).toMatchObject({ status: 402, said: "Insufficient credits" });
    expect(providerCause(two)).toBe("no_credit");
  });

  test("pending and in progress are working, with how far it is", async () => {
    const { fetcher, sent } = answers(json({ id: "job-1", status: "in_progress", progress: 40 }));
    const check = await createOpenRouterProvider({ fetch: fetcher }).checkVideo?.("job-1", { apiKey: "k" });
    expect(check).toEqual({ state: "working", progress: 40 });
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/videos/job-1");
  });

  test("completed: the clip from OpenRouter's own address, with the key, and its reported cost", async () => {
    const { fetcher, sent } = answers(
      json({
        id: "job-1",
        status: "completed",
        unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-1/content?index=0"],
        usage: { cost: 0.8 },
      }),
      mp4(),
    );
    const check = await createOpenRouterProvider({ fetch: fetcher }).checkVideo?.("job-1", { apiKey: "k" });
    expect(check?.state).toBe("done");
    const done = check as Extract<VideoCheck, { state: "done" }>;
    expect(done.video.mediaType).toBe("video/mp4");
    expect(done.video.bytes).toEqual(MP4);
    expect(done.costNanoUsd).toBe(800_000_000);
    expect(sent[1]?.url).toBe("https://openrouter.ai/api/v1/videos/job-1/content?index=0");
    expect(sent[1]?.headers.get("authorization")).toBe("Bearer k");
    // The status check carries no third-party attribution either.
    expect(sent[0]?.headers.get("http-referer")).toBeNull();
    expect(sent[0]?.headers.get("x-openrouter-title")).toBeNull();
  });

  test("an address on another host is never sent the key: the documented content endpoint instead", async () => {
    const { fetcher, sent } = answers(
      json({ id: "job/2", status: "completed", unsigned_urls: ["https://storage.example.com/clip.mp4"] }),
      mp4(),
    );
    await createOpenRouterProvider({ fetch: fetcher }).checkVideo?.("job/2", { apiKey: "k" });
    expect(sent[1]?.url).toBe("https://openrouter.ai/api/v1/videos/job%2F2/content?index=0");
    for (const s of sent) expect(new URL(s.url).hostname).toBe("openrouter.ai");
  });

  test("a clip still being stored is working; one over the cap fails as too large", async () => {
    const storing = answers(json({ id: "j", status: "completed" }), new Response("", { status: 404 }));
    expect(await createOpenRouterProvider({ fetch: storing.fetcher }).checkVideo?.("j", { apiKey: "k" })).toEqual({
      state: "working",
    });
    const huge = answers(
      json({ id: "j", status: "completed" }),
      new Response("x", { status: 200, headers: { "content-length": String(MAX_VIDEO_BYTES + 1) } }),
    );
    const check = await createOpenRouterProvider({ fetch: huge.fetcher }).checkVideo?.("j", { apiKey: "k" });
    expect(check?.state).toBe("failed");
    expect((check as Extract<VideoCheck, { state: "failed" }>).error.message).toContain("too large");
  });

  test("failed keeps OpenRouter's words; a moderation refusal is a refusal; expired says the job was dropped", async () => {
    const check = async (body: unknown) =>
      (await createOpenRouterProvider({ fetch: answers(json(body)).fetcher }).checkVideo?.("j", {
        apiKey: "k",
      })) as Extract<VideoCheck, { state: "failed" }>;
    const failed = await check({ id: "j", status: "failed", error: "upstream timed out" });
    expect(failed.state).toBe("failed");
    expect(failed.error.said).toBe("upstream timed out");
    expect(isVideoBlocked(failed.error)).toBe(false);
    const flagged = await check({ id: "j", status: "failed", error: "Content was flagged by safety filters" });
    expect(isVideoBlocked(flagged.error)).toBe(true);
    const expired = await check({ id: "j", status: "expired" });
    expect(expired.error.message).toContain("dropped");
  });

  test("a workspace endpoint speaking Chat Completions makes no clips", () => {
    const compatible = createOpenRouterProvider({
      compatible: { id: "custom", baseURL: "https://llm.example.com/v1" },
    });
    expect(compatible.startVideo).toBeUndefined();
    expect(compatible.checkVideo).toBeUndefined();
  });

  test("Muse Image takes no resolution: none is sent when no size is asked", async () => {
    const png = Buffer.from(new Uint8Array([0x89, 0x50, 0x4e, 0x47])).toString("base64");
    const { fetcher, sent } = answers(json({ data: [{ b64_json: png }], usage: { cost: 0.01 } }));
    await createOpenRouterProvider({ fetch: fetcher })
      .generateImage?.({ model: "meta/muse-image", prompt: "a fox", count: 1, aspect: "1:1" }, { apiKey: "k" })
      .catch(() => undefined);
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/images");
    expect(sent[0]?.body).not.toHaveProperty("resolution");
    expect(sent[0]?.body?.model).toBe("meta/muse-image");
  });
});

describe("Gemini (Interactions API, in the background)", () => {
  const omni = (over: Partial<VideoRequest> = {}) =>
    request({ model: "gemini-omni-1.2-flash", seconds: 6, aspect: "9:16", ...over });

  test("starts a stored background interaction with a video response format and the frames as inputs", async () => {
    const { fetcher, sent } = answers(json({ id: "int-1", status: "in_progress" }));
    const job = await createGeminiProvider({ fetch: fetcher }).startVideo?.(
      omni({ firstFrame: { mediaType: "image/png", data: "AAAA" } }),
      { apiKey: "g-key" },
    );
    expect(job).toEqual({ jobId: "int-1" });
    expect(sent[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(sent[0]?.headers.get("x-goog-api-key")).toBe("g-key");
    expect(sent[0]?.body).toEqual({
      model: "gemini-omni-1.2-flash",
      input: [
        { type: "text", text: "a lighthouse at dusk, the camera slowly pushing in" },
        { type: "image", mime_type: "image/png", data: "AAAA" },
      ],
      response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p", duration: "6s" },
      background: true,
      store: true,
    });
  });

  test("working until completed; then the clip, and the stored interaction deleted", async () => {
    const working = answers(json({ id: "int-1", status: "in_progress" }));
    expect(await createGeminiProvider({ fetch: working.fetcher }).checkVideo?.("int-1", { apiKey: "k" })).toEqual({
      state: "working",
    });
    expect(working.sent.map((s) => s.method)).toEqual(["GET"]);
    const { fetcher, sent } = answers(
      json({
        id: "int-1",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: MP4_B64 }] }],
      }),
      new Response(null, { status: 200 }),
    );
    const check = await createGeminiProvider({ fetch: fetcher }).checkVideo?.("int-1", { apiKey: "k" });
    expect(check?.state).toBe("done");
    expect((check as Extract<VideoCheck, { state: "done" }>).video.bytes).toEqual(MP4);
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET https://generativelanguage.googleapis.com/v1beta/interactions/int-1",
      "DELETE https://generativelanguage.googleapis.com/v1beta/interactions/int-1",
    ]);
  });

  test("an answer in words and no clip is a refusal; a failed interaction keeps Google's words", async () => {
    const declined = answers(
      json({
        id: "i",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "text", text: "I can't make that video." }] }],
      }),
    );
    const one = (await createGeminiProvider({ fetch: declined.fetcher }).checkVideo?.("i", {
      apiKey: "k",
    })) as Extract<VideoCheck, { state: "failed" }>;
    expect(isVideoBlocked(one.error)).toBe(true);
    const failed = answers(
      json({ id: "i", status: "failed", errors: [{ code: "INTERNAL", message: "backend error" }] }),
    );
    const two = (await createGeminiProvider({ fetch: failed.fetcher }).checkVideo?.("i", {
      apiKey: "k",
    })) as Extract<VideoCheck, { state: "failed" }>;
    expect(two.state).toBe("failed");
    expect(isVideoBlocked(two.error)).toBe(false);
  });
});

describe("the fake provider", () => {
  test("working for the checks asked, then the clip with its cost; or the failure asked", async () => {
    const fake = createFakeProvider(undefined, { video: () => ({ workingChecks: 1, costNanoUsd: 42 }) });
    const job = await fake.startVideo?.(request(), { apiKey: "k" });
    if (!job) throw new Error("no job");
    expect(await fake.checkVideo?.(job.jobId, { apiKey: "k" })).toEqual({ state: "working" });
    const done = (await fake.checkVideo?.(job.jobId, { apiKey: "k" })) as Extract<VideoCheck, { state: "done" }>;
    expect(done.state).toBe("done");
    expect(done.costNanoUsd).toBe(42);
    expect(videoTypeOf(done.video.bytes)).toBe("video/mp4");
    expect(fake.videoCalls).toHaveLength(1);
  });
});
