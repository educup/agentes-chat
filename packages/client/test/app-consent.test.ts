import { describe, expect, test } from "bun:test";
import { createHttpApi } from "../src/index";

/** The consent page's answer (ADR 0119), and as an external agent (ADR 0281). */

function fakeFetch() {
  const calls: { url: string; body: unknown }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ redirectTo: "https://app.example.com/cb?code=x" }), { status: 200 });
  };
  return { fetch, calls };
}

describe("apps.decide", () => {
  test("as the person: the consent's own route, never naming an agent", async () => {
    const { fetch, calls } = fakeFetch();
    const api = createHttpApi({ fetch });
    await api.apps.decide("r1", { decision: "allow", orgId: "o1", access: "write" });
    expect(calls).toEqual([
      { url: "/api/app/authorize/r1", body: { decision: "allow", orgId: "o1", access: "write" } },
    ]);
  });

  test("as an external agent: its own route, which a server without external agents doesn't have", async () => {
    const { fetch, calls } = fakeFetch();
    const api = createHttpApi({ fetch });
    await api.apps.decide("r1", { decision: "allow", orgId: "o1", access: "write", agentId: "a1" });
    expect(calls).toEqual([
      { url: "/api/app/authorize/r1/agent", body: { orgId: "o1", agentId: "a1", access: "write" } },
    ]);
  });
});
