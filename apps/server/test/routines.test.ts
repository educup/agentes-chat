import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq, schema } from "@agenteschat/db";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["Feito."] }) });
});
afterEach(() => t.close());

test("routines API: parse, create, run now, history, pause", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  expect(await (await api("/routines/parse-schedule", { json: { phrase: "dias úteis às 9h" } })).json()).toMatchObject({
    ok: true,
    cron: "0 9 * * 1-5",
    description: "Every week, on weekdays, at 09:00 (UTC)",
    timezone: "UTC",
    rule: { freq: "weekly", byWeekday: ["MO", "TU", "WE", "TH", "FR"], times: ["09:00"] },
  });
  // A locale doesn't change it (descriptions are English).
  expect(
    await (await api("/routines/parse-schedule", { json: { phrase: "dias úteis às 9h", locale: "en" } })).json(),
  ).toMatchObject({ ok: true, description: "Every week, on weekdays, at 09:00 (UTC)" });
  const created = await api("/routines", {
    json: {
      agentId,
      prompt: "Resuma o dia",
      target: { type: "channel", channelId },
      trigger: { type: "schedule", phrase: "dias úteis às 9h" },
    },
  });
  expect(created.status).toBe(201);
  const routine = (await created.json()) as { id: string; active: boolean; nextRunAt: string };
  expect(routine.active).toBe(true);
  await api(`/routines/${routine.id}/run`, { json: {} });
  await t.drain();
  const runs = (await (await api(`/routines/${routine.id}/runs`)).json()) as { runs: { status: string }[] };
  // Background work that handed nothing off: silent (nothing posted in the channel).
  expect(runs.runs.map((r) => r.status)).toEqual(["silent"]);
  const paused = await api(`/routines/${routine.id}`, { method: "PATCH", json: { active: false } });
  expect(await paused.json()).toMatchObject({ active: false, nextRunAt: null });
});

test("webhooks: signature checked; a GitHub PR opened fires the routine listening to it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  await api("/routines", {
    json: {
      agentId,
      prompt: "Revise o PR novo.",
      target: { type: "channel", channelId },
      trigger: { type: "event", event: "github.pr_opened" },
    },
  });
  const hook = (await (await api("/webhooks", { json: { provider: "github" } })).json()) as {
    url: string;
    secret: string;
  };
  const path = new URL(hook.url).pathname;
  const payload = JSON.stringify({
    action: "opened",
    repository: { full_name: "acme/app" },
    pull_request: {
      number: 7,
      title: "Fix login",
      html_url: "https://github.com/acme/app/pull/7",
      head: { sha: "1a2b3c4d5e6f", ref: "fix-login", repo: { full_name: "acme/app" } },
    },
  });
  const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  const send = (signature: string) =>
    t.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": signature,
      },
      body: payload,
    });
  expect((await send(sign("wrong"))).status).toBe(401);
  const ok = await send(sign(hook.secret));
  expect(ok.status).toBe(202);
  expect(await ok.json()).toMatchObject({ event: "github.pr_opened", fired: 1 });
  await t.drain();
  // The event stays in the routine run (the context gives it to the model as outside data).
  const run = (await t.db.select().from(schema.routineRuns)).find((r) => r.event?.type === "github.pr_opened");
  expect(run?.event).toMatchObject({ summary: "PR #7 opened in acme/app: Fix login" });
  expect((await t.db.select().from(schema.messages)).some((m) => m.meta.routineBrief !== undefined)).toBe(true);
});

test("the schedule parsers need org membership even when a timezone is given", async () => {
  // A second account needs sign-up open (the first account closes it otherwise).
  await t.close();
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["Feito."] }) });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);

  // An authenticated user who is not a member of this org.
  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");

  // A supplied timezone used to skip the only path that checked membership.
  for (const path of ["parse-schedule", "parse-rule"]) {
    const res = await outsider(`/api/app/organizations/${orgId}/routines/${path}`, {
      json: { phrase: "weekdays at 9", timezone: "America/Sao_Paulo" },
    });
    expect(res.status).toBe(403);
  }

  // Not signed in at all.
  const anon = browser(t);
  const r = await anon(`/api/app/organizations/${orgId}/routines/parse-schedule`, {
    json: { phrase: "weekdays at 9", timezone: "America/Sao_Paulo" },
  });
  expect(r.status).toBe(401);
});

test("in-chat triggers (ADR 0284): last week's count, a routine on a channel's messages, a regular expression refused", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  await api(`/channels/${channelId}/messages`, { json: { body: "incidente no checkout" } });
  await api(`/channels/${channelId}/messages`, { json: { body: "almoço?" } });
  const preview = await api("/routines/chat-preview", {
    json: { agentId, event: "chat.message", chat: { channelIds: [channelId], contains: ["incidente"] } },
  });
  expect(await preview.json()).toEqual({ count: 1, scanned: 2, truncated: false });

  const refused = await api("/routines", {
    json: {
      agentId,
      prompt: "Abra uma tarefa.",
      target: { type: "dm" },
      trigger: { type: "event", event: "chat.message", chat: { channelIds: [channelId], regex: "(a+)+" } },
    },
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { code: "routine.chat_regex_unsafe" } });

  const created = await api("/routines", {
    json: {
      agentId,
      prompt: "Abra uma tarefa.",
      target: { type: "dm" },
      trigger: { type: "event", event: "chat.message", chat: { channelIds: [channelId], contains: ["incidente"] } },
    },
  });
  expect(created.status).toBe(201);
  const routine = (await created.json()) as { id: string; trigger: { chat?: { channelIds: string[] } } };
  expect(routine.trigger.chat?.channelIds).toEqual([channelId]);
  await api(`/channels/${channelId}/messages`, { json: { body: "outro incidente agora" } });
  await t.drain();
  const runs = (await (await api(`/routines/${routine.id}/runs`)).json()) as { runs: unknown[] };
  expect(runs.runs).toHaveLength(1);
});

test("legacy app-only chat filters stay readable but cannot be created, saved, or copied", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}/routines${path}`, init);
  const chat = { channelIds: [channelId], authors: "app" };
  const trigger = { type: "event", event: "chat.message", chat };
  const form = { agentId, prompt: "Review the incident.", target: { type: "dm" }, trigger };
  const create = await api("", { json: form });
  expect(create.status).toBe(400);
  expect(await create.json()).toMatchObject({ error: { code: "routine.chat_apps_excluded" } });

  const saved = await api("", { json: { ...form, trigger: { ...trigger, chat: { ...chat, authors: "person" } } } });
  expect(saved.status).toBe(201);
  const { id } = (await saved.json()) as { id: string };
  await t.db.update(schema.routines).set({ eventFilter: chat }).where(eq(schema.routines.id, id));

  const list = await api("");
  expect(await list.json()).toMatchObject({ routines: [{ id, trigger: { chat } }] });
  const patch = await api(`/${id}`, { method: "PATCH", json: { trigger } });
  expect(patch.status).toBe(400);
  expect(await patch.json()).toMatchObject({ error: { code: "routine.chat_apps_excluded" } });
  const copy = await api(`/${id}/duplicate`, { json: {} });
  expect(copy.status).toBe(400);
  expect(await copy.json()).toMatchObject({ error: { code: "routine.chat_apps_excluded" } });
});
