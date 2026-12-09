import { afterEach, beforeEach, expect, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["ok"] }), env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

/** A signed-up person outside the organization (sign-up is open on this server). */
async function outsider(email: string) {
  const b = browser(t);
  await signUp(b, email);
  return b;
}

/** Smallest JPEG-shaped bytes (SOI, EXIF, scan, EOI). */
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0x01, 0xff, 0xd9,
]);

/** A real 8×8 PNG (Bun draws an agent's image again on upload, so it must decode). */
function tinyPng() {
  const side = 8;
  const raw = Buffer.alloc(side * (side * 4 + 1));
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) raw.set([30, 140, 220, 255], y * (side * 4 + 1) + 1 + x * 4);
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("photo: upload, serve to org members only, on the members list, remove", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  const bad = await api("/me/avatar", {
    method: "PUT",
    json: { imageBase64: Buffer.from("<svg/>").toString("base64"), contentType: "image/jpeg" },
  });
  expect(bad.status).toBe(400);
  expect(
    (await api("/me/avatar", { method: "PUT", json: { imageBase64: "eA==", contentType: "image/gif" } })).status,
  ).toBe(400);

  const put = await api("/me/avatar", {
    method: "PUT",
    json: { imageBase64: Buffer.from(JPEG).toString("base64"), contentType: "image/jpeg" },
  });
  expect(put.status).toBe(200);
  const { avatarUrl } = (await put.json()) as { avatarUrl: string };
  expect(avatarUrl).toStartWith("/api/app/avatars/");

  const served = await owner(avatarUrl);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/jpeg");
  const body = new Uint8Array(await served.arrayBuffer());
  expect(Buffer.from(body).includes(Buffer.from("Exif"))).toBe(false);

  // Someone in no shared organization can't fetch it; signed-out people neither.
  const stranger = await outsider("stranger@example.com");
  expect((await stranger(avatarUrl)).status).toBe(404);
  expect((await t.app.request(avatarUrl)).status).toBe(401);
  // Nor can they set a photo through an organization they're not in.
  expect(
    (
      await stranger(`/api/app/organizations/${orgId}/me/avatar`, {
        method: "PUT",
        json: { imageBase64: Buffer.from(JPEG).toString("base64"), contentType: "image/jpeg" },
      })
    ).status,
  ).toBe(403);

  const members = (await (await api("/members")).json()) as { members: { avatarUrl: string | null }[] };
  expect(members.members[0]?.avatarUrl).toBe(avatarUrl);
  const people = (await (await api("/people")).json()) as { people: { avatarUrl: string | null }[] };
  expect(people.people[0]?.avatarUrl).toBe(avatarUrl);

  expect((await api("/me/avatar", { method: "DELETE" })).status).toBe(204);
  expect((await owner(avatarUrl)).status).toBe(404);
  const after = (await (await api("/members")).json()) as { members: { avatarUrl: string | null }[] };
  expect(after.members[0]?.avatarUrl).toBeNull();
});

test("agent appearance: on the list and detail, allow-list enforced", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  const look = { color: "violet", eyes: "sleepy", accessory: "crown" };
  expect(
    (await api(`/agents/${agentId}`, { method: "PATCH", json: { appearance: { ...look, color: "pink" } } })).status,
  ).toBe(400);
  const patched = await api(`/agents/${agentId}`, { method: "PATCH", json: { appearance: look } });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ appearance: look });

  const list = (await (await api("/agents")).json()) as { agents: { id: string; appearance: unknown }[] };
  expect(list.agents.find((a) => a.id === agentId)?.appearance).toEqual(look);
  expect(await (await api(`/agents/${agentId}`)).json()).toMatchObject({ appearance: look });

  // "Personalizar": a #rrggbb in the same field, stored lowercase; anything else hex-like is refused.
  for (const color of ["#12345", "#12345g", "red"]) {
    expect(
      (await api(`/agents/${agentId}`, { method: "PATCH", json: { appearance: { ...look, color } } })).status,
    ).toBe(400);
  }
  const custom = await api(`/agents/${agentId}`, {
    method: "PATCH",
    json: { appearance: { ...look, color: "#A1B2C3" } },
  });
  expect(custom.status).toBe(200);
  expect(((await custom.json()) as { appearance: { color: string } }).appearance.color).toBe("#a1b2c3");

  const reset = await api(`/agents/${agentId}`, { method: "PATCH", json: { appearance: null } });
  expect(await reset.json()).toMatchObject({ appearance: null });
});

test("agent image: set, on the list, served to members only, kept across look changes, removed", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const image = { imageBase64: tinyPng().toString("base64"), contentType: "image/png" };

  expect(
    (await api(`/agents/${agentId}/image`, { method: "PUT", json: { ...image, contentType: "image/gif" } })).status,
  ).toBe(400);
  const put = await api(`/agents/${agentId}/image`, { method: "PUT", json: image });
  expect(put.status).toBe(200);
  const { appearance } = (await put.json()) as { appearance: { image: string } };
  expect(appearance.image).toStartWith(`/api/app/agent-images/${orgId}/${agentId}/`);

  const list = (await (await api("/agents")).json()) as { agents: { id: string; appearance: { image?: string } }[] };
  expect(list.agents.find((a) => a.id === agentId)?.appearance.image).toBe(appearance.image);

  const served = await owner(appearance.image);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/webp");
  // Asked again each time it shows, so a cache never outlives who may see it; the same file is a 304.
  expect(served.headers.get("cache-control")).toBe("private, no-cache");
  const etag = served.headers.get("etag") as string;
  expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
  expect((await owner(appearance.image, { headers: { "if-none-match": etag } })).status).toBe(304);
  // Another workspace's path walked to from this one's, or an id in another spelling: nothing.
  for (const path of [
    appearance.image.replace(agentId, `..%2F..%2F${orgId}%2F${agentId}`),
    appearance.image.replace(agentId, agentId.toUpperCase()),
  ])
    expect((await owner(path)).status).toBe(404);
  const stranger = await outsider("stranger@example.com");
  expect((await stranger(appearance.image)).status).toBe(404);
  // A member who had it, removed: the copy their app keeps is asked about again and refused, never a 304.
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  expect((await ana(appearance.image)).status).toBe(200);
  const anaId = ((await (await ana("/api/app/me")).json()) as { user: { id: string } }).user.id;
  expect((await api(`/members/${anaId}`, { method: "DELETE" })).status).toBeLessThan(300);
  const asked = await ana(appearance.image, { headers: { "if-none-match": etag } });
  expect(asked.status).toBe(404);
  expect(asked.headers.get("etag")).toBeNull();
  expect((await t.app.request(appearance.image)).status).toBe(401);
  expect(
    (await stranger(`/api/app/organizations/${orgId}/agents/${agentId}/image`, { method: "PUT", json: image })).status,
  ).toBe(403);

  // The drawn look changes under it; an image sent there is ignored.
  const look = { color: "violet", eyes: "sleepy", accessory: "crown" };
  const patched = await api(`/agents/${agentId}`, {
    method: "PATCH",
    json: { appearance: { ...look, image: `/api/app/agent-images/${orgId}/${agentId}/0000000000000000.webp` } },
  });
  expect(await patched.json()).toMatchObject({ appearance: { ...look, image: appearance.image } });

  const removed = await api(`/agents/${agentId}/image`, { method: "DELETE" });
  expect(await removed.json()).toEqual({ appearance: look });
  expect((await owner(appearance.image)).status).toBe(404);
});
