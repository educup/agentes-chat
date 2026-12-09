import { type Executor, rowsOf, schema, sql } from "@agenteschat/db";

/*
 * When each handle a personal agent gave up reached the workspace (ADR 0283 §3), by org: the source of a message's
 * `plainMentions`. Read from the `agent.handle_ceded` audit rows once per process and kept up to date as handles are
 * ceded here, as the engine's other per-process caches are. No time ever leaves the server: a message says only which
 * of its @s read as plain text.
 */

/** org → lower-case handle → when it was last ceded (epoch ms). */
const cessions = new Map<string, Map<string, number>>();
let loading: Promise<void> | null = null;

const keep = (orgId: string, handle: string, at: number) => {
  const byHandle = cessions.get(orgId) ?? new Map<string, number>();
  const h = handle.toLowerCase();
  byHandle.set(h, Math.max(byHandle.get(h) ?? 0, at));
  cessions.set(orgId, byHandle);
};

/** Loads every org's cessions once (the first call starts it; later ones wait for it). */
export function loadCessions(db: Executor): Promise<void> {
  loading ??= (async () => {
    const rows = rowsOf<{ org_id: string; handle: string; at: string | Date }>(
      await db.execute(sql`select org_id, details->>'from' as handle, max(created_at) as at from ${schema.auditLog}
        where action = 'agent.handle_ceded' and details ? 'from'
        group by org_id, details->>'from'`),
    );
    for (const r of rows) keep(r.org_id, r.handle, new Date(r.at).getTime());
  })().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** Notes handles just ceded in an org, at `at` (the transaction that took them). */
export function noteCessions(orgId: string, handles: readonly string[], at = new Date()) {
  for (const h of handles) keep(orgId, h, at.getTime());
}

/** Every `@handle` written in a body, lower case. */
const tokensOf = (body: string) =>
  [...body.matchAll(/(?:^|[^a-z0-9_.-])@([a-z0-9][a-z0-9_-]*)/gi)].map((m) => (m[1] ?? "").toLowerCase());

/**
 * The @s of a message written before a personal agent gave that handle up (`noteCessions`): they named the agent's
 * handle then, never whoever holds it now, so the apps render them as plain text unless the message stored whom it
 * named. Empty for most messages.
 */
export function plainMentionsFor(orgId: string, body: string, createdAt: Date): string[] {
  const byHandle = cessions.get(orgId);
  if (!byHandle || !body.includes("@")) return [];
  const at = createdAt.getTime();
  return [...new Set(tokensOf(body).filter((h) => (byHandle.get(h) ?? 0) > at))];
}
