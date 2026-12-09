import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import {
  createDiskBlobStore,
  createMemoryBlobStore,
  createMemoryRateLimiter,
  createPostgresBlobStore,
} from "@agenteschat/adapters";
import { and, eq, schema } from "@agenteschat/db";
import {
  AGENT_IMAGE,
  AGENT_IMAGE_CLEAN_AFTER_MS,
  AGENT_IMAGES_CLEAN_JOB,
  addContextItemByPerson,
  agentImageAccess,
  agentImageBytes,
  agentImageFile,
  applyImport,
  cleanAgentImages,
  createInviteLink,
  createOrganization,
  deleteAgent,
  exportBundle,
  ForbiddenError,
  getAgent,
  IMPORT_LIMITS,
  NotFoundError,
  previewInvitation,
  removeAgentImage,
  rightHandId,
  setAgentAppearance,
  setAgentImage,
  TooManyError,
  updateAgent,
  ValidationError,
} from "../src";
import { rgbaPng } from "../src/site-icon-picture";
import { addMember, addUser, type Fixture, SECRET, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** A wide PNG (a logo's shape) with a text chunk naming who made it, which the kept image must not carry. */
function logoPng(width = 1200, height = 400) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([20, 120, 200, i % 7 === 0 ? 0 : 255], i);
  const png = rgbaPng(rgba, width, height);
  const data = Buffer.from("Author\0Ana Example, Rua das Flores 12", "latin1");
  const text = Buffer.alloc(data.length + 12);
  text.writeUInt32BE(data.length, 0);
  text.write("tEXt", 4, "latin1");
  data.copy(text, 8);
  text.writeUInt32BE(crc32(text.subarray(4, 8 + data.length)), 8 + data.length);
  // After the signature (8 bytes) and IHDR (25).
  return Buffer.concat([png.subarray(0, 33), text, png.subarray(33)]);
}

const upload = (bytes: Uint8Array = logoPng(), contentType = "image/png") => ({
  imageBase64: Buffer.from(bytes).toString("base64"),
  contentType,
});

const keys = (blobs: ReturnType<typeof createMemoryBlobStore>, prefix: string) => blobs.list(prefix);

test("an upload is drawn again as a WebP no larger than 512 px, with nothing but its pixels", async () => {
  const { body, file } = await agentImageBytes(upload());
  expect(file).toMatch(/^[0-9a-f]{16}\.webp$/);
  expect(Buffer.from(body.subarray(0, 4)).toString("latin1")).toBe("RIFF");
  expect(Buffer.from(body.subarray(8, 12)).toString("latin1")).toBe("WEBP");
  expect(await new Bun.Image(body).metadata()).toMatchObject({ format: "webp", width: 512, height: 171 });
  expect(Buffer.from(body).toString("latin1")).not.toContain("Ana Example");

  // A small one keeps its size: never blown up.
  const small = await agentImageBytes(upload(logoPng(64, 64)));
  expect(await new Bun.Image(small.body).metadata()).toMatchObject({ width: 64, height: 64 });

  for (const [bad, code] of [
    [upload(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), "agent_image.type"],
    [upload(logoPng(), "image/jpeg"), "agent_image.type"],
    [{ imageBase64: "not base64!", contentType: "image/png" }, "agent_image.not_base64"],
    [upload(new Uint8Array(3 * 1024 * 1024).fill(0x89)), "agent_image.too_large"],
    // A PNG's signature and nothing a decoder can read.
    [upload(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), "agent_image.unreadable"],
  ] as const) {
    const error = await agentImageBytes(bad).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe(code);
  }
});

test("who may change an agent's look sets and removes its image; its drawn look stays beside it", async () => {
  f = await setup();
  const blobs = createMemoryBlobStore();
  const deps = { db: f.db, blobs };
  const bia = await addMember(f.db, f.org.id, "member", "bia");

  await expect(setAgentImage(deps, bia.id, f.org.id, f.agent.id, upload())).rejects.toBeInstanceOf(ForbiddenError);
  await expect(removeAgentImage(deps, bia.id, f.org.id, f.agent.id)).rejects.toBeInstanceOf(ForbiddenError);

  // An agent with no look gets the default one beside its image.
  const first = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  const image = first.appearance?.image ?? "";
  expect(image).toMatch(new RegExp(`^/api/app/agent-images/${f.org.id}/${f.agent.id}/[0-9a-f]{16}\\.webp$`));
  expect(first.appearance).toEqual({ color: "sky", eyes: "round", accessory: "none", image });
  const file = image.split("/").pop() as string;
  expect(await keys(blobs, `agent-images/${f.org.id}/${f.agent.id}/`)).toEqual([
    `agent-images/${f.org.id}/${f.agent.id}/${file}`,
  ]);
  const [audit] = await f.db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "agent.appearance_changed")));
  expect(audit).toMatchObject({ actorId: f.owner.id, targetId: f.agent.id, details: { from: null } });

  // A change of the drawn look keeps the image, and an image sent with it is ignored.
  const look = { color: "teal", eyes: "happy", accessory: "headphones" };
  const dressed = await setAgentAppearance(f.db, f.owner.id, f.org.id, f.agent.id, {
    ...look,
    image: "https://example.com/tracker.png",
  } as typeof look);
  expect(dressed.appearance).toEqual({ ...look, image });
  expect((await setAgentAppearance(f.db, f.owner.id, f.org.id, f.agent.id, null)).appearance).toEqual({
    color: "sky",
    eyes: "round",
    accessory: "none",
    image,
  });
  await setAgentAppearance(f.db, f.owner.id, f.org.id, f.agent.id, look);

  // A new image replaces the old one's file.
  const second = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload(logoPng(300, 300)));
  const secondFile = (second.appearance?.image ?? "").split("/").pop();
  expect(secondFile).not.toBe(file);
  expect(await keys(blobs, `agent-images/${f.org.id}/${f.agent.id}/`)).toEqual([
    `agent-images/${f.org.id}/${f.agent.id}/${secondFile}`,
  ]);

  // Removing it: back to the drawn look, the file gone; again is no change.
  expect((await removeAgentImage(deps, f.owner.id, f.org.id, f.agent.id)).appearance).toEqual(look);
  expect(await keys(blobs, `agent-images/${f.org.id}/${f.agent.id}/`)).toEqual([]);
  expect((await removeAgentImage(deps, f.owner.id, f.org.id, f.agent.id)).appearance).toEqual(look);
  expect((await getAgent(f.db, f.org.id, f.agent.id))?.appearance).toEqual(look);
});

test("the image file is served to the workspace's members only", async () => {
  f = await setup();
  const blobs = createMemoryBlobStore();
  const deps = { db: f.db, blobs };
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  const outsider = await addUser(f.db, "zed");
  const set = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  const file = (set.appearance?.image ?? "").split("/").pop() as string;

  const got = await agentImageFile(deps, bia.id, f.org.id, f.agent.id, file);
  expect(got.contentType).toBe("image/webp");
  await expect(agentImageFile(deps, outsider.id, f.org.id, f.agent.id, file)).rejects.toBeInstanceOf(NotFoundError);
  await expect(agentImageFile(deps, bia.id, f.org.id, f.agent.id, "../x.webp")).rejects.toBeInstanceOf(NotFoundError);
  await expect(agentImageFile(deps, bia.id, f.org.id, f.agent.id, "0000000000000000.webp")).rejects.toBeInstanceOf(
    NotFoundError,
  );
});

test("the workspace's right hand takes an image like any agent", async () => {
  f = await setup({ rightHand: true });
  const blobs = createMemoryBlobStore();
  const lodi = (await rightHandId(f.db, f.org.id)) as string;
  const set = await setAgentImage({ db: f.db, blobs }, f.owner.id, f.org.id, lodi, upload());
  expect(set.appearance).toMatchObject({ color: "sky", eyes: "round", accessory: "headset" });
  expect(set.appearance?.image).toContain(`/agent-images/${f.org.id}/${lodi}/`);
});

test("an export carries an agent's image as its bytes, and an import sets it on the agent it makes", async () => {
  f = await setup();
  const images = createMemoryBlobStore();
  await setAgentImage({ db: f.db, blobs: images }, f.owner.id, f.org.id, f.agent.id, upload());

  const bundle = await exportBundle(f.db, f.owner.id, f.org.id, images);
  const carried = bundle.agents.find((a) => a.key === f.agent.id)?.appearance.image ?? "";
  expect(carried).toMatch(/^data:image\/webp;base64,/);
  // Without the store, the drawn look alone, never this server's address.
  const plain = await exportBundle(f.db, f.owner.id, f.org.id);
  expect(plain.agents.find((a) => a.key === f.agent.id)?.appearance).toEqual({
    color: "sky",
    eyes: "round",
    accessory: "none",
  });

  const other = await addUser(f.db, "bia");
  const { organization: theirs } = await createOrganization(f.db, other.id, { name: "Theirs" });
  const plan = await applyImport(
    { db: f.db, blobs: f.artifactDeps.blobs, images, pubsub: f.pubsub },
    other.id,
    theirs.id,
    { dryRun: false, bundle: { ...bundle, agents: bundle.agents.filter((a) => a.key === f.agent.id) } },
    { model: "claude-sonnet-5-5" },
  );
  const made = plan.items.find((i) => i.kind === "agent");
  expect(made).toMatchObject({ action: "create" });
  const agent = await getAgent(f.db, theirs.id, made?.targetId as string);
  expect(agent?.appearance?.image).toContain(`/agent-images/${theirs.id}/${agent?.id}/`);

  // A picture of another kind is left out and said so; the agent still comes.
  const odd = {
    ...bundle,
    source: { ...bundle.source, ref: "other" },
    agents: [
      {
        ...(bundle.agents[0] as (typeof bundle.agents)[number]),
        key: "odd",
        handle: "odd",
        appearance: { color: "rose", image: "https://example.com/a.png" },
      },
    ],
  };
  const planned = await applyImport(
    { db: f.db, blobs: f.artifactDeps.blobs, images, pubsub: f.pubsub },
    other.id,
    theirs.id,
    { dryRun: true, bundle: odd },
    { model: "claude-sonnet-5-5" },
  );
  expect(planned.items.find((i) => i.key === "odd")?.trimmed).toContain("appearance.image");
});

test("a download names the agent by canonical ids of the asking workspace: never another workspace's file", async () => {
  f = await setup();
  const dir = await mkdtemp(join(tmpdir(), "agentes-agent-images-"));
  try {
    // On a disk, where `..` in a key would walk to a folder beside it.
    const blobs = createDiskBlobStore(dir);
    const deps = { db: f.db, blobs };
    const other = await addUser(f.db, "bia");
    const { organization: theirs } = await createOrganization(f.db, other.id, { name: "Theirs" });
    const lodi = (await rightHandId(f.db, theirs.id)) as string;
    const set = await setAgentImage(deps, other.id, theirs.id, lodi, upload());
    const file = (set.appearance?.image ?? "").split("/").pop() as string;
    expect((await agentImageFile(deps, other.id, theirs.id, lodi, file)).contentType).toBe("image/webp");

    // The owner here, a member of this workspace only, asks for theirs through every spelling.
    for (const [orgId, agentId] of [
      [f.org.id, `../../${theirs.id}/${lodi}`],
      [f.org.id, `..%2F..%2F${theirs.id}%2F${lodi}`],
      [f.org.id, lodi],
      [f.org.id.toUpperCase(), f.agent.id],
      [f.org.id, f.agent.id.toUpperCase()],
    ] as const)
      await expect(agentImageFile(deps, f.owner.id, orgId, agentId, file)).rejects.toBeInstanceOf(NotFoundError);

    // A file of this agent that isn't its current image is no image of it either.
    await blobs.put(`agent-images/${f.org.id}/${f.agent.id}/${file}`, new Uint8Array([1]), {
      contentType: "image/webp",
    });
    await expect(agentImageFile(deps, f.owner.id, f.org.id, f.agent.id, file)).rejects.toBeInstanceOf(NotFoundError);
    // The address it shows under is ETag'd by its hash.
    expect(await agentImageAccess(f.db, other.id, theirs.id, lodi, file)).toEqual({
      key: `agent-images/${theirs.id}/${lodi}/${file}`,
      etag: `"${file.slice(0, 16)}"`,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the hourly budget is the agent's, spent only by who may change it, in every spelling of its id", async () => {
  f = await setup();
  const deps = { db: f.db, blobs: createMemoryBlobStore(), limiter: createMemoryRateLimiter() };
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  for (let i = 0; i < AGENT_IMAGE.changesPerHour + 5; i++)
    await expect(setAgentImage(deps, bia.id, f.org.id, f.agent.id, upload())).rejects.toBeInstanceOf(ForbiddenError);
  // Someone who may: their changes count, the stored address is canonical whatever the request spelled.
  const upper = f.agent.id.toUpperCase();
  const set = await setAgentImage(deps, f.owner.id, f.org.id, upper, upload(logoPng(64, 64)));
  expect(set.appearance?.image).toContain(`/${f.org.id}/${f.agent.id}/`);
  for (let i = 1; i < AGENT_IMAGE.changesPerHour; i++)
    await (i % 2
      ? removeAgentImage(deps, f.owner.id, f.org.id, i % 4 === 1 ? upper : f.agent.id)
      : setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload(logoPng(64, 64))));
  await expect(removeAgentImage(deps, f.owner.id, f.org.id, f.agent.id)).rejects.toBeInstanceOf(TooManyError);
  await expect(setAgentImage(deps, f.owner.id, f.org.id, upper, upload())).rejects.toBeInstanceOf(TooManyError);
});

test("a change of the drawn look waits for an image's change under way, and keeps it", async () => {
  f = await setup();
  const store = createMemoryBlobStore();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blobs = {
    ...store,
    put: async (...args: Parameters<typeof store.put>) => {
      await gate;
      await store.put(...args);
    },
  };
  const setting = setAgentImage({ db: f.db, blobs }, f.owner.id, f.org.id, f.agent.id, upload());
  await Bun.sleep(20);
  const look = { color: "teal", eyes: "happy", accessory: "headphones" };
  const recolor = setAgentAppearance(f.db, f.owner.id, f.org.id, f.agent.id, look);
  await Bun.sleep(20);
  release();
  const image = (await setting).appearance?.image;
  await recolor;
  expect((await getAgent(f.db, f.org.id, f.agent.id))?.appearance).toEqual({ ...look, image });
});

test("a change that fails leaves the look as it was, and its stored file is cleaned later", async () => {
  f = await setup();
  const store = createMemoryBlobStore();
  const deps = { db: f.db, blobs: store };
  const first = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  const folder = `agent-images/${f.org.id}/${f.agent.id}/`;
  const kept = `${folder}${(first.appearance?.image ?? "").split("/").pop()}`;
  await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, AGENT_IMAGES_CLEAN_JOB));
  const before = Date.now();
  // The new file is stored, then the change fails before it commits (the audit, say).
  const failing = {
    ...store,
    put: async (...args: Parameters<typeof store.put>) => {
      await store.put(...args);
      throw new Error("the transaction failed after the file");
    },
  };
  await expect(
    setAgentImage({ db: f.db, blobs: failing }, f.owner.id, f.org.id, f.agent.id, upload(logoPng(80, 80))),
  ).rejects.toThrow();
  expect((await getAgent(f.db, f.org.id, f.agent.id))?.appearance).toEqual(first.appearance);
  expect(await store.list(folder)).toHaveLength(2);
  const cleans = await f.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, AGENT_IMAGES_CLEAN_JOB)));
  // Kept, committed, before the file was written, and due once no change can still be running: a server that stopped
  // between the file and the commit (no code after the failure runs) still has it.
  expect(cleans).toHaveLength(1);
  expect(cleans[0]?.payload).toEqual({ agentId: f.agent.id });
  expect((cleans[0]?.nextAttemptAt.getTime() ?? 0) - before).toBeGreaterThanOrEqual(AGENT_IMAGE_CLEAN_AFTER_MS);
  // The job: what the look names stays, the rest goes; again, nothing more.
  await cleanAgentImages(deps, f.org.id, f.agent.id);
  expect(await store.list(folder)).toEqual([kept]);
  await cleanAgentImages(deps, f.org.id, f.agent.id);
  expect(await store.list(folder)).toEqual([kept]);
});

test("a deleted agent keeps its drawn look on its tombstone, and its image's files go", async () => {
  f = await setup();
  const blobs = createMemoryBlobStore();
  const look = { color: "rose", eyes: "dots", accessory: "crown" };
  await setAgentAppearance(f.db, f.owner.id, f.org.id, f.agent.id, look);
  await setAgentImage({ db: f.db, blobs }, f.owner.id, f.org.id, f.agent.id, upload());
  // Only the deletion's own job counts here: the upload's are gone.
  await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, AGENT_IMAGES_CLEAN_JOB));
  // The request spells its id in capitals, as a route takes it: the job carries the row's own.
  const spelled = f.agent.id.toUpperCase();
  await deleteAgent({ db: f.db, pubsub: f.pubsub, hub: f.machineHub }, f.owner.id, f.org.id, spelled);
  const [tomb] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  expect(tomb?.appearance).toEqual(look);
  const queued = await f.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, AGENT_IMAGES_CLEAN_JOB)));
  expect(queued.map((j) => j.payload)).toEqual([{ agentId: f.agent.id }]);
  const agentId = String(queued[0]?.payload.agentId);
  await cleanAgentImages({ db: f.db, blobs }, f.org.id, agentId);
  expect(await blobs.list(`agent-images/${f.org.id}/`)).toEqual([]);
});

test("an invitation's page shows the drawn look only: the image is its members'", async () => {
  f = await setup();
  await setAgentImage({ db: f.db, blobs: createMemoryBlobStore() }, f.owner.id, f.org.id, f.agent.id, upload());
  const { token } = await createInviteLink(f.db, SECRET, f.owner.id, f.org.id, {});
  const preview = (await previewInvitation(f.db, token)) as { agents: { id: string; appearance: unknown }[] };
  const shown = preview.agents.find((a) => a.id === f.agent.id);
  expect(shown?.appearance).toEqual({ color: "sky", eyes: "round", accessory: "none" });
});

test("an image that didn't get in is said so, and the same import brings it again when it may", async () => {
  f = await setup();
  const images = createMemoryBlobStore();
  await setAgentImage({ db: f.db, blobs: images }, f.owner.id, f.org.id, f.agent.id, upload());
  const bundle = await exportBundle(f.db, f.owner.id, f.org.id, images);
  const other = await addUser(f.db, "bia");
  const { organization: theirs } = await createOrganization(f.db, other.id, { name: "Theirs" });
  const input = (dryRun: boolean) => ({
    dryRun,
    bundle: { ...bundle, agents: bundle.agents.filter((a) => a.key === f.agent.id) },
  });
  const down = { ...images, put: () => Promise.reject(new Error("the store is down")) };
  const run = (store: typeof images, dryRun = false) =>
    applyImport(
      { db: f.db, blobs: f.artifactDeps.blobs, images: store, pubsub: f.pubsub },
      other.id,
      theirs.id,
      input(dryRun),
      {
        model: "claude-sonnet-5-5",
      },
    );

  const failed = (await run(down)).items.find((i) => i.kind === "agent");
  // Said as one to try again, never as something cut.
  expect(failed).toMatchObject({ action: "create", retry: ["appearance.image"] });
  expect(failed?.trimmed ?? []).not.toContain("appearance.image");
  const agentId = failed?.targetId as string;
  expect((await getAgent(f.db, theirs.id, agentId))?.appearance?.image).toBeUndefined();
  // Changed here between the two tries: what was changed stays.
  await updateAgent(f.db, other.id, theirs.id, agentId, { name: "Renamed", instructions: "Mine now." });
  const mine = { color: "teal", eyes: "happy", accessory: "none" };
  await setAgentAppearance(f.db, other.id, theirs.id, agentId, mine);
  // Not finished: the same import brings the picture alone, and this time it comes.
  expect((await run(images, true)).items.find((i) => i.kind === "agent")?.action).toBe("update");
  const again = (await run(images)).items.find((i) => i.kind === "agent");
  expect(again).toMatchObject({ action: "update", targetId: agentId });
  expect(again?.retry).toBeUndefined();
  expect(again?.trimmed ?? []).not.toContain("appearance.image");
  const now = await getAgent(f.db, theirs.id, agentId);
  expect(now).toMatchObject({ name: "Renamed", instructions: "Mine now." });
  expect(now?.appearance).toMatchObject(mine);
  expect(now?.appearance?.image).toContain(`/${theirs.id}/${agentId}/`);
  expect((await run(images, true)).items.find((i) => i.kind === "agent")?.action).toBe("unchanged");

  // A source that can't read the agent's instructions this time still brings the picture an earlier try couldn't.
  const quiet = (instructions: string) => ({
    ...bundle,
    source: { ...bundle.source, ref: "quiet" },
    agents: bundle.agents.filter((a) => a.key === f.agent.id).map((a) => ({ ...a, handle: "quiet", instructions })),
  });
  const quietDeps = (store: typeof images) => ({
    db: f.db,
    blobs: f.artifactDeps.blobs,
    images: store,
    pubsub: f.pubsub,
  });
  const model = { model: "claude-sonnet-5-5" };
  const pending = await applyImport(
    quietDeps(down),
    other.id,
    theirs.id,
    { dryRun: false, bundle: quiet("Hi.") },
    model,
  );
  const quietId = pending.items[0]?.targetId as string;
  const brought = await applyImport(
    quietDeps(images),
    other.id,
    theirs.id,
    { dryRun: false, bundle: quiet("") },
    model,
  );
  expect(brought.items[0]).toMatchObject({ action: "update", targetId: quietId });
  const quietNow = await getAgent(f.db, theirs.id, quietId);
  expect(quietNow?.instructions).toBe("Hi.");
  expect(quietNow?.appearance?.image).toContain(`/${theirs.id}/${quietId}/`);

  // A picture that never reads: said so, and nothing to bring again.
  const broken = {
    ...bundle,
    source: { ...bundle.source, ref: "broken" },
    agents: [
      {
        ...(bundle.agents.find((a) => a.key === f.agent.id) as (typeof bundle.agents)[number]),
        key: "broken",
        handle: "broken",
        appearance: { color: "rose", image: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}` },
      },
    ],
  };
  const deps = { db: f.db, blobs: f.artifactDeps.blobs, images, pubsub: f.pubsub };
  const made = await applyImport(
    deps,
    other.id,
    theirs.id,
    { dryRun: false, bundle: broken },
    { model: "claude-sonnet-5-5" },
  );
  expect(made.items[0]).toMatchObject({ action: "create", trimmed: ["appearance.image"] });
  const plan = await applyImport(
    deps,
    other.id,
    theirs.id,
    { dryRun: true, bundle: broken },
    { model: "claude-sonnet-5-5" },
  );
  expect(plan.items[0]?.action).toBe("unchanged");
});

test("the right hand's image lands on this workspace's right hand, through the image's checks", async () => {
  f = await setup({ rightHand: true });
  const images = createMemoryBlobStore();
  const lodi = (await rightHandId(f.db, f.org.id)) as string;
  await setAgentImage({ db: f.db, blobs: images }, f.owner.id, f.org.id, lodi, upload());
  const bundle = await exportBundle(f.db, f.owner.id, f.org.id, images);
  const theirsOwner = await addUser(f.db, "bia");
  const { organization: theirs } = await createOrganization(f.db, theirsOwner.id, { name: "Theirs" });
  const theirLodi = (await rightHandId(f.db, theirs.id)) as string;
  const only = { ...bundle, agents: bundle.agents.filter((a) => a.key === lodi) };
  const deps = { db: f.db, blobs: f.artifactDeps.blobs, images, pubsub: f.pubsub };
  const apply = (dryRun: boolean) =>
    applyImport(deps, theirsOwner.id, theirs.id, { dryRun, bundle: only }, { model: "claude-sonnet-5-5" });

  expect((await apply(true)).items[0]).toMatchObject({ action: "update", targetId: theirLodi });
  // The store said no: in all but its picture, to try again.
  const down = { ...images, put: () => Promise.reject(new Error("the store is down")) };
  const failed = await applyImport(
    { ...deps, images: down },
    theirsOwner.id,
    theirs.id,
    { dryRun: false, bundle: only },
    { model: "claude-sonnet-5-5" },
  );
  expect(failed.items[0]).toMatchObject({ action: "update", targetId: theirLodi, retry: ["appearance.image"] });
  expect((await getAgent(f.db, theirs.id, theirLodi))?.appearance?.image).toBeUndefined();
  expect((await apply(false)).items[0]).toMatchObject({ action: "update", targetId: theirLodi });
  const look = (await getAgent(f.db, theirs.id, theirLodi))?.appearance;
  expect(look?.image).toContain(`/${theirs.id}/${theirLodi}/`);
  // Its drawn look stays this workspace's own; the same import again changes nothing.
  expect(look).toMatchObject({ accessory: "headset" });
  expect((await apply(true)).items[0]).toMatchObject({ action: "unchanged", targetId: theirLodi });
});

test("an export stays an import this server takes: a picture past its size is left out and listed", async () => {
  f = await setup();
  const images = createMemoryBlobStore();
  await setAgentImage({ db: f.db, blobs: images }, f.owner.id, f.org.id, f.agent.id, upload());
  const whole = await exportBundle(f.db, f.owner.id, f.org.id, images);
  const size = Buffer.byteLength(JSON.stringify(whole));
  expect(size).toBeLessThanOrEqual(IMPORT_LIMITS.bodyBytes);
  const tight = await exportBundle(f.db, f.owner.id, f.org.id, images, size - 100);
  expect(tight.agents.find((a) => a.key === f.agent.id)?.appearance.image).toBeUndefined();
  expect(tight.leftOut).toContainEqual({ kind: "picture", key: f.agent.id, label: f.agent.name, reason: "too_large" });
});

test("with no bucket and no folder, Postgres keeps the images, on the look's own transaction", async () => {
  f = await setup();
  const blobs = createPostgresBlobStore(f.db);
  const deps = { db: f.db, blobs };
  const folder = `agent-images/${f.org.id}/${f.agent.id}/`;
  const fileOf = (a: { appearance: { image?: string } | null }) =>
    (a.appearance?.image ?? "").split("/").pop() as string;
  await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  const second = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload(logoPng(300, 300)));
  expect(await blobs.list(folder)).toEqual([`${folder}${fileOf(second)}`]);
  const served = await agentImageFile(deps, f.owner.id, f.org.id, f.agent.id, fileOf(second));
  expect(served.contentType).toBe("image/webp");

  // A change that fails after its file takes the file back with it: the row was the transaction's.
  const failing = {
    ...blobs,
    bound: (tx: Parameters<NonNullable<typeof blobs.bound>>[0]) => {
      const on = blobs.bound?.(tx) ?? blobs;
      return {
        ...on,
        put: async (...args: Parameters<typeof on.put>) => {
          await on.put(...args);
          throw new Error("the transaction failed after the file");
        },
      };
    },
  };
  await expect(
    setAgentImage({ db: f.db, blobs: failing }, f.owner.id, f.org.id, f.agent.id, upload(logoPng(80, 80))),
  ).rejects.toThrow();
  expect(await blobs.list(folder)).toEqual([`${folder}${fileOf(second)}`]);

  const bundle = await exportBundle(f.db, f.owner.id, f.org.id, blobs);
  expect(bundle.agents.find((a) => a.key === f.agent.id)?.appearance.image).toStartWith("data:image/webp;base64,");
  await removeAgentImage(deps, f.owner.id, f.org.id, f.agent.id);
  expect(await blobs.list(folder)).toEqual([]);
});

test("an export lists a picture it can't bring, and past an import's size leaves its least relevant memory out", async () => {
  f = await setup();
  const images = createMemoryBlobStore();
  const set = await setAgentImage({ db: f.db, blobs: images }, f.owner.id, f.org.id, f.agent.id, upload());
  const key = `agent-images/${f.org.id}/${f.agent.id}/${(set.appearance?.image ?? "").split("/").pop()}`;
  const broken = { ...images, get: () => Promise.reject(new Error("the disk can't be read")) };
  expect((await exportBundle(f.db, f.owner.id, f.org.id, broken)).leftOut).toContainEqual({
    kind: "picture",
    key: f.agent.id,
    label: f.agent.name,
    reason: "unreadable",
  });
  await images.delete(key);
  expect((await exportBundle(f.db, f.owner.id, f.org.id, images)).leftOut).toContainEqual({
    kind: "picture",
    key: f.agent.id,
    label: f.agent.name,
    reason: "missing",
  });

  for (const n of [1, 2, 3, 4])
    await addContextItemByPerson(f.db, f.owner.id, f.org.id, {
      kind: "fact",
      content: `Fact ${n}: ${"x".repeat(2000)}`,
    });
  const whole = await exportBundle(f.db, f.owner.id, f.org.id);
  expect(whole.notes).toHaveLength(4);
  const max = Buffer.byteLength(JSON.stringify(whole)) - 3000;
  const cut = await exportBundle(f.db, f.owner.id, f.org.id, undefined, max);
  expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(max);
  expect(cut.notes).toEqual(whole.notes.slice(0, 2));
  expect(cut.leftOut.filter((l) => l.kind === "notes")).toEqual(
    whole.notes
      .slice(2)
      .reverse()
      .map((n) => ({ kind: "notes", key: n.key, label: n.content.slice(0, 80), reason: "too_large" })),
  );
});

test("past an import's size routines go too, from the newest; what still doesn't fit makes no file", async () => {
  f = await setup();
  await f.db.insert(schema.routines).values(
    Array.from({ length: 6 }, (_, i) => ({
      orgId: f.org.id,
      agentId: f.agent.id,
      name: `Report ${i}`,
      prompt: `${i} ${"x".repeat(5000)}`,
      target: { type: "dm" },
      triggerType: "schedule",
      cron: "0 9 * * *",
      timezone: "UTC",
      nextRunAt: new Date(Date.now() + 86_400_000),
      createdByUserId: f.owner.id,
      createdAt: new Date(Date.now() - (6 - i) * 1000),
    })),
  );
  const size = (b: object) => Buffer.byteLength(JSON.stringify(b));
  const whole = await exportBundle(f.db, f.owner.id, f.org.id);
  expect(whole.routines).toHaveLength(6);
  // Nothing else to leave out: the routines are what is past it.
  expect(whole.notes).toEqual([]);
  const max = size(whole) - 12_000;
  const cut = await exportBundle(f.db, f.owner.id, f.org.id, undefined, max);
  expect(size(cut)).toBeLessThanOrEqual(max);
  expect(cut.routines).toEqual(whole.routines.slice(0, 3));
  expect(cut.leftOut.filter((l) => l.kind === "routine")).toEqual(
    whole.routines
      .slice(3)
      .reverse()
      .map((r) => ({ kind: "routine", key: r.key, label: r.name, reason: "too_large" })),
  );
  // Its agents and channels alone past it: an error that says what to do, never a file the import refuses.
  await expect(exportBundle(f.db, f.owner.id, f.org.id, undefined, 1000)).rejects.toMatchObject({
    code: "export.too_large",
  });
});

test("an image file cut short is never exported as the picture, and setting the same picture again mends it", async () => {
  f = await setup();
  const images = createMemoryBlobStore();
  let puts = 0;
  const counted = {
    ...images,
    put: (...args: Parameters<typeof images.put>) => {
      puts += 1;
      return images.put(...args);
    },
  };
  const deps = { db: f.db, blobs: counted };
  const set = await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  const key = `agent-images/${f.org.id}/${f.agent.id}/${(set.appearance?.image ?? "").split("/").pop()}`;
  const whole = (await images.get(key))?.body as Uint8Array;
  expect(puts).toBe(1);
  // The same picture again: its file is already there whole, and stays as it is.
  await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  expect(puts).toBe(1);

  // An older write cut it short: the look still names it, and the bytes are not the ones its name hashes.
  await images.put(key, whole.slice(0, 14), { contentType: "image/webp" });
  const bundle = await exportBundle(f.db, f.owner.id, f.org.id, images);
  expect(bundle.agents.find((a) => a.key === f.agent.id)?.appearance.image).toBeUndefined();
  expect(bundle.leftOut).toContainEqual({
    kind: "picture",
    key: f.agent.id,
    label: f.agent.name,
    reason: "unreadable",
  });

  // Setting the same picture again writes it whole.
  await setAgentImage(deps, f.owner.id, f.org.id, f.agent.id, upload());
  expect(puts).toBe(2);
  expect((await images.get(key))?.body).toEqual(whole);
  const mended = await exportBundle(f.db, f.owner.id, f.org.id, images);
  expect(mended.agents.find((a) => a.key === f.agent.id)?.appearance.image).toStartWith("data:image/webp;base64,");
});

test("the import's module loads on its own: none of its values is read before it is there", () => {
  const imports = join(import.meta.dir, "../src/imports.ts");
  const run = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(imports)})`]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});
