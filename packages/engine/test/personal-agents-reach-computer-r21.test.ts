import { afterEach, describe, expect, test } from "bun:test";
import { createSpeechEngine, type SpeechEngine } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { createFileArtifact, insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { keepComposioFiles, uploadComposioFiles } from "../src/connectors/mcp";
import { respondConnectorMedia } from "../src/connectors/native/media";
import { connectorMediaSignature } from "../src/crypto";
import { fileHasHeldProducer } from "../src/personal-agents/admit";
import { APP_RESULT_WITHHELD } from "../src/personal-agents/app-result";
import { fencedHostWrite, openingComputer } from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { PRIVATE_AUDIO_NOTE } from "../src/personal-agents/speech";
import { type Fixture, makePersonal, SECRET, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-first round, computers and tools: an app's or a mailbox's answer is taken in before a file is
 * made of it or its audio heard; a speech server on this computer follows no redirect; a write's admission is registered
 * under the computer's lock; a media link's decision is made with its response; a batch of uploads is checked whole.
 */

let f: Fixture | undefined;
let m: MailFixture | undefined;
afterEach(async () => {
  await f?.close();
  await m?.f.close();
  f = undefined;
  m = undefined;
});
const fx = () => {
  const out = f ?? m?.f;
  if (!out) throw new Error("no fixture");
  return out;
};

async function personal() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

async function runIn(channelId: string) {
  const trigger = await insertMessage(fx().db, {
    orgId: fx().org.id,
    channelId,
    author: { type: "person", userId: fx().owner.id },
    body: "oi",
  });
  const [run] = await fx()
    .db.insert(schema.agentRuns)
    .values({
      orgId: fx().org.id,
      agentId: fx().agent.id,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  const ctx: ToolContext = {
    db: fx().db,
    orgId: fx().org.id,
    agentId: fx().agent.id,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  return { run, ctx };
}

function cloudSpeech(heard: string[]): SpeechEngine {
  return {
    id: "groq",
    model: "whisper",
    nanoUsdPerHour: 0,
    minBilledSeconds: 0,
    async file() {
      heard.push("cloud");
      return { text: "o que foi dito" };
    },
  };
}

describe("twenty-first round: an app's answer is taken in first (H1)", () => {
  test("a mailbox's attachment is saved by a run already held to the mailbox's owner; its audio heard on no outside service", async () => {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read");
    const dm = await personal();
    m.box.add({
      id: "a1",
      from: { address: "bob@acme.com" },
      subject: "Recado",
      attachments: [{ id: "att1", filename: "recado.mp3", contentType: "audio/mpeg", size: 8 }],
    });
    m.box.state.attachments.set("a1/att1", {
      filename: "recado.mp3",
      contentType: "audio/mpeg",
      data: new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]),
    });
    const heard: string[] = [];
    Object.assign(m.f.artifactDeps, { speech: () => [cloudSpeech(heard)] });
    const { ctx } = await runIn(dm.id);
    // Its execution itself (twenty-fourth round: through the gateway, a save its own check held is refused first).
    const tool = (await m.tools.list(ctx)).find((t) => t.name === "mail_support_attachment");
    if (!tool) throw new Error("no attachment tool");
    const output = await tool.execute({ message_id: "a1", attachment_id: "att1" }, ctx);
    expect(heard).toEqual([]);
    expect(output.content).toContain(PRIVATE_AUDIO_NOTE);
    const id = (output.data?.artifact as { id: string } | undefined)?.id ?? "";
    expect(await fileHasHeldProducer(fx().db, id)).toBe(true);
  });

  test("a connected app's file is kept only by a run that can hold its owner's audience, after taking it in", async () => {
    f = await setup();
    const dm = await personal();
    const result = { data: { file: { s3url: "https://files.example/a", name: "foto.png" } } };
    const keep = (ctx: ToolContext, owner: string | null) =>
      keepComposioFiles(
        {
          client: { fetchFile: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } as never,
          artifacts: fx().artifactDeps,
          resolveHost: async () => ["93.184.216.34"],
          owner,
        },
        ctx,
        result as never,
        "Drive",
      );
    // An app nobody owns (the workspace's): its readers unknown, a personal run's audience can't receive it.
    const held = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, held.ctx.runId, { audience: [fx().owner.id] });
    expect(await keep(held.ctx, null)).toContain(APP_RESULT_WITHHELD);
    expect(await fx().db.select().from(schema.artifacts).where(eq(schema.artifacts.title, "foto.png"))).toEqual([]);
    // The owner's own app: the run is held to them before the file is written, so the file is held.
    const mine = await runIn(dm.id);
    expect(await keep(mine.ctx, fx().owner.id)).not.toContain(APP_RESULT_WITHHELD);
    expect(await heldReached(fx().db, fx().org.id, mine.ctx.runId)).toEqual([fx().owner.id]);
    const [saved] = await fx().db.select().from(schema.artifacts).where(eq(schema.artifacts.title, "foto.png"));
    expect(saved && (await fileHasHeldProducer(fx().db, saved.id))).toBe(true);
  });
});

describe("twenty-first round: a speech server on this computer (M3)", () => {
  test("follows no redirect", async () => {
    const inits: RequestInit[] = [];
    const engine = createSpeechEngine(
      "local",
      { baseUrl: "http://127.0.0.1:8178/v1" },
      {
        fetch: (async (_url: string, init: RequestInit) => {
          inits.push(init);
          return Response.json({ text: "oi" });
        }) as never,
      },
    );
    await engine?.file({ audio: new Uint8Array([1]), contentType: "audio/mpeg", language: null, terms: [] } as never);
    expect(inits[0]?.redirect).toBe("error");
  });
});

describe("twenty-first round: the fence registers a write under the lock (M4)", () => {
  test("a change that opens the computer right after the check waits for the write it admitted", async () => {
    f = await setup();
    const { createAgent } = await import("../src");
    const ops = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Ops", handle: "ops" },
      { model: "claude-sonnet-5-5" },
    );
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, { name: "Mac" });
    let done = false;
    let opening: Promise<unknown> | null = null;
    // The change starts the moment the check commits, before the write is sent.
    const real = fx().db;
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop === "transaction")
          return async (...args: Parameters<typeof real.transaction>) => {
            const out = await target.transaction(...args);
            opening = openingComputer(mac.machineId, async () => undefined).finally(() => {
              done = true;
            });
            await Bun.sleep(150);
            return out;
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let doneWhileWriting = null as boolean | null;
    await fencedHostWrite(db, { orgId: fx().org.id, agentId: ops.id }, mac.machineId, async () => {
      doneWhileWriting = done;
    });
    await opening;
    expect(doneWhileWriting).toBe(false);
  });
});

describe("twenty-first round: a media link answers with its decision (M5)", () => {
  test("no run is reached, making the file held, while the link's file is opened", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Foto",
      name: "foto.png",
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "image/png",
    });
    // Its version was written by the personal run (its producer), which hasn't reached anything yet.
    await fx()
      .db.update(schema.artifactVersions)
      .set({ runId: ctx.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const payload = Buffer.from(
      JSON.stringify({ o: fx().org.id, a: file.id, v: 1, e: Math.floor(Date.now() / 1000) + 600 }),
    ).toString("base64url");
    const token = `${payload}.${connectorMediaSignature(SECRET, payload)}`;
    let markedWhileOpening = null as boolean | null;
    const base = fx().artifactDeps;
    const blobs = {
      ...base.blobs,
      forConfig: async (...args: Parameters<typeof base.blobs.forConfig>) => {
        let marked = false;
        void absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true }).then(() => {
          marked = true;
        });
        await Bun.sleep(150);
        markedWhileOpening = marked;
        return base.blobs.forConfig(...args);
      },
    };
    const answered = await respondConnectorMedia(
      { ...base, blobs, secret: SECRET } as never,
      token,
      async (stored) => stored.filename,
    );
    expect(answered).toBe("foto.png");
    expect(markedWhileOpening).toBe(false);
  });
});

describe("twenty-first round: a batch of uploads (Low)", () => {
  const upload = (
    ctx: ToolContext,
    files: Record<string, string>,
    uploadFile: (x: { name: string }) => Promise<string>,
  ) =>
    uploadComposioFiles(
      { client: { uploadFile } as never, artifacts: fx().artifactDeps },
      ctx,
      { toolkit: "drive", version: "1", actions: ["DRIVE_UPLOAD"] } as never,
      {
        name: "upload",
        inputSchema: {
          properties: {
            a: { type: "string", file_uploadable: true },
            b: { type: "string", file_uploadable: true },
          },
        },
      },
      files,
    );

  test("is checked whole before anything goes; a later failure says what went up", async () => {
    f = await setup();
    const { ctx } = await runIn(fx().general.id);
    const doc = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Um",
      name: "um.txt",
      bytes: new TextEncoder().encode("1"),
    });
    const sent: string[] = [];
    const out = await upload(ctx, { a: doc.id, b: "not-a-file" }, async (x) => {
      sent.push(x.name);
      return "key";
    });
    expect(sent).toEqual([]);
    expect(String(out)).toContain("Nothing was uploaded");
    const two = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Dois",
      name: "dois.txt",
      bytes: new TextEncoder().encode("2"),
    });
    const partial = await upload(ctx, { a: doc.id, b: two.id }, async (x) => {
      if (x.name === "dois.txt") throw new Error("Composio is down");
      sent.push(x.name);
      return "key";
    });
    expect(String(partial)).toContain("after um.txt went up");
  });
});
