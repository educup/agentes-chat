import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import type { LinkPreview } from "@agenteschat/engine";
import { provePrivacy } from "../../../packages/engine/test/personal-privacy";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

const PAGE = "https://news.example.com/story?article=42";
const COVER = "https://news.example.com/cover.jpg";
const REDIRECT = "https://news.example.com/redirect.jpg";
const TOO_LARGE = "https://news.example.com/large.jpg";

/** A fake web with one page; every address asked is recorded. */
function fakeWeb() {
  const asked: string[] = [];
  const http = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    asked.push(url);
    if (url === COVER) {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGP4TyJgGNUwqmH4agAAr639H708R/EAAAAASUVORK5CYII=",
        "base64",
      );
      return new Response(png, { headers: { "content-type": "image/png" } });
    }
    if (url === REDIRECT) return Response.redirect("https://intranet.example.com/cover.png");
    if (url === TOO_LARGE)
      return new Response(new Uint8Array(1024 * 1024 + 1), { headers: { "content-type": "image/png" } });
    const cover = url.endsWith("/private-cover") ? REDIRECT : url.endsWith("/large-cover") ? TOO_LARGE : COVER;
    if (url !== PAGE && cover === COVER) return new Response("not here", { status: 404 });
    return new Response(
      `<html><head><meta property="og:title" content="Rockets &amp; ships">
        <meta property="og:site_name" content="Example News">
        <meta property="og:image" content="${cover}"></head><body></body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }) as typeof fetch;
  return { http, asked };
}

test("link previews are off until the operator opts in", async () => {
  const web = fakeWeb();
  t = await createTestServer({ http: web.http, resolveHost: async () => ["93.184.216.34"] });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const sent = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    method: "POST",
    json: { body: PAGE },
  });
  const { id } = (await sent.json()) as { id: string };
  const query = new URLSearchParams({ url: PAGE, messageId: id });
  const res = await owner(`/api/app/organizations/${orgId}/link-preview?${query}`);
  expect(await res.json()).toEqual({ preview: null });
  expect(web.asked).not.toContain(PAGE);
});

test("GET /link-preview: a member gets what a page says about itself, read once by the server; nobody else does", async () => {
  const web = fakeWeb();
  t = await createTestServer({
    env: { ALLOW_SIGNUP: "true", LINK_PREVIEWS: "true" },
    http: web.http,
    resolveHost: async (host) => (host === "intranet.example.com" ? ["10.1.2.3"] : ["93.184.216.34"]),
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const links = [PAGE, "http://news.example.com/story", "https://intranet.example.com/", "https://gone.example.com/"];
  const badCovers = ["https://news.example.com/private-cover", "https://news.example.com/large-cover"];
  const sent = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    method: "POST",
    json: { body: [...links, ...badCovers].join(" ") },
  });
  const { id: messageId } = (await sent.json()) as { id: string };
  const preview = (b: typeof owner, query: Record<string, string>) =>
    b(`/api/app/organizations/${orgId}/link-preview?${new URLSearchParams(query)}`);
  const ask = (b: typeof owner, url: string) => preview(b, { url, messageId });

  // With no message (an app from before this), or an address that isn't in it, no page is read.
  expect(await (await preview(owner, { url: PAGE })).json()).toEqual({ preview: null });
  expect(await (await ask(owner, "https://news.example.com/elsewhere")).json()).toEqual({ preview: null });
  expect(web.asked.filter((u) => new URL(u).host === "news.example.com")).toEqual([]);

  const res = await ask(owner, PAGE);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const payload = (await res.json()) as { preview: LinkPreview & { image: string } };
  expect(payload).toEqual({
    preview: {
      url: PAGE,
      title: "Rockets & ships",
      description: null,
      siteName: "Example News",
      image: expect.stringMatching(
        new RegExp(`^/api/app/organizations/${orgId}/link-preview-thumbnail/${messageId}/[a-f0-9-]+$`),
      ),
      icon: null,
    },
  });
  const image = await owner(payload.preview.image);
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/webp");
  expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(0);
  expect((await browser(t)(payload.preview.image)).status).toBe(401);
  expect((await owner(payload.preview.image.replace(messageId, crypto.randomUUID()))).status).toBe(404);
  for (const url of badCovers) {
    expect(await (await ask(owner, url)).json()).toMatchObject({ preview: { title: "Rockets & ships", image: null } });
  }
  expect(web.asked).not.toContain("https://intranet.example.com/cover.png");
  // Kept: neither the page nor its image is requested again.
  await ask(owner, PAGE);
  expect(web.asked.filter((u) => u === PAGE)).toHaveLength(1);
  expect(web.asked.filter((u) => u === COVER)).toHaveLength(1);

  // Nothing to show: not https, a private network, a page that isn't there. Never an error.
  for (const url of links.slice(1)) {
    const none = await ask(owner, url);
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ preview: null });
  }
  expect(web.asked).not.toContain("https://intranet.example.com/");
  // No address at all is a bad request.
  expect((await owner(`/api/app/organizations/${orgId}/link-preview`)).status).toBe(400);

  // Signed out, or someone of another workspace: nothing, and the page isn't asked for them.
  expect((await ask(browser(t), PAGE)).status).toBe(401);
  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");
  expect((await ask(outsider, "https://news.example.com/other")).status).toBe(403);
  expect(web.asked).not.toContain("https://news.example.com/other");
  expect((await outsider(payload.preview.image)).status).toBe(404);
});

test("a suspended workspace or a reader who lost channel access cannot reuse a preview", async () => {
  const web = fakeWeb();
  t = await createTestServer({
    env: { LINK_PREVIEWS: "true" },
    http: web.http,
    resolveHost: async () => ["93.184.216.34"],
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const email = "reader@example.com";
  const reader = await joinByInvitation(t, owner, orgId, email);
  const [user] = await t.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
  if (!user) throw new Error("Missing reader");
  const membership = and(eq(schema.channelMembers.channelId, channelId), eq(schema.channelMembers.userId, user.id));
  await t.db.insert(schema.channelMembers).values({ orgId, channelId, userId: user.id }).onConflictDoNothing();
  const sent = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: PAGE } });
  const { id: messageId } = (await sent.json()) as { id: string };
  const path = `/api/app/organizations/${orgId}/link-preview?${new URLSearchParams({ url: PAGE, messageId })}`;
  const response = await reader(path);
  const { preview } = (await response.json()) as { preview: LinkPreview & { image: string } };
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect((await reader(preview.image)).status).toBe(200);

  await t.db.update(schema.organizations).set({ standing: "suspended" }).where(eq(schema.organizations.id, orgId));
  expect(await (await reader(path)).json()).toEqual({ preview: null });
  expect((await reader(preview.image)).status).toBe(404);
  await t.db.update(schema.organizations).set({ standing: "active" }).where(eq(schema.organizations.id, orgId));
  expect((await reader(preview.image)).status).toBe(200);

  await t.db.delete(schema.channelMembers).where(membership);
  expect(await (await reader(path)).json()).toEqual({ preview: null });
  expect((await reader(preview.image)).status).toBe(404);
  expect(web.asked.filter((url) => url === PAGE)).toHaveLength(1);
  expect(web.asked.filter((url) => url === COVER)).toHaveLength(1);
});

provePrivacy(import.meta.path)("personal card previews and their thumbnails are owner-only", async (compare) => {
  const web = fakeWeb();
  t = await createTestServer({
    env: { ALLOW_SIGNUP: "true", LINK_PREVIEWS: "true" },
    http: web.http,
    resolveHost: async () => ["93.184.216.34"],
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const reader = await joinByInvitation(t, owner, orgId, "reader@example.com");
  const path = `/api/app/organizations/${orgId}`;
  const visible = await owner(`${path}/channels/${channelId}/messages`, { method: "POST", json: { body: PAGE } });
  expect(visible.status).toBe(201);
  const made = await owner(`${path}/agents`, { json: { name: "Personal", handle: "personal", scope: "personal" } });
  expect(made.status).toBe(201);
  const agent = (await made.json()) as { id: string };
  const messageId = Bun.randomUUIDv7();
  await t.db.insert(schema.messages).values({
    id: messageId,
    orgId,
    channelId,
    authorType: "agent",
    authorAgentId: agent.id,
    body: PAGE,
    meta: { approvalId: crypto.randomUUID() },
  });
  const previewPath = `${path}/link-preview?${new URLSearchParams({ messageId, url: PAGE })}`;
  const mine = (await (await owner(previewPath)).json()) as { preview: LinkPreview };
  const theirs = await (await reader(previewPath)).json();
  compare(mine, theirs, "Rockets & ships");
  expect(theirs).toEqual({ preview: null });
  const thumb = mine.preview.image;
  if (!thumb) throw new Error("Missing owner thumbnail");
  expect((await owner(thumb)).headers.get("content-type")).toBe("image/webp");
  expect((await reader(thumb)).status).toBe(404);
});
