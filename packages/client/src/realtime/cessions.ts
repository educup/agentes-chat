import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/keys";
import type { Agent } from "../api/types";

/** The handles personal agents gave up, as one string to compare (`cededHandles` of every agent listed). */
const cededSignature = (agents: readonly Pick<Agent, "id" | "cededHandles">[] | undefined) =>
  (agents ?? [])
    .flatMap((a) => (a.cededHandles ?? []).map((h) => `${a.id}:${h.toLowerCase()}`))
    .sort()
    .join(",");

/**
 * A personal agent gave a handle up (ADR 0283 §3): the agents' list shows it (`cededHandles`, refetched on
 * `agents.changed` or `org.members`), and the conversations already loaded hold `plainMentions` from before it. Every
 * cached page of messages, threads and search in the org reads again, open or not, so an old @ of that handle reads as
 * plain text at once. Returns the unsubscribe.
 */
export function watchCessions(qc: QueryClient, orgId: string): () => void {
  const key = keys.agents(orgId);
  let seen = cededSignature(qc.getQueryData<Agent[]>(key));
  let known = qc.getQueryData(key) !== undefined;
  return qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const q = event.query.queryKey;
    if (q.length !== key.length || q.some((part: unknown, i: number) => part !== key[i])) return;
    const now = cededSignature(event.query.state.data as Agent[] | undefined);
    const changed = known && now !== seen;
    seen = now;
    known = true;
    if (!changed) return;
    void qc.invalidateQueries({
      predicate: ({ queryKey: k }) =>
        k[0] === "org" &&
        k[1] === orgId &&
        ((k[2] === "channel" && (k.includes("messages") || k.includes("thread"))) ||
          k[2] === "older-pages" ||
          k[2] === "search"),
    });
  });
}
