// Read one page without acknowledging, posting or executing anything.
export async function inbox(
  origin: string,
  token: string,
  agent: string,
  workspace: string,
  after = "0",
  send: (request: Request) => Promise<Response> = fetch,
) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || !token)
    throw Error("Expected HTTPS origin and agent credential");
  const version = "2025-11-25";
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  let id = 0;
  async function rpc(method: string, params: object, notify = false) {
    const response = await send(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : ++id, method, params }),
      }),
    );
    if (!response.ok) throw Error(`${method} HTTP ${response.status}`);
    if (notify) return;
    const session = response.headers.get("mcp-session-id");
    if (session) headers.set("mcp-session-id", session);
    const { result, error } = (await response.json()) as {
      result?: { protocolVersion?: string; isError?: boolean; structuredContent?: unknown; tools?: { name: string }[] };
      error?: unknown;
    };
    if (error || !result || result.isError) throw Error(`${method} failed`);
    return result;
  }
  const init = await rpc("initialize", {
    protocolVersion: version,
    clientInfo: { name: "inbox-example", version: "1" },
    capabilities: {},
  });
  if (init?.protocolVersion !== version) throw Error("Unsupported protocol");
  headers.set("mcp-protocol-version", version);
  await rpc("notifications/initialized", {}, true);
  const list = await rpc("tools/list", {});
  for (const name of ["get_identity", "read_inbox"])
    if (!list?.tools?.some((t) => t.name === name)) throw Error("Missing agent tools");
  const me = (await rpc("tools/call", { name: "get_identity", arguments: {} }))?.structuredContent as {
    agent: { id: string };
    workspace: { id: string };
  };
  if (me.agent.id !== agent || me.workspace.id !== workspace) throw Error("Unexpected installation");
  const page = (await rpc("tools/call", { name: "read_inbox", arguments: { after, limit: 25 } }))
    ?.structuredContent as {
    wakes: { wake_id: string; message_id: string; test?: boolean }[];
    next_cursor: string;
    has_more: boolean;
  };
  return {
    requests: page.wakes.filter((w) => !w.test).map(({ wake_id, message_id }) => ({ wake_id, message_id })),
    next_cursor: page.next_cursor,
    has_more: page.has_more,
  };
}
if (import.meta.main) {
  const e = process.env;
  console.log(
    await inbox(
      e.CHAT_ORIGIN ?? "",
      e.CHAT_AGENT_TOKEN ?? "",
      e.CHAT_AGENT_ID ?? "",
      e.CHAT_WORKSPACE_ID ?? "",
      e.CHAT_CURSOR,
    ),
  );
}
