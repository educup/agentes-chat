import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryRateLimiter, sealSecret, secretAad } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import {
  answerViewSecret,
  claimLink,
  confirmLink,
  createSurfaceViewToolSource,
  declineViewSecret,
  drainOutbox,
  insertReply,
  listSurfaceDeliveries,
  mintLinkCode,
  openSurfaceView,
  postFromSurface,
  postPersonMessage,
  SEND_VIEW_LINK_TOOL,
  saveViewSecret,
  secretViewLinks,
  setSurface,
  surfaceViewSession,
  type VaultDeps,
  viewSecretPage,
} from "../src";
import { openItemValue } from "../src/vault/seal";
import { addMember, type Fixture, setup } from "./fixtures";
import { connectedComputer } from "./machine-fixtures";

/**
 * A secret typed on a page opened from the outside chat (ADR 0187 §12): for the Vault, or for an agent's request. The
 * value is in one request's body and in the sealed row alone, never in a message, a step, a job, an audit line or a
 * delivery.
 */

const { verifications, surfaceDeliveries, agentRunSteps, messages, vaultItems, secretRequests, outbox, auditLog } =
  schema;

const SENDER = "sender-7007";
const SURFACE = { id: "example chat", name: "Example Chat", openUrl: "https://chat.example.com/open?text={text}" };
const VALUE = "sk-test-FAKE-value-0123456789";

let f: Fixture;
afterEach(async () => {
  setSurface(null);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

let ask: Record<string, unknown> = {};
/** Ana asks Lodi to keep a key (`guarda`); Dev asks for NPM_TOKEN when told `publica`. */
const reply = (req: ModelRequest) => {
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("tool_result")) return { chunks: ["Pronto."] };
  if (last.includes("guarda")) return { chunks: [], toolUses: [{ name: SEND_VIEW_LINK_TOOL, input: ask }] };
  if (last.includes("publica")) {
    return {
      chunks: ["Preciso do token."],
      toolUses: [{ name: "request_secret", input: { name: "NPM_TOKEN", purpose: "publicar o pacote", target: "env" } }],
    };
  }
  return { chunks: ["ok"] };
};

async function start(options: Parameters<typeof setup>[0] = {}) {
  f = await setup({ rightHand: true, toolSources: [createSurfaceViewToolSource()], reply, ...options });
  setSurface({ ...SURFACE, only: null });
}

async function link(userId = f.owner.id, externalId = SENDER) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const claimed = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: null, code });
  await confirmLink({ db: f.db }, userId, claimed.link.id);
  await f.db.delete(surfaceDeliveries);
  return claimed.link;
}

const fromSurface = (text: string, inboundId: string, externalId = SENDER) =>
  postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId, inboundId, text, files: [] },
  );

const list = (secrets = true) =>
  listSurfaceDeliveries({ db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps }, 10, { secrets });
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? "error",
  );
const tokenOf = (url: string) => url.split("#t=")[1] ?? "";
const vaultDeps = (): VaultDeps => ({
  db: f.db,
  keyWrapper: f.keyWrapper,
  keyWrappers: [f.keyWrapper],
  sources: {},
  pubsub: f.pubsub,
});
const lastResult = async () =>
  (await f.db.select().from(agentRunSteps))
    .filter((s) => s.kind === "tool_result" && s.data.name === SEND_VIEW_LINK_TOOL)
    .map((s) => s.data as { content: string; isError: boolean; data?: { surfaceView?: Record<string, unknown> } })
    .at(-1);

/** Lodi asked for a secret view on a surface turn: the result, and the delivery's views. */
async function asked(input: Record<string, unknown>, inboundId = "in-1", secrets = true) {
  ask = { view: "secret", secret: input };
  await fromSurface("guarda minha chave", inboundId);
  await drainOutbox(f.db, f.handlers);
  const [delivery] = await list(secrets);
  return { result: await lastResult(), delivery };
}

/** Every row of the tables a value must never reach, as text. */
async function everythingStored() {
  const tables = [messages, agentRunSteps, surfaceDeliveries, outbox, auditLog, verifications, secretRequests];
  const rows = await Promise.all(tables.map((t) => f.db.select().from(t)));
  return JSON.stringify(rows);
}

describe("a page for the Vault", () => {
  test("the grant holds what is saved and no value; the link goes only to a service that asks for secrets", async () => {
    await start();
    await link();
    const { result, delivery } = await asked(
      { kind: "key", title: "OpenAI", keyName: "MY_OPENAI_API_KEY" },
      "in-1",
      false,
    );
    expect(result?.isError).toBe(false);
    expect(result?.content).toContain("never reaches you or this chat");
    expect(result?.data?.surfaceView).toMatchObject({
      kind: "secret",
      draft: { kind: "key", title: "OpenAI", keyName: "MY_OPENAI_API_KEY", scope: "personal" },
    });
    // An older service can't read the kind: it gets no link at all.
    expect(delivery?.views).toEqual([]);
    const [again] = await list(true);
    expect(again?.views.map((v) => [v.kind, v.title])).toEqual([["secret", "Digite OpenAI em sigilo"]]);
  });

  test("a bad name and a site that isn't https are refused with the reason", async () => {
    await start();
    await link();
    expect((await asked({ kind: "key", keyName: "my key" }, "in-1")).result).toMatchObject({ isError: true });
    expect((await asked({ kind: "login", website: "http://acme.example.com" }, "in-2")).result?.content).toContain(
      "HTTPS",
    );
  });

  test("the team's falls back to their own for someone who can't manage credentials", async () => {
    await start();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await link(bia.id, "sender-bia");
    ask = { view: "secret", secret: { kind: "key", keyName: "SHARED_TOKEN", scope: "team" } };
    await fromSurface("guarda minha chave", "in-1", "sender-bia");
    await drainOutbox(f.db, f.handlers);
    const result = await lastResult();
    expect(result?.content).toContain("saved as theirs alone");
    expect(result?.data?.surfaceView).toMatchObject({ draft: { scope: "personal" } });
  });

  test("saving seals the key, the page takes one answer, the line follows in the chat, and the value is nowhere else", async () => {
    await start();
    const { id: linkId } = await link();
    const { delivery } = await asked({ kind: "key", title: "OpenAI", keyName: "MY_OPENAI_API_KEY" });
    await f.db.delete(surfaceDeliveries);
    const opened = await openSurfaceView(f.db, tokenOf(delivery?.views[0]?.url ?? ""));
    expect(opened.view).toMatchObject({ kind: "secret", title: "Digite OpenAI em sigilo" });
    const session = await surfaceViewSession(f.db, opened.session);
    expect(await viewSecretPage(f.db, session)).toMatchObject({
      draft: { kind: "key", keyName: "MY_OPENAI_API_KEY", canTeam: true, agents: ["Lodi"] },
      request: null,
      surface: "Example Chat",
      backUrl: "https://chat.example.com/open?text=",
    });

    const saved = await saveViewSecret(vaultDeps(), opened.session, session, { value: VALUE });
    expect(saved).toEqual({ title: "OpenAI", keyHint: "6789" });
    const [item] = await f.db.select().from(vaultItems);
    if (!item) throw new Error("no item");
    expect(item).toMatchObject({ kind: "key", keyName: "MY_OPENAI_API_KEY", ownerUserId: f.owner.id });
    expect(await openItemValue(vaultDeps(), item)).toBe(VALUE);
    // Once: the page's session is gone.
    expect(await codeOf(surfaceViewSession(f.db, opened.session))).toBe("view.gone");

    // The right hand says so where the person is, by name.
    const [line] = await list();
    expect(line?.text).toBe("Salvei OpenAI no Cofre. O valor não passou por esta conversa.");
    expect(line?.linkId).toBe(linkId);

    expect(await everythingStored()).not.toContain(VALUE);
    expect(JSON.stringify(await f.db.select().from(vaultItems))).not.toContain(VALUE);
  });

  test("saving the same key again replaces its value, says so, and grants no agent the first save didn't", async () => {
    await start();
    await link();
    const save = async (inboundId: string, value: string, agents?: string[]) => {
      const { delivery } = await asked(
        { kind: "key", keyName: "MY_OPENAI_API_KEY", ...(agents ? { agents } : {}) },
        inboundId,
      );
      await f.db.delete(surfaceDeliveries);
      const opened = await openSurfaceView(f.db, tokenOf(delivery?.views[0]?.url ?? ""));
      const session = await surfaceViewSession(f.db, opened.session);
      const page = await viewSecretPage(f.db, session);
      await saveViewSecret(vaultDeps(), opened.session, session, { value });
      await f.db.delete(surfaceDeliveries);
      return page.draft?.replaces;
    };
    expect(await save("in-1", VALUE)).toEqual({ personal: false, team: false });
    const [first] = await f.db.select().from(vaultItems);
    // Asked again for another agent too (an injected turn could ask that): the page replaces, and access stays.
    expect(await save("in-2", "sk-test-FAKE-newer-9876543210", ["dev"])).toEqual({ personal: true, team: false });
    const items = await f.db.select().from(vaultItems);
    expect(items).toHaveLength(1);
    expect(items[0]?.agentIds).toEqual(first?.agentIds ?? []);
    expect(items[0]?.agentIds).not.toContain(f.agent.id);
    expect(await openItemValue(vaultDeps(), items[0] as (typeof items)[number])).toBe("sk-test-FAKE-newer-9876543210");
  });

  test("the page says which scope's saved value a save replaces, for the scope picked on it", async () => {
    await start();
    await link();
    const page = async (inboundId: string) => {
      const { delivery } = await asked({ kind: "key", keyName: "SHARED_TOKEN" }, inboundId);
      await f.db.delete(surfaceDeliveries);
      const opened = await openSurfaceView(f.db, tokenOf(delivery?.views[0]?.url ?? ""));
      const session = await surfaceViewSession(f.db, opened.session);
      return { opened, session, shown: await viewSecretPage(f.db, session) };
    };
    const first = await page("in-1");
    expect(first.shown.draft).toMatchObject({ scope: "personal", replaces: { personal: false, team: false } });
    await saveViewSecret(vaultDeps(), first.opened.session, first.session, { value: VALUE, scope: "team" });
    await f.db.delete(surfaceDeliveries);
    // Asked for their own again: switching to the team's on the page replaces the team's value, and the page knows.
    const second = await page("in-2");
    expect(second.shown.draft).toMatchObject({ scope: "personal", replaces: { personal: false, team: true } });
    await saveViewSecret(vaultDeps(), second.opened.session, second.session, {
      value: "sk-test-FAKE-newer-9876543210",
      scope: "team",
    });
    const items = await f.db.select().from(vaultItems);
    expect(items).toHaveLength(1);
    expect(items[0]?.ownerUserId).toBeNull();
  });

  test("two answers sent at once on one page: one is saved, the other finds the page gone", async () => {
    await start();
    await link();
    const { delivery } = await asked({ kind: "key", keyName: "MY_OPENAI_API_KEY" });
    const opened = await openSurfaceView(f.db, tokenOf(delivery?.views[0]?.url ?? ""));
    const session = await surfaceViewSession(f.db, opened.session);
    const both = await Promise.all(
      [VALUE, "sk-test-FAKE-second-1111111111"].map((value) =>
        codeOf(saveViewSecret(vaultDeps(), opened.session, session, { value })),
      ),
    );
    expect(both.sort()).toEqual(["ok", "view.gone"]);
    expect(await f.db.select().from(vaultItems)).toHaveLength(1);
  });

  test("the link opens on two phones: one saves, the other's page ends, and the link then says it was done", async () => {
    await start();
    await link();
    const { delivery } = await asked({ kind: "key", keyName: "MY_OPENAI_API_KEY" });
    const token = tokenOf(delivery?.views[0]?.url ?? "");
    const pages = await Promise.all([openSurfaceView(f.db, token), openSurfaceView(f.db, token)]);
    const sessions = await Promise.all(pages.map((p) => surfaceViewSession(f.db, p.session)));
    const both = await Promise.all(
      [VALUE, "sk-test-FAKE-second-1111111111"].map((value, i) =>
        codeOf(saveViewSecret(vaultDeps(), pages[i]?.session ?? "", sessions[i] as (typeof sessions)[0], { value })),
      ),
    );
    expect(both.sort()).toEqual(["ok", "view.gone"]);
    expect(await f.db.select().from(vaultItems)).toHaveLength(1);
    expect(await codeOf(openSurfaceView(f.db, token))).toBe("view.done");
  });
});

describe("a page for an agent's request", () => {
  /** Dev asked Ana for NPM_TOKEN in #general, on its connected computer. */
  async function requested() {
    await start({ machines: true });
    const { runner } = await connectedComputer(f);
    const surfaceLink = await link();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev publica o pacote",
    });
    await drainOutbox(f.db, f.handlers);
    const [row] = await f.db.select().from(secretRequests);
    if (!row?.publicKey || !row.messageId) throw new Error("no request");
    return { runner, row, surfaceLink };
  }
  const sealFor = (row: { id: string; publicKey: string | null; name: string }) =>
    sealSecret(
      row.publicKey as string,
      VALUE,
      secretAad({ requestId: row.id, orgId: f.org.id, name: row.name, target: { kind: "env" } }),
    );
  const sandbox = () => ({ ...(f.sandboxDeps as NonNullable<typeof f.sandboxDeps>), pubsub: f.pubsub });

  test("its card goes out as a page to type it in, in place of the app's link; an older service gets the card", async () => {
    const { row, surfaceLink } = await requested();
    const [card] = await f.db
      .select()
      .from(messages)
      .where(eq(messages.id, row.messageId as string));
    if (!card) throw new Error("no card");
    // As an answer to the person's message: an unprompted card stays in the app.
    const [asking] = await f.db.select().from(messages).where(eq(messages.authorType, "person"));
    await insertReply(f.db, { orgId: f.org.id, linkId: surfaceLink.id, message: card, inReplyTo: asking?.id ?? null });
    const [old] = await list(false);
    expect(old?.card?.kind).toBe("secret");
    expect(old?.views).toEqual([]);
    const [now] = await list(true);
    expect(now?.card).toBeNull();
    expect(now?.views.map((v) => v.kind)).toEqual(["secret"]);
  });

  test("the sealed value reaches the computer, is kept in the Vault for the agent, and the page closes", async () => {
    const { runner, row, surfaceLink } = await requested();
    const [minted] = await secretViewLinks(f.db, f.org.id, surfaceLink, row.id, "en");
    const opened = await openSurfaceView(f.db, tokenOf(minted?.url ?? ""));
    const session = await surfaceViewSession(f.db, opened.session);
    const page = await viewSecretPage(f.db, session);
    expect(page).toMatchObject({ draft: null, agent: f.agent.name, request: { id: row.id, status: "pending" } });
    // A page for a request takes no Vault save of its own.
    expect(await codeOf(saveViewSecret(vaultDeps(), opened.session, session, { value: VALUE }))).toBe(
      "view.not_allowed",
    );

    const answered = await answerViewSecret({ vault: vaultDeps(), sandbox: sandbox() }, opened.session, session, {
      box: await sealFor(row),
      keep: { value: VALUE },
    });
    expect(answered).toEqual({ saved: true });
    expect(runner.secrets.get("NPM_TOKEN")).toBe(VALUE);
    const [item] = await f.db.select().from(vaultItems);
    expect(item).toMatchObject({ kind: "key", keyName: "NPM_TOKEN", agentIds: [f.agent.id] });
    expect(await codeOf(surfaceViewSession(f.db, opened.session))).toBe("view.gone");
    // Answered: no new link opens for it.
    expect(await secretViewLinks(f.db, f.org.id, surfaceLink, row.id, "en")).toEqual([]);
    expect(await everythingStored()).not.toContain(VALUE);
  });

  test("not now: the agent goes on without it, and the page closes", async () => {
    const { row, surfaceLink } = await requested();
    const [minted] = await secretViewLinks(f.db, f.org.id, surfaceLink, row.id, "en");
    const opened = await openSurfaceView(f.db, tokenOf(minted?.url ?? ""));
    const session = await surfaceViewSession(f.db, opened.session);
    await declineViewSecret({ db: f.db, pubsub: f.pubsub, sandbox: sandbox() }, opened.session, session);
    const [after] = await f.db.select().from(secretRequests).where(eq(secretRequests.id, row.id));
    expect(after?.status).toBe("declined");
    expect(await codeOf(surfaceViewSession(f.db, opened.session))).toBe("view.gone");
  });

  test("someone else's request opens no page", async () => {
    const { row } = await requested();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const biaLink = await link(bia.id, "sender-bia");
    expect(await secretViewLinks(f.db, f.org.id, biaLink, row.id, "en")).toEqual([]);
  });
});
