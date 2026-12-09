import type { PubSub } from "@agenteschat/adapters";
import { type Database, type Executor, eq, rowsOf, schema, sql } from "@agenteschat/db";
import { EVERYONE_WORDS } from "@agenteschat/i18n/everyone";
import { recordAudit } from "../audit";
import { caches } from "../cache";

const { agents, organizationMembers } = schema;

/*
 * Handles in two namespaces (ADR 0283 §3). The shared one holds people's handles and the workspace's agents' current
 * and previous ones; each owner has their own, holding their personal agents' current and previous handles. The
 * database keeps each unique within itself (`agents_workspace_handle`, `agents_personal_handle`); what crosses them is
 * here, under the workspace's handle lock: a personal agent never takes a shared handle, and a shared one taken later
 * wins, the personal agent moving to the next free one in its owner's namespace (`cedePersonalHandles`).
 */

/**
 * Serializes the handle changes of one workspace that cross namespaces, until the transaction ends: a personal agent
 * checking the shared namespace, and a shared handle taken looking for personal agents to move.
 */
export async function lockHandles(db: Executor, orgId: string) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`handle:${orgId}`}, 0))`);
}

/**
 * The shared namespace: the workspace's agents' handles (archived and deleted ones too) and the ones they had, and
 * people's. Never a personal agent's (`exceptAgentId`: one agent's own, when it is the one renamed).
 */
export async function sharedHandles(db: Executor, orgId: string, exceptAgentId?: string): Promise<Set<string>> {
  const rows = rowsOf<{ handle: string }>(
    await db.execute(sql`select a.handle from ${agents} a
        where a.org_id = ${orgId}::uuid and a.scope = 'workspace' and a.id is distinct from ${exceptAgentId ?? null}::uuid
      union select u.h from ${agents} a cross join unnest(a.previous_handles) as u(h)
        where a.org_id = ${orgId}::uuid and a.scope = 'workspace' and a.id is distinct from ${exceptAgentId ?? null}::uuid
      union select om.handle from ${organizationMembers} om
        where om.org_id = ${orgId}::uuid and om.handle is not null`),
  );
  return new Set(rows.map((r) => r.handle));
}

/** One owner's namespace: their personal agents' current and previous handles, archived ones' too. */
export async function ownerHandles(
  db: Executor,
  orgId: string,
  ownerUserId: string,
  exceptAgentId?: string,
): Promise<Set<string>> {
  const rows = rowsOf<{ handle: string }>(
    await db.execute(sql`select a.handle from ${agents} a
        where a.org_id = ${orgId}::uuid and a.scope = 'personal' and a.owner_user_id = ${ownerUserId}
          and a.id is distinct from ${exceptAgentId ?? null}::uuid
      union select u.h from ${agents} a cross join unnest(a.previous_handles) as u(h)
        where a.org_id = ${orgId}::uuid and a.scope = 'personal' and a.owner_user_id = ${ownerUserId}
          and a.id is distinct from ${exceptAgentId ?? null}::uuid`),
  );
  return new Set(rows.map((r) => r.handle));
}

/**
 * What a personal agent can't take (ADR 0283 §3): the shared namespace, a language's everyone word (`@todos`), and
 * its owner's other personal handles, current or previous.
 */
export async function personalTakenHandles(
  db: Executor,
  orgId: string,
  ownerUserId: string,
  exceptAgentId?: string,
): Promise<Set<string>> {
  const [shared, own] = await Promise.all([
    sharedHandles(db, orgId),
    ownerHandles(db, orgId, ownerUserId, exceptAgentId),
  ]);
  return new Set([...shared, ...own, ...EVERYONE_WORDS]);
}

/** A personal agent that gave its handle to the shared namespace: who to tell, and what it is called now. */
export interface CededHandle {
  agentId: string;
  ownerUserId: string;
  name: string;
  from: string;
  to: string;
}

/**
 * A shared handle was just taken (a workspace agent created or renamed, an import, a person's handle, the right
 * hand): every live or archived personal agent whose current handle it is moves to the next free one in its owner's
 * namespace (`dot` → `dot-2`). A lost current handle or previous alias is kept for rendering stored mentions.
 * Record an `agent.handle_ceded` audit row when a current handle moves. Called inside the transaction that took the handle; the lock makes a personal agent
 * made meanwhile either see the shared one or be found here. The people making the shared handle learn nothing: the
 * owners are told afterwards (`tellCededHandles`).
 */
export async function cedePersonalHandles(db: Executor, orgId: string, handles: string[]): Promise<CededHandle[]> {
  const wanted = [...new Set(handles.filter(Boolean))];
  if (wanted.length === 0) return [];
  await lockHandles(db, orgId);
  const holders = rowsOf<{
    id: string;
    owner_user_id: string | null;
    name: string;
    handle: string;
    previous_handles: string[];
    ceded_handles: string[];
  }>(
    await db.execute(sql`select a.id, a.owner_user_id, a.name, a.handle, a.previous_handles, a.ceded_handles from ${agents} a
      where a.org_id = ${orgId}::uuid and a.scope = 'personal' and a.deleted_at is null
        and (a.handle = any(${`{${wanted.join(",")}}`}::text[]) or a.previous_handles && ${`{${wanted.join(",")}}`}::text[])
      order by a.created_at, a.id`),
  );
  const ceded: CededHandle[] = [];
  // Every handle a personal agent gives up here: the messages already written with it get it as plain text.
  const given = new Set<string>();
  for (const h of holders) {
    if (!h.owner_user_id) continue;
    const aliases = h.previous_handles.filter((handle) => wanted.includes(handle));
    let to = h.handle;
    if (wanted.includes(h.handle)) {
      const taken = await personalTakenHandles(db, orgId, h.owner_user_id, h.id);
      taken.add(h.handle);
      to = nextFreeHandle(h.handle, taken);
      aliases.push(h.handle);
    }
    for (const alias of aliases) given.add(alias);
    await db
      .update(agents)
      .set({
        handle: to,
        previousHandles: h.previous_handles.filter((handle) => !wanted.includes(handle)),
        cededHandles: [...new Set([...h.ceded_handles, ...aliases])],
        updatedAt: new Date(),
      })
      .where(eq(agents.id, h.id));
    if (to === h.handle) continue;
    await recordAudit(db, {
      orgId,
      actor: { type: "system", id: null },
      action: "agent.handle_ceded",
      target: { type: "agent", id: h.id },
      details: { from: h.handle, to },
    });
    ceded.push({ agentId: h.id, ownerUserId: h.owner_user_id, name: h.name, from: h.handle, to });
  }
  await markPlainMentions(db, orgId, [...given]);
  if (holders.length > 0) {
    caches.agents.delete(`${orgId}:old-handles`);
    caches.agents.delete(`${orgId}:team`);
    for (const h of holders) caches.agents.delete(`${orgId}:${h.id}`);
  }
  return ceded;
}

/** `base` with the first free number after a dash (`dot` → `dot-2`) in 32 characters, as `freeHandle` makes it. */
export function nextFreeHandle(base: string, taken: Set<string>) {
  for (let n = 2; ; n++) {
    const handle = `${base.slice(0, 31 - String(n).length).replace(/[-_]+$/, "")}-${n}`;
    if (!taken.has(handle)) return handle;
  }
}

/**
 * Tells each owner once that their personal agent moved (`personal_agent`, reason `handle_ceded`): "Your Dot is now
 * @dot-2: the workspace has an @dot". Best effort, after the transaction that moved it.
 */
export async function tellCededHandles(deps: { db: Database; pubsub?: PubSub }, orgId: string, ceded: CededHandle[]) {
  if (ceded.length === 0) return;
  const { notify } = await import("../notifications");
  for (const c of ceded) {
    await notify(deps, {
      orgId,
      userIds: [c.ownerUserId],
      kind: "personal_agent",
      groupKey: `personal_agent:${c.agentId}:handle:${c.to}`,
      source: { agentId: c.agentId, label: c.name },
      latest: {
        reason: "handle_ceded",
        title: c.to,
        detail: c.from,
        text: `Your ${c.name} is now @${c.to}: the workspace has an @${c.from}.`,
      },
    }).catch(() => null);
  }
}

/**
 * The messages already written with a handle a personal agent just gave up (ADR 0283 §3): each gets the handle in
 * `meta.plainMentions`, so an @ written before the shared namespace took it never names whoever holds it now (a person
 * who took it, or a workspace agent), and no reader learns when it changed hands. Run in the transaction that took the
 * handle: a message committed concurrently, right around it, may miss the mark (accepted).
 */
export async function markPlainMentions(db: Executor, orgId: string, handles: string[]) {
  const wanted = [...new Set(handles.map((h) => h.toLowerCase()).filter((h) => /^[a-z0-9][a-z0-9_-]*$/.test(h)))];
  if (wanted.length === 0) return;
  const list = `{${wanted.join(",")}}`;
  const any = `@(${wanted.join("|")})`;
  await db.execute(sql`update ${schema.messages} m set meta = jsonb_set(m.meta, '{plainMentions}',
      (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(m.meta->'plainMentions', '[]'::jsonb)) as x
        union select h from unnest(${list}::text[]) h
          where m.body ~* ('(^|[^a-z0-9_.-])@' || h || '($|[^a-z0-9_-])')
      ) u))
    where m.org_id = ${orgId}::uuid and m.body ~* ${any}
      and exists (select 1 from unnest(${list}::text[]) h
        where m.body ~* ('(^|[^a-z0-9_.-])@' || h || '($|[^a-z0-9_-])'))`);
}
