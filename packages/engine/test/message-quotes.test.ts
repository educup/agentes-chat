import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { createChannel, openFileConversation, postPersonMessage, quotesLine } from "../src";
import { type Fixture, setup } from "./fixtures";
import { makeLiveFile } from "./live-fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

type Quote = { text: string; messageId?: string; artifactId?: string };
const post = (body: string, extra: { quotes?: Quote[]; threadId?: string } = {}) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body, ...extra });

test("several quoted passages are stored in order, each with its message and author", async () => {
  f = await setup();
  const plan = await post(
    "Plano:\n1. Rodar a **migração** de preços na sexta de manhã.\n2. Mandar o e-mail às 10h de sábado.",
  );
  const sent = await post("> Rodar a migração de preços na sexta\nNa quinta.\n\n> às 10h de sábado\nSegunda, 9h.", {
    quotes: [
      { text: "Rodar a migração de preços na sexta", messageId: plan.id },
      { text: "às 10h de sábado", messageId: plan.id },
    ],
  });
  const source = {
    kind: "message",
    messageId: plan.id,
    threadId: null,
    author: { type: "person", id: f.owner.id },
    authorName: f.owner.name,
  };
  expect(sent.meta.quotes).toEqual([
    // Each passage keeps the line of the reply that quotes it.
    { text: "Rodar a migração de preços na sexta", line: 0, source },
    { text: "às 10h de sábado", line: 3, source },
  ]);
});

test("a passage reads as the apps show it: a link by its words, marks left out", async () => {
  f = await setup();
  const said = await post("Veja [o painel de custos](https://example.com/painel) **agora**, por favor.");
  const sent = await post("> o painel de custos agora\nOk", {
    quotes: [{ text: "o painel de custos agora", messageId: said.id }],
  });
  expect(sent.meta.quotes).toMatchObject([{ source: { kind: "message", messageId: said.id } }]);
});

test("in a file's conversation, a passage of the file is quoted with the file; another file isn't", async () => {
  f = await setup();
  const sheet = await makeLiveFile(f, "spreadsheet", { title: "Custos", channelId: f.general.id });
  const other = await makeLiveFile(f, "spreadsheet", { title: "Receitas", channelId: f.general.id });
  const at = await openFileConversation(f.artifactDeps, f.owner.id, f.org.id, sheet.id);
  const sent = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, at.channelId, {
    body: "> frete de março\nconfere?\n\n> outra",
    threadId: at.rootId,
    quotes: [
      { text: "frete de março", artifactId: sheet.id },
      { text: "outra", artifactId: other.id },
    ],
  });
  expect(sent.meta.quotes).toEqual([
    { text: "frete de março", line: 0, source: { kind: "file", artifactId: sheet.id, title: "Custos" } },
  ]);
});

test("a source that doesn't hold the passage, another channel's or a deleted message is left out", async () => {
  f = await setup();
  const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "other" });
  const elsewhere = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, other.id, {
    body: "em outro canal",
  });
  const here = await post("o login caiu às 9h");
  const gone = await post("vai sumir");
  await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, gone.id));
  const sent = await post("> x\n\nok", {
    quotes: [
      { text: "palavras que ele nunca disse", messageId: here.id },
      { text: "em outro canal", messageId: elsewhere.id },
      { text: "vai sumir", messageId: gone.id },
      { text: "o login caiu", messageId: crypto.randomUUID() },
    ],
  });
  expect(sent.meta.quotes).toBeUndefined();
});

test("the agent reads where each quoted passage came from, in order", () => {
  const line = quotesLine({
    quotes: [
      {
        text: "Rodar a migração de preços em produção na sexta de manhã, antes do anúncio e do e-mail",
        source: {
          kind: "message",
          messageId: "m1",
          threadId: null,
          author: { type: "agent", id: "a1" },
          authorName: "Atlas",
        },
      },
      { text: "o e-mail sai às 10h", source: { kind: "file", artifactId: "f1", title: "Plano 2.4" } },
    ],
  });
  expect(line).toStartWith('(quoted passages, in order: [1] "Rodar a migração de preços em produção na sexta de');
  expect(line).toContain("from Atlas's message (id m1)");
  expect(line).toContain('[2] "o e-mail sai às 10h" from the file "Plano 2.4" (artifact f1))');
  expect(quotesLine({})).toBe("");
});
