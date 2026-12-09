import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { type AgentProfileReads, type ApiClient, ApiProvider, keys, useAgentProfileReads } from "@agenteschat/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";

/*
 * The phone's agent profile reads through `useAgentProfileReads` (ADR 0283 §9): mounted, the requests it actually
 * makes, and the purge.
 */

afterEach(() => cleanup());

/** Any call on the client is recorded by its path ("access.get") and answers an empty object. */
function recordingClient() {
  const calls: string[] = [];
  const args: Record<string, unknown[][]> = {};
  const at = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) => (typeof key === "string" && key !== "then" ? at([...path, key]) : undefined),
      apply: (_f, _this, given: unknown[]) => {
        calls.push(path.join("."));
        args[path.join(".")] = [...(args[path.join(".")] ?? []), given];
        return Promise.resolve({});
      },
    });
  return { client: at([]) as ApiClient, calls, args };
}

const mount = (reads: AgentProfileReads, seed?: (qc: QueryClient) => void) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(qc);
  const { client, calls, args } = recordingClient();
  const wrapper = ({ children }: { children?: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, createElement(ApiProvider, { client }, children));
  renderHook(() => useAgentProfileReads("o", "dot", reads), { wrapper });
  return { qc, calls, args };
};

const NOTHING: AgentProfileReads = {
  access: false,
  othersAccess: false,
  browser: false,
  forYou: false,
  aboutMe: false,
  computer: false,
  performance: false,
  mailboxes: false,
  forget: true,
};

test("someone else's personal agent: no private request at all, and what was prefetched is dropped", async () => {
  const kept = [
    keys.agentAccess("o", "dot"),
    keys.agentBrowser("o", "dot"),
    keys.agentForYou("o", "dot"),
    keys.computer("o", "dot"),
    keys.agentPerformance("o", "dot"),
    keys.agentMail("o", "dot"),
  ];
  const { qc, calls } = mount(NOTHING, (qc) => {
    for (const key of [...kept, keys.memoryAboutMe("o", "dot"), [...keys.agentAccess("o", "dot"), "others"]])
      qc.setQueryData(key, { seeded: true });
  });
  await waitFor(() => expect(qc.getQueryData(keys.agentAccess("o", "dot"))).toBeUndefined());
  for (const key of [...kept, keys.memoryAboutMe("o", "dot"), [...keys.agentAccess("o", "dot"), "others"]])
    expect(qc.getQueryData(key)).toBeUndefined();
  // A moment for any query that would start.
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toEqual([]);
});

test("its owner's profile asks for each of them", async () => {
  const { calls, args } = mount({
    access: true,
    othersAccess: true,
    browser: true,
    forYou: true,
    aboutMe: true,
    computer: true,
    performance: true,
    mailboxes: true,
    forget: false,
  });
  // The mail accounts answer an empty object here (no list): the agent's mailboxes then aren't asked for.
  await waitFor(() => expect(calls.length).toBe(8));
  expect([...calls].sort()).toEqual([
    "access.get",
    "access.get",
    "agentForYou.get",
    "agents.performance",
    "browser.settings",
    "mail.accounts",
    "memory.list",
    "sandbox.computer",
  ]);
  // Its own access, and the others tree apart: someone else's connections come only from `{ others: true }`.
  expect(args["access.get"]).toContainEqual(["o", "dot", { others: false }]);
  expect(args["access.get"]).toContainEqual(["o", "dot", { others: true }]);
  // The mailboxes the agent may hold, others' included.
  expect(args["mail.accounts"]).toEqual([["o", { others: true }]]);
});
