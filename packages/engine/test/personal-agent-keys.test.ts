import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  createAgent,
  createPersonalKey,
  listCredentials,
  listPersonalKeys,
  makeDefaultCredential,
  personalKeyUsage,
  removePersonalKey,
  updateAgent,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

test("a personal key stays with its owner and pays only for their personal agent", async () => {
  const f = await setup({ reply: () => ({ chunks: ["Ready"] }) });
  fixture = f;
  const person = await addMember(f.db, f.org.id, "member", "Taylor");
  const other = await addMember(f.db, f.org.id, "member", "Morgan");
  const apiKey = "test-personal-credential";
  const key = await createPersonalKey(f.db, f.keyWrapper, person.id, f.org.id, {
    provider: "anthropic",
    apiKey,
    label: "Taylor's private key",
  });
  expect((await listPersonalKeys(f.db, person.id, f.org.id)).map((row) => row.id)).toEqual([key.id]);
  expect(await listPersonalKeys(f.db, f.owner.id, f.org.id)).toEqual([]);
  expect((await listCredentials(f.db, f.owner.id, f.org.id)).map((row) => row.id)).not.toContain(key.id);
  await expect(makeDefaultCredential(f.db, f.owner.id, f.org.id, key.id)).rejects.toThrow("not found");
  await expect(updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: key.id })).rejects.toThrow();
  const model = { model: "claude-sonnet-5-5" };
  await expect(
    createAgent(
      f.db,
      other.id,
      f.org.id,
      {
        name: "Other agent",
        handle: "other-agent",
        scope: "personal",
        credentialId: key.id,
      },
      model,
    ),
  ).rejects.toMatchObject({ code: "personal_agent.workspace_key" });
  const agent = await createAgent(
    f.db,
    person.id,
    f.org.id,
    {
      name: "Robin",
      handle: "robin",
      scope: "personal",
      credentialId: key.id,
    },
    model,
  );
  const stream = (agentId: string) =>
    f.gateway.stream({
      orgId: f.org.id,
      agentId,
      system: "",
      messages: [],
      maxTokens: 20,
      onDelta: () => {},
    });
  await stream(agent.id);
  expect(f.provider.calls[0]?.apiKey).toBe(apiKey);
  const charges = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.credentialId, key.id));
  expect(charges).toMatchObject([{ billedTo: "person", personId: person.id, agentId: agent.id }]);
  const later = new Date(Date.now() + 1000);
  expect(await personalKeyUsage(f.db, person.id, f.org.id, later)).toMatchObject({
    tokens: expect.any(Number),
    costNanoUsd: expect.any(Number),
  });
  expect(await personalKeyUsage(f.db, f.owner.id, f.org.id, later)).toEqual({ tokens: 0, costNanoUsd: 0 });
  await removePersonalKey(f.db, person.id, f.org.id, key.id);
  await expect(stream(agent.id)).rejects.toThrow("removed");
  expect(f.provider.calls).toHaveLength(1);
});

test("the workspace-key budget cuts off personal calls before a provider request", async () => {
  const f = await setup({ reply: () => ({ chunks: ["Ready"] }) });
  fixture = f;
  const agent = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Robin", handle: "robin", scope: "personal" },
    { model: "claude-sonnet-5-5" },
  );
  await f.db
    .insert(schema.organizationSettings)
    .values({
      orgId: f.org.id,
      personalAgents: { workspaceKey: true, monthlyBudgetNanoUsd: 0 },
    })
    .onConflictDoUpdate({
      target: schema.organizationSettings.orgId,
      set: { personalAgents: { workspaceKey: true, monthlyBudgetNanoUsd: 0 } },
    });
  await expect(
    f.gateway.stream({
      orgId: f.org.id,
      agentId: agent.id,
      system: "",
      messages: [],
      maxTokens: 20,
      onDelta: () => {},
    }),
  ).rejects.toMatchObject({ name: "PersonalBudgetError", personId: f.owner.id });
  expect(f.provider.calls).toHaveLength(0);
});
