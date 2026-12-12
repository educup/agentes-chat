import { expect, test } from "bun:test";
import { inbox } from "../../../docs/external-agents/examples/inbox";
import { browser, createTestServer, seedOrg, signUp } from "./harness";

test("public TypeScript example reads only the expected installation and resumes after a wake", async () => {
  const deliveries: { headers: Record<string, string>; body: string }[] = [];
  const server = await createTestServer({
    resolveHost: async () => ["93.184.215.14"],
    externalFetch: Object.assign(
      async (_input: unknown, init: RequestInit = {}) => {
        deliveries.push({ headers: Object.fromEntries(new Headers(init.headers).entries()), body: String(init.body) });
        return new Response("OK");
      },
      { preconnect: () => {} },
    ) as typeof fetch,
  });
  try {
    const app = browser(server);
    await signUp(app, "owner@example.com");
    const { orgId, channelId } = await seedOrg(app);
    const root = `/api/app/organizations/${orgId}`;
    const created = await app(`${root}/external-agents`, { json: { name: "Case assistant", handle: "casebot" } });
    expect(created.status).toBe(201);
    const {
      externalAgent: {
        agent: { id },
      },
      token,
    } = (await created.json()) as { externalAgent: { agent: { id: string } }; token: string };
    const channel = `${root}/channels/${channelId}`;
    await app(`${channel}/members`, { json: { agentId: id } });
    const configured = await app(`${root}/external-agents/${id}/webhook`, {
      method: "PUT",
      json: { webhookUrl: "https://bot.example.com/events", webhookAuth: "hmac" },
    });
    expect(configured.status).toBe(200);
    const { webhookSecret } = (await configured.json()) as { webhookSecret: string };
    const post = await app(`${channel}/messages`, { json: { body: "@casebot read the example" } });
    const message = (await post.json()) as { id: string };
    await server.drain();
    const read = (workspace: string, cursor?: string) =>
      inbox("https://chat.example.com", token, id, workspace, cursor, async (request) => server.app.request(request));
    await expect(read("another-workspace")).rejects.toThrow("Unexpected installation");
    const page = await read(orgId);
    expect(page.requests).toEqual([{ wake_id: expect.any(String), message_id: message.id }]);
    // A service switching from polling to a signed hook sees the same job through both transports.
    expect(deliveries).toHaveLength(1);
    const verified = Bun.spawnSync(
      [
        "python3",
        "-B",
        "-c",
        `
import json,sys
from delivery import verify
record=json.load(sys.stdin)
event=verify(record["body"].encode(),record["headers"],record["secret"])
print(event["wake"]["wake_id"])
`,
      ],
      {
        cwd: new URL("../../../docs/external-agents/examples/", import.meta.url).pathname,
        stdin: Buffer.from(JSON.stringify({ ...deliveries[0], secret: webhookSecret })),
      },
    );
    expect(verified.exitCode).toBe(0);
    expect(page.requests[0]?.wake_id).toBe(verified.stdout.toString().trim());
    expect((await read(orgId, page.next_cursor)).requests).toEqual([]);
  } finally {
    await server.close();
  }
});
