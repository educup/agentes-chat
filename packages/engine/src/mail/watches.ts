import type { MailAdapters } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, inArray, isNotNull, isNull, lt, or, schema } from "@agenteschat/db";
import { ValidationError } from "../errors";
import { isRightHandId } from "../right-hand";
import { hasScope } from "../tools/scopes";
import { composioUserId } from "./accounts";
import { normalizeAddressRule } from "./text";

const { mailWatches, mailAccounts, routines } = schema;

/** A routine's mail filter: from addresses or `@domains`, words in the subject, words anywhere. */
export interface MailFilter {
  from?: string[];
  subject?: string;
  text?: string;
}

export type MailWatchRow = typeof mailWatches.$inferSelect;

/** Normalised filter (lowercase rules, trimmed text); throws on an invalid sender rule. */
export function normalizeMailFilter(filter: MailFilter | undefined): MailFilter {
  const out: MailFilter = {};
  const from: string[] = [];
  for (const raw of filter?.from ?? []) {
    const rule = normalizeAddressRule(raw);
    if (!rule) throw new ValidationError(`"${raw}" is not an address or @domain`, "mail.invalid_rule", { value: raw });
    if (!from.includes(rule)) from.push(rule);
  }
  if (from.length > 50) throw new ValidationError("At most 50 senders", "mail.too_many_addresses");
  if (from.length > 0) out.from = from;
  const subject = filter?.subject?.trim().slice(0, 200);
  if (subject) out.subject = subject;
  const text = filter?.text?.trim().slice(0, 200);
  if (text) out.text = text;
  return out;
}

const quoted = (s: string) => `"${s.replace(/["\\]/g, " ").trim()}"`;

/**
 * The filter as a Gmail search, so unrelated mail never becomes a (billed)
 * Composio event: `from:(a@x.com OR @b.com) subject:"x" "words"`. Null = no filter.
 */
export function gmailQuery(filter: MailFilter): string | null {
  const parts: string[] = [];
  if (filter.from?.length) parts.push(`from:(${filter.from.join(" OR ")})`);
  if (filter.subject) parts.push(`subject:${quoted(filter.subject)}`);
  if (filter.text) parts.push(quoted(filter.text));
  return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * The mailbox a routine may watch: connected in the org, and readable by the routine's agent. The right hand answers
 * everyone and uses a mailbox only for who connected it (ADR 0137), so its routine watches only its creator's own.
 */
export async function checkWatchable(
  db: Database,
  orgId: string,
  agentId: string,
  accountId: string,
  creatorId: string | null,
) {
  const [account] = await db
    .select()
    .from(mailAccounts)
    .where(and(eq(mailAccounts.id, accountId), eq(mailAccounts.orgId, orgId), isNull(mailAccounts.revokedAt)));
  if (!account || account.status === "pending") {
    throw new ValidationError("Pick a connected mailbox", "routine.mail_account_not_found");
  }
  if (
    !(await hasScope(db, orgId, agentId, accountId, "mail:read")) ||
    !(await watchesFor(db, orgId, agentId, account, creatorId))
  ) {
    throw new ValidationError(
      "Let the agent read this mailbox before it can watch it",
      "routine.mail_agent_cannot_read",
    );
  }
  return account;
}

/** Whether a routine of `agentId` made by `creatorId` may be handed this mailbox's mail: the right hand's only its creator's own. */
export async function watchesFor(
  db: Executor,
  orgId: string,
  agentId: string,
  account: { createdByUserId: string | null },
  creatorId: string | null,
) {
  return !(await isRightHandId(db, orgId, agentId)) || (!!creatorId && account.createdByUserId === creatorId);
}

export async function watchesOf(db: Database, routineIds: string[]) {
  if (routineIds.length === 0) return new Map<string, MailWatchRow>();
  const rows = await db.select().from(mailWatches).where(inArray(mailWatches.routineId, routineIds));
  return new Map(rows.map((r) => [r.routineId, r]));
}

type SyncDeps = { db: Database; mail?: MailAdapters | null };

/**
 * The shape of the Composio trigger this server makes for a watch (`mail_watches.trigger_version`): 2 asks Composio
 * for the watched folder (a Gmail label, an Outlook folder). A watch whose trigger is older is made again
 * (`upgradeMailTriggers`), so a label watch made before stops subscribing to the inbox.
 */
export const MAIL_TRIGGER_VERSION = 2;

async function dropTrigger(deps: SyncDeps, watch: MailWatchRow) {
  if (watch.externalTriggerId) await deps.mail?.composio?.client.deleteTrigger(watch.externalTriggerId).catch(() => {});
}

/**
 * Refuses a watch on a folder the agent's mailbox policy leaves out (thirty-fifth round H1, thirty-seventh round M7):
 * checked before a routine is created or changed, so no routine is left without its watch, and again as the watch is
 * written.
 */
export async function checkWatchFolder(
  db: Database,
  orgId: string,
  agentId: string,
  accountId: string,
  folder: string,
) {
  const { agentMailPolicy } = await import("./policies");
  const policy = await agentMailPolicy(db, orgId, agentId, accountId);
  const watched = folder.trim() || "INBOX";
  if (policy.folders.length > 0 && !policy.folders.includes(watched))
    throw new ValidationError(
      `This agent may only read mail in the folders ${policy.folders.join(", ")}: watch one of them.`,
      "mail.folder_not_allowed",
    );
}

/**
 * Keeps a routine's watch in step with the routine: one row per email
 * routine; for Composio mailboxes a trigger exists only while the routine is
 * active (paused routines cost nothing), recreated when the mailbox or the
 * filter changes. IMAP watches restart from "now" when the folder changes.
 * `watch` null = the routine no longer watches mail.
 */
export async function syncMailWatch(
  deps: SyncDeps,
  routine: { id: string; orgId: string; active: boolean; deletedAt?: Date | null },
  watch: { accountId: string; folder: string; filter: MailFilter } | null,
) {
  const [current] = await deps.db.select().from(mailWatches).where(eq(mailWatches.routineId, routine.id));
  if (!watch || routine.deletedAt) {
    if (current) {
      await dropTrigger(deps, current);
      await deps.db.delete(mailWatches).where(eq(mailWatches.id, current.id));
    }
    return null;
  }
  const filter = normalizeMailFilter(watch.filter);
  const folder = watch.folder.trim() || "INBOX";
  // A folder the agent's mailbox policy leaves out is never watched (thirty-fifth round, H1: the one policy check).
  const [owner] = await deps.db
    .select({ agentId: schema.routines.agentId })
    .from(schema.routines)
    .where(eq(schema.routines.id, routine.id));
  if (owner) await checkWatchFolder(deps.db, routine.orgId, owner.agentId, watch.accountId, folder);
  const same =
    current &&
    current.accountId === watch.accountId &&
    current.folder === folder &&
    JSON.stringify(current.filter) === JSON.stringify(filter);
  const now = new Date();
  let row: MailWatchRow | undefined = current;
  if (!current) {
    [row] = await deps.db
      .insert(mailWatches)
      .values({ orgId: routine.orgId, routineId: routine.id, accountId: watch.accountId, folder, filter })
      .returning();
  } else if (!same) {
    await dropTrigger(deps, current);
    [row] = await deps.db
      .update(mailWatches)
      .set({
        accountId: watch.accountId,
        folder,
        filter,
        externalTriggerId: null,
        lastUid: null,
        uidValidity: null,
        status: "active",
        lastError: null,
        updatedAt: now,
      })
      .where(eq(mailWatches.id, current.id))
      .returning();
  }
  if (!row) throw new Error("mail watch upsert returned nothing");
  const [account] = await deps.db.select().from(mailAccounts).where(eq(mailAccounts.id, row.accountId));
  if (account?.via !== "composio") return row;
  const client = deps.mail?.composio?.client;
  if (!routine.active) {
    if (row.externalTriggerId) {
      await dropTrigger(deps, row);
      [row] = await deps.db
        .update(mailWatches)
        .set({ externalTriggerId: null, updatedAt: now })
        .where(eq(mailWatches.id, row.id))
        .returning();
    }
    return row ?? null;
  }
  if (row.externalTriggerId && row.triggerVersion >= MAIL_TRIGGER_VERSION) return row;
  // A trigger an older server made keeps working until its replacement exists: made first, then swapped, so a
  // failure leaves the watch as it was for the next try (`upgradeMailTriggers`). `ingestMail` checks every delivery's
  // folder itself, so the older trigger's wider subscription hands the routine nothing it shouldn't get meanwhile.
  const older = row.externalTriggerId ? row : null;
  if (!client || !account.externalAccountId || account.status !== "active") {
    if (older) return row;
    [row] = await deps.db
      .update(mailWatches)
      .set({ status: "needs_reconnect", lastError: "account_unavailable", updatedAt: now })
      .where(eq(mailWatches.id, row.id))
      .returning();
    return row ?? null;
  }
  const watchId = row.id;
  try {
    const toolkit = account.provider === "outlook" ? "outlook" : "gmail";
    const { triggerId } = await client.createMailTrigger({
      toolkit,
      connectedAccountId: account.externalAccountId,
      userId: composioUserId(account.orgId),
      folder: row.folder,
      // Outlook has no search language here: its mail is filtered on our side.
      query: toolkit === "gmail" ? gmailQuery(filter) : null,
    });
    [row] = await deps.db
      .update(mailWatches)
      .set({
        externalTriggerId: triggerId,
        triggerVersion: MAIL_TRIGGER_VERSION,
        status: "active",
        lastError: null,
        updatedAt: now,
      })
      .where(eq(mailWatches.id, watchId))
      .returning();
    if (older) await dropTrigger(deps, older);
  } catch (error) {
    [row] = await deps.db
      .update(mailWatches)
      .set({
        // The older trigger still delivers: the watch stays active on it.
        ...(older ? {} : { status: "error" }),
        lastError: String(error).slice(0, 300),
        updatedAt: now,
      })
      .where(eq(mailWatches.id, watchId))
      .returning();
  }
  return row ?? null;
}

/**
 * A Composio mailbox that works again (reconnected, or back at Composio):
 * the routines watching it stop asking for a reconnect, and the active ones
 * get a trigger again, on the account the mailbox has now.
 */
export async function restartMailWatches(deps: SyncDeps, accountId: string) {
  const rows = await deps.db
    .select({ watch: mailWatches, routine: routines })
    .from(mailWatches)
    .innerJoin(routines, eq(routines.id, mailWatches.routineId))
    .where(eq(mailWatches.accountId, accountId));
  for (const { watch, routine } of rows) {
    await dropTrigger(deps, watch);
    await deps.db
      .update(mailWatches)
      .set({ externalTriggerId: null, status: "active", lastError: null, updatedAt: new Date() })
      .where(eq(mailWatches.id, watch.id));
    await syncMailWatchKept(deps, routine, { accountId, folder: watch.folder, filter: watch.filter });
  }
}

/**
 * `syncMailWatch` for a watch that stays as it is (a reconnect, an edit that leaves its trigger, a pause, a copy): a
 * folder its agent's mailbox policy left out since (`mail.folder_not_allowed`) is that watch's error, kept on its row
 * with no trigger, never a refusal thrown after the routine was written nor the end of the others' restart
 * (thirty-ninth round). A watch started or changed is refused before anything is written (`checkWatchFolder`).
 */
export async function syncMailWatchKept(
  deps: SyncDeps,
  routine: { id: string; orgId: string; active: boolean; deletedAt?: Date | null },
  watch: { accountId: string; folder: string; filter: MailFilter },
) {
  try {
    return await syncMailWatch(deps, routine, watch);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "mail.folder_not_allowed") throw error;
    const [current] = await deps.db.select().from(mailWatches).where(eq(mailWatches.routineId, routine.id));
    const failed = {
      status: "error",
      lastError: "mail.folder_not_allowed",
      externalTriggerId: null,
      updatedAt: new Date(),
    };
    if (current) await dropTrigger(deps, current);
    const [row] = current
      ? await deps.db.update(mailWatches).set(failed).where(eq(mailWatches.id, current.id)).returning()
      : await deps.db
          .insert(mailWatches)
          .values({
            orgId: routine.orgId,
            routineId: routine.id,
            accountId: watch.accountId,
            folder: watch.folder.trim() || "INBOX",
            filter: normalizeMailFilter(watch.filter),
            ...failed,
          })
          .returning();
    return row ?? null;
  }
}

/**
 * Worker tick: watches whose Composio trigger an older server made (`MAIL_TRIGGER_VERSION`) get one of the current
 * shape, a few at a time; so do active routines' Composio watches left with no trigger by a failed try (`error`), an
 * earlier upgrade's included. Returns how many got one.
 */
export async function upgradeMailTriggers(deps: SyncDeps, limit = 50) {
  if (!deps.mail?.composio) return 0;
  const rows = await deps.db
    .select({ watch: mailWatches, routine: routines })
    .from(mailWatches)
    .innerJoin(routines, eq(routines.id, mailWatches.routineId))
    .innerJoin(mailAccounts, eq(mailAccounts.id, mailWatches.accountId))
    .where(
      and(
        lt(mailWatches.triggerVersion, MAIL_TRIGGER_VERSION),
        eq(mailAccounts.via, "composio"),
        isNull(mailAccounts.revokedAt),
        or(
          isNotNull(mailWatches.externalTriggerId),
          and(eq(mailWatches.status, "error"), eq(routines.active, true), isNull(routines.deletedAt)),
        ),
      ),
    )
    .orderBy(mailWatches.updatedAt)
    .limit(limit);
  let upgraded = 0;
  for (const { watch, routine } of rows) {
    const row = await syncMailWatch(deps, routine, {
      accountId: watch.accountId,
      folder: watch.folder,
      filter: watch.filter,
    }).catch(() => null);
    if (row?.triggerVersion === MAIL_TRIGGER_VERSION && row.externalTriggerId) upgraded++;
  }
  return upgraded;
}

/** IMAP: a resumed routine starts again from "now" (no burst of everything that arrived while paused). */
export async function resetMailWatchState(db: Database, routineId: string) {
  await db
    .update(mailWatches)
    .set({ lastUid: null, uidValidity: null, updatedAt: new Date() })
    .where(eq(mailWatches.routineId, routineId));
}
