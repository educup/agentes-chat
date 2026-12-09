import { describe, expect, test } from "bun:test";
import { createLinkPreviews, LINK_PREVIEW_LIMITS, type LinkPreviewDeps, linkPreviewKey } from "../src";
import { rgbaPng } from "../src/site-icon-picture";

/** Every name resolves to a public address, unless a test says otherwise. */
const publicDns = async () => ["93.184.216.34"];

type Answer = Response | (() => Response | Promise<Response>);

/**
 * A fake web: an answer per address (a function answers each time it's asked), every request recorded with what it
 * sent. An address nobody set answers 404.
 */
function fakeWeb(pages: Record<string, Answer>) {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    asked.push({ url, init });
    const answer = pages[url];
    if (!answer) return new Response("not here", { status: 404 });
    return typeof answer === "function" ? answer() : answer.clone();
  }) as typeof fetch;
  return { http, asked };
}

const html = (head: string, contentType = "text/html; charset=utf-8") =>
  new Response(`<!doctype html><html><head>${head}</head><body><p>Hello</p></body></html>`, {
    headers: { "content-type": contentType },
  });

const previewsOver = (web: ReturnType<typeof fakeWeb>, more: Partial<LinkPreviewDeps> = {}) =>
  createLinkPreviews({ http: web.http, resolveHost: publicDns, ...more });

describe("the address a preview is kept by", () => {
  test("https only, no user or password, no fragment", () => {
    expect(linkPreviewKey("https://example.com/a?b=1#part")).toBe("https://example.com/a?b=1");
    expect(linkPreviewKey("http://example.com/")).toBeNull();
    expect(linkPreviewKey("https://user:pw@example.com/")).toBeNull();
    expect(linkPreviewKey("javascript:alert(1)")).toBeNull();
    expect(linkPreviewKey("not an address")).toBeNull();
    expect(linkPreviewKey(`https://example.com/${"a".repeat(LINK_PREVIEW_LIMITS.urlMax)}`)).toBeNull();
  });
});

describe("what a page says about itself", () => {
  test("Open Graph first, its entities decoded, relative addresses made absolute, http pictures dropped", async () => {
    const web = fakeWeb({
      "https://news.example.com/story": html(`
        <title>The page title</title>
        <meta property="og:title" content="Rockets &amp; ships: a &quot;launch&quot;">
        <meta property="og:description" content="  Line one
          and line two &#8212; &eacute;tude ">
        <meta property="og:site_name" content="Example News">
        <meta property="og:image" content="/pictures/cover.jpg?w=1200&amp;h=630">
        <link rel="icon" href="/favicon-16.png" sizes="16x16">
        <link rel="icon" href="/favicon-64.png" sizes="64x64">
      `),
      "https://plain.example.com/": html(`
        <title>Only a title</title>
        <meta name="description" content="Its own description">
        <meta property="og:image" content="http://plain.example.com/cover.jpg">
        <link rel="icon" href="/small.png" sizes="32x32">
        <link rel="apple-touch-icon" href="https://cdn.example.com/touch.png">
      `),
    });
    const previews = previewsOver(web);
    expect(await previews.preview("workspace", "https://news.example.com/story")).toEqual({
      url: "https://news.example.com/story",
      title: 'Rockets & ships: a "launch"',
      description: "Line one and line two — étude",
      siteName: "Example News",
      image: "https://news.example.com/pictures/cover.jpg?w=1200&h=630",
      icon: "https://news.example.com/favicon-64.png",
    });
    expect(await previews.preview("workspace", "https://plain.example.com/")).toEqual({
      url: "https://plain.example.com/",
      title: "Only a title",
      description: "Its own description",
      siteName: null,
      image: null,
      icon: "https://cdn.example.com/touch.png",
    });
    // Sent as a crawler that says what it is, never following a redirect on its own.
    const sent = web.asked[0]?.init;
    expect(sent?.redirect).toBe("manual");
    expect(new Headers(sent?.headers).get("user-agent")).toContain("agentes.chat");
  });

  test("a tag inside a script, a style or a comment is never read, however it ends; the page's charset is honored", async () => {
    const latin = new Uint8Array([
      ...new TextEncoder().encode('<html><head><meta charset="iso-8859-1"><title>Caf'),
      0xe9,
      ...new TextEncoder().encode(" do Jo"),
      0xe3,
      ...new TextEncoder().encode("o</title></head><body></body></html>"),
    ]);
    const web = fakeWeb({
      "https://cafe.example.com/": new Response(latin, { headers: { "content-type": "text/html" } }),
      "https://tricky.example.com/": html(`
        <script>document.write('<meta property="og:title" content="From a script">')</script>
        <!-- <meta property="og:title" content="From a comment"> -->
        <script>x('<meta property="og:title" content="From an end tag with spaces">')</script
          >
        <STYLE>/* <meta property="og:title" content="From a style"> */</style foo>
        <!-- <meta property="og:title" content="From a comment closed the other way"> --!>
        <meta property="og:title" content="The real one">
      `),
    });
    const previews = previewsOver(web);
    expect((await previews.preview("workspace", "https://cafe.example.com/"))?.title).toBe("Café do João");
    expect((await previews.preview("workspace", "https://tricky.example.com/"))?.title).toBe("The real one");
  });

  test("words that hide or reorder text are dropped and long ones cut with an ellipsis", async () => {
    const web = fakeWeb({
      "https://long.example.com/": html(
        `<meta property="og:title" content="Safe‮evil">` +
          `<meta property="og:description" content="${"word ".repeat(200)}">`,
      ),
    });
    const got = await previewsOver(web).preview("workspace", "https://long.example.com/");
    expect(got?.title).toBe("Safeevil");
    expect(got?.description?.length).toBe(LINK_PREVIEW_LIMITS.descriptionMax);
    expect(got?.description?.endsWith("…")).toBe(true);
  });

  test("no title, not a page, or a page that answers an error: nothing to show", async () => {
    const web = fakeWeb({
      "https://empty.example.com/": html(`<meta property="og:description" content="No title here">`),
      "https://picture.example.com/cat.jpg": new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        headers: { "content-type": "image/jpeg" },
      }),
      "https://down.example.com/": new Response("oops", { status: 500 }),
    });
    const previews = previewsOver(web);
    expect(await previews.preview("workspace", "https://empty.example.com/")).toBeNull();
    expect(await previews.preview("workspace", "https://picture.example.com/cat.jpg")).toBeNull();
    expect(await previews.preview("workspace", "https://down.example.com/")).toBeNull();
    expect(await previews.preview("workspace", "https://missing.example.com/")).toBeNull();
  });
});

describe("where it goes", () => {
  test("follows redirects across sites, each hop checked again; too many or to http end with nothing", async () => {
    const moved = (to: string) => () => new Response(null, { status: 301, headers: { location: to } });
    const web = fakeWeb({
      "https://short.example.com/x": moved("https://www.example.com/landing"),
      "https://www.example.com/landing": moved("/final?ref=1"),
      "https://www.example.com/final?ref=1": html(`<meta property="og:title" content="Landed">
        <meta property="og:image" content="cover.png">`),
      "https://loop.example.com/1": moved("https://loop.example.com/2"),
      "https://loop.example.com/2": moved("https://loop.example.com/3"),
      "https://loop.example.com/3": moved("https://loop.example.com/4"),
      "https://loop.example.com/4": moved("https://loop.example.com/5"),
      "https://loop.example.com/5": moved("https://loop.example.com/6"),
      "https://loop.example.com/6": html(`<title>Too far</title>`),
      "https://downgrade.example.com/": moved("http://downgrade.example.com/"),
    });
    const previews = previewsOver(web);
    const landed = await previews.preview("workspace", "https://short.example.com/x");
    expect(landed?.title).toBe("Landed");
    // A relative picture is read against where the page ended up.
    expect(landed?.image).toBe("https://www.example.com/cover.png");
    // The address asked for stays the one in the message.
    expect(landed?.url).toBe("https://short.example.com/x");
    expect(await previews.preview("workspace", "https://loop.example.com/1")).toBeNull();
    expect(await previews.preview("workspace", "https://downgrade.example.com/")).toBeNull();
    expect(web.asked.some((a) => a.url.startsWith("http:"))).toBe(false);
  });

  test("an address on a private network is never asked, not even after a redirect", async () => {
    const web = fakeWeb({
      "https://outside.example.com/": () =>
        new Response(null, { status: 302, headers: { location: "https://inside.example.com/admin" } }),
      "https://inside.example.com/admin": html("<title>Secret</title>"),
    });
    const previews = createLinkPreviews({
      http: web.http,
      resolveHost: async (host) => (host === "inside.example.com" ? ["10.0.0.5"] : ["93.184.216.34"]),
    });
    expect(await previews.preview("workspace", "https://inside.example.com/admin")).toBeNull();
    expect(await previews.preview("workspace", "https://outside.example.com/")).toBeNull();
    expect(web.asked.map((a) => a.url)).toEqual(["https://outside.example.com/"]);
  });
});

describe("oEmbed", () => {
  test("a known site whose page shows a crawler nothing: its oEmbed answer gives the title and the picture", async () => {
    const page = "https://www.tiktok.com/@someone/video/123";
    const web = fakeWeb({
      [page]: new Response("blocked", { status: 403 }),
      [`https://www.tiktok.com/oembed?url=${encodeURIComponent(page)}`]: Response.json({
        title: "A short video",
        author_name: "someone",
        provider_name: "TikTok",
        thumbnail_url: "https://cdn.example.com/thumb.jpg",
      }),
    });
    expect(await previewsOver(web).preview("workspace", page)).toEqual({
      url: page,
      title: "A short video",
      description: null,
      siteName: "TikTok",
      image: "https://cdn.example.com/thumb.jpg",
      icon: null,
    });
  });

  test("a page that names its oEmbed answer: it fills only what the page left out", async () => {
    const web = fakeWeb({
      "https://videos.example.com/watch/9": html(`
        <meta property="og:title" content="The page's own title">
        <link rel="alternate" type="application/json+oembed" href="/oembed?id=9&amp;format=json">
      `),
      "https://videos.example.com/oembed?id=9&format=json": Response.json({
        title: "oEmbed title",
        provider_name: "Example Videos",
        thumbnail_url: "https://videos.example.com/thumbs/9.jpg",
      }),
    });
    const got = await previewsOver(web).preview("workspace", "https://videos.example.com/watch/9");
    expect(got?.title).toBe("The page's own title");
    expect(got?.siteName).toBe("Example Videos");
    expect(got?.image).toBe("https://videos.example.com/thumbs/9.jpg");
  });
});

describe("limits", () => {
  test("reads a page no further than its head and never past the cap", async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html><head><meta property="og:title" content="Early">'));
          },
          pull(controller) {
            pulled += 64 * 1024;
            controller.enqueue(new TextEncoder().encode(`<!-- ${"x".repeat(64 * 1024)} -->`));
          },
        }),
        { headers: { "content-type": "text/html" } },
      );
    const headed = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<html><head><title>Short</title></head><body>"));
          },
          pull(controller) {
            pulled += 64 * 1024;
            controller.enqueue(new TextEncoder().encode("y".repeat(64 * 1024)));
          },
        }),
        { headers: { "content-type": "text/html" } },
      );
    const web = fakeWeb({ "https://huge.example.com/": endless, "https://headed.example.com/": headed });
    const previews = previewsOver(web);
    expect((await previews.preview("workspace", "https://huge.example.com/"))?.title).toBe("Early");
    expect(pulled).toBeLessThanOrEqual(LINK_PREVIEW_LIMITS.pageBytes + 128 * 1024);
    pulled = 0;
    expect((await previews.preview("workspace", "https://headed.example.com/"))?.title).toBe("Short");
    // Stopped at the head's end: at most the chunk already asked for.
    expect(pulled).toBeLessThanOrEqual(128 * 1024);
  });

  test("a page that doesn't answer in time, or stops sending mid-way: nothing to show", async () => {
    const never = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as typeof fetch;
    const silent = fakeWeb({
      "https://stalls.example.com/": () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<html><head><title>Half"));
            },
          }),
          { headers: { "content-type": "text/html" } },
        ),
    });
    const slow = createLinkPreviews({ http: never, resolveHost: publicDns, timeoutMs: 50 });
    expect(await slow.preview("workspace", "https://slow.example.com/")).toBeNull();
    expect(
      await previewsOver(silent, { timeoutMs: 50 }).preview("workspace", "https://stalls.example.com/"),
    ).toBeNull();
  });
});

describe("the cache", () => {
  test("asks a page once while it's kept, shares one fetch between asks at once, and asks again once expired", async () => {
    let clock = 1_000_000;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const web = fakeWeb({
      "https://once.example.com/": async () => {
        await gate;
        return html("<title>Once</title>");
      },
      "https://nothing.example.com/": () => html("<meta name='description' content='no title'>"),
    });
    const previews = previewsOver(web, { now: () => clock });
    const both = Promise.all([
      previews.preview("workspace", "https://once.example.com/"),
      previews.preview("workspace", "https://once.example.com/#another-part"),
    ]);
    release();
    const [a, b] = await both;
    expect(a?.title).toBe("Once");
    // Each keeps the address it asked with.
    expect(b?.url).toBe("https://once.example.com/#another-part");
    await previews.preview("workspace", "https://once.example.com/");
    const onceAsks = () => web.asked.filter((x) => x.url === "https://once.example.com/").length;
    expect(onceAsks()).toBe(1);

    // Nothing to show is kept too, for less long.
    await previews.preview("workspace", "https://nothing.example.com/");
    await previews.preview("workspace", "https://nothing.example.com/");
    const nothingAsks = () => web.asked.filter((x) => x.url === "https://nothing.example.com/").length;
    expect(nothingAsks()).toBe(1);
    clock += LINK_PREVIEW_LIMITS.failedMs + 1;
    await previews.preview("workspace", "https://nothing.example.com/");
    await previews.preview("workspace", "https://once.example.com/");
    expect(nothingAsks()).toBe(2);
    expect(onceAsks()).toBe(1);
    clock += LINK_PREVIEW_LIMITS.keptMs;
    await previews.preview("workspace", "https://once.example.com/");
    expect(onceAsks()).toBe(2);
  });
});

describe("proxied thumbnails", () => {
  const page = "https://www.example.com/post?item=42";
  const cover = "https://cdn.example.com/cover.png";
  const coverMeta = `<title>A post</title><meta property="og:image" content="${cover}">`;
  const picture = (width = 16, height = 16) =>
    new Response(rgbaPng(new Uint8Array(width * height * 4).fill(255), width, height) as Uint8Array<ArrayBuffer>, {
      headers: { "content-type": "image/png" },
    });

  test("shares cached and in-flight work only inside the same workspace", async () => {
    const web = fakeWeb({ [page]: html(coverMeta), [cover]: picture });
    const previews = previewsOver(web, { proxyImages: true });
    const [a, duplicate, b] = await Promise.all([
      previews.preview("workspace-a", page),
      previews.preview("workspace-a", page),
      previews.preview("workspace-b", page),
    ]);
    if (!a?.image || !b?.image) throw new Error("Missing thumbnails");
    expect(duplicate?.image).toBe(a.image);
    expect((await previews.preview("workspace-b", page))?.image).toBe(b.image);
    expect(a.image).not.toBe(b.image);
    expect(previews.thumbnail("workspace-a", a.image)?.url).toBe(page);
    expect(previews.thumbnail("workspace-b", a.image)).toBeNull();
    expect(web.asked.filter(({ url }) => url === page)).toHaveLength(2);
    expect(web.asked.filter(({ url }) => url === cover)).toHaveLength(2);
  });

  test("limits image width and height separately even below the pixel limit", async () => {
    for (const [width, height] of [
      [2049, 16],
      [16, 2049],
    ] as const) {
      const web = fakeWeb({ [page]: html(coverMeta), [cover]: picture(width, height) });
      expect(await previewsOver(web, { proxyImages: true }).preview("workspace", page)).toMatchObject({
        title: "A post",
        image: null,
      });
    }
  });

  test("caps active downloads and queue size across workspaces and services", async () => {
    const { thumbnailConcurrency: slots, thumbnailQueue: queued } = LINK_PREVIEW_LIMITS;
    const hold = Promise.withResolvers<void>();
    let active = 0;
    let maxActive = 0;
    let started = 0;
    const web = fakeWeb({
      [page]: html(coverMeta),
      [cover]: async () => {
        started++;
        active++;
        maxActive = Math.max(maxActive, active);
        await hold.promise;
        active--;
        return picture();
      },
    });
    const services = [previewsOver(web, { proxyImages: true }), previewsOver(web, { proxyImages: true })] as const;
    const requests = Array.from({ length: slots + queued + 1 }, (_, i) => {
      const service = services[i % 2 === 0 ? 0 : 1];
      const workspace = `workspace-${i}`;
      return service.preview(workspace, page).then((result) => ({ service, workspace, result }));
    });
    try {
      const omitted = await Promise.race(requests);
      expect(omitted.result).toMatchObject({ title: "A post", image: null, thumbnailPending: true });
      expect(started).toBe(slots);
      hold.resolve();
      const results = await Promise.all(requests);
      expect(results.filter(({ result }) => result?.image)).toHaveLength(slots + queued);
      expect(maxActive).toBe(slots);
      const retried = await omitted.service.preview(omitted.workspace, page);
      expect(retried?.image).toBeTruthy();
      expect(retried?.thumbnailPending).toBeUndefined();
    } finally {
      hold.resolve();
      await Promise.allSettled(requests);
    }
  });
});
