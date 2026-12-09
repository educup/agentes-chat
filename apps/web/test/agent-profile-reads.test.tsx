import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import {
  type AgentProfileReads,
  type ApiClient,
  ApiProvider,
  keys,
  useAgentComputerRead,
  useAgentProfileReads,
} from "@agenteschat/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";

/*
 * The phone's agent profile reads through `useAgentProfileReads` (ADR 0283 §9): mounted, the requests it actually
 * makes, and the purge.
 */

afterEach(() => cleanup());

/** What a path answers when it isn't an empty object: a mailbox the agent may hold. */
const ANSWERS: Record<string, unknown> = {
  "mail.accounts": [{ id: "m1", address: "ana@acme.com", status: "connected", ownerUserId: null, agents: [] }],
};

/** Any call on the client is recorded by its path ("access.get") and answers `ANSWERS`' or an empty object. */
function recordingClient() {
  const calls: string[] = [];
  const args: Record<string, unknown[][]> = {};
  const at = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) => (typeof key === "string" && key !== "then" ? at([...path, key]) : undefined),
      apply: (_f, _this, given: unknown[]) => {
        calls.push(path.join("."));
        args[path.join(".")] = [...(args[path.join(".")] ?? []), given];
        return Promise.resolve(ANSWERS[path.join(".")] ?? {});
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
  // A mailbox comes back: the agent's access to it is asked for too.
  await waitFor(() => expect(calls.length).toBe(9));
  expect([...calls].sort()).toEqual([
    "access.get",
    "access.get",
    "agentForYou.get",
    "agents.performance",
    "browser.settings",
    "mail.accounts",
    "mail.agent",
    "memory.list",
    "sandbox.computer",
  ]);
  expect(args["mail.agent"]).toEqual([["o", "dot"]]);
  // Its own access, and the others tree apart: someone else's connections come only from `{ others: true }`.
  expect(args["access.get"]).toContainEqual(["o", "dot", { others: false }]);
  expect(args["access.get"]).toContainEqual(["o", "dot", { others: true }]);
  // The mailboxes the agent may hold, others' included.
  expect(args["mail.accounts"]).toEqual([["o", { others: true }]]);
});

test("its tool servers by their address: someone else's personal agent's cached computer is neither asked for nor shown", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Seeded by an earlier visit: its machine's name and tool servers.
  qc.setQueryData(keys.computer("o", "dot"), { target: { kind: "machine", name: "MacBook" }, ownMcp: { servers: [] } });
  const { client, calls } = recordingClient();
  const wrapper = ({ children }: { children?: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, createElement(ApiProvider, { client }, children));
  const { result } = renderHook(() => useAgentComputerRead("o", "dot", { computer: false, forget: true }), { wrapper });
  expect(result.current.data).toBeUndefined();
  expect(result.current.isLoading).toBe(false);
  await waitFor(() => expect(qc.getQueryData(keys.computer("o", "dot"))).toBeUndefined());
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toEqual([]);
});

test("its own tool servers: the computer is asked for and shown", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { client, calls } = recordingClient();
  const wrapper = ({ children }: { children?: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, createElement(ApiProvider, { client }, children));
  const { result } = renderHook(() => useAgentComputerRead("o", "dot", { computer: true, forget: false }), { wrapper });
  await waitFor(() => expect(result.current.data).toBeDefined());
  expect(calls).toEqual(["sandbox.computer"]);
});
