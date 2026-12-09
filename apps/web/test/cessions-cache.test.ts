import { expect, test } from "bun:test";
import { type Agent, keys, watchCessions } from "@agenteschat/client";
import { QueryClient } from "@tanstack/react-query";

/*
 * A personal agent gave a handle up (ADR 0283 §3): the conversations a person already loaded hold `plainMentions` from
 * before, so every cached page of messages, threads and search in the org reads again once the agents' list shows it.
 */

const agent = (id: string, ceded: string[] = []) => ({ id, handle: id, cededHandles: ceded }) as unknown as Agent;

test("a new ceded handle in the agents' list invalidates the org's cached conversations, and only then", async () => {
  const qc = new QueryClient();
  const cached = [
    keys.messages("o", "c1"),
    keys.thread("o", "c1", "root"),
    keys.olderPages("o", "c1"),
    keys.search("o", "dot", "all"),
  ];
  const other = [keys.messages("other", "c1"), keys.agentDetail("o", "a1")];
  for (const key of [...cached, ...other]) qc.setQueryData(key, { seeded: true });
  qc.setQueryData(keys.agents("o"), [agent("a1")]);
  const stop = watchCessions(qc, "o");
  const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated ?? false;
  // The same list again (a rename, a look): nothing reads again.
  qc.setQueryData(keys.agents("o"), [agent("a1"), agent("a2")]);
  for (const key of [...cached, ...other]) expect(stale(key)).toBe(false);
  // Bruno's Dot gave @dot up: the org's conversations read again, nothing else.
  qc.setQueryData(keys.agents("o"), [agent("a1", ["dot"]), agent("a2")]);
  await Promise.resolve();
  for (const key of cached) expect({ key, stale: stale(key) }).toEqual({ key, stale: true });
  for (const key of other) expect({ key, stale: stale(key) }).toEqual({ key, stale: false });
  stop();
});
