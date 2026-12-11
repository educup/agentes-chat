import {
  COMPOSIO_MAIL_TRIGGERS,
  type ComposioMailToolkit,
  MailAuthError,
  type MailPoller,
  type MailSummary,
} from "@agenteschat/adapters";
import { and, type Database, eq, inArray, isNull, lt, or, schema, sql } from "@agenteschat/db";
import { countComposio } from "../connector-usage";
import { markComposioAccountBroken } from "../connectors/composio";
import { NotFoundError } from "../errors";
import { cutText } from "../format";
import { type EventMerge, holdForNextRun, queueEventRun, type RoutineEventPayload } from "../routine-events";
import { hasScope } from "../tools/scopes";
import { neutralizeUntrusted } from "../untrusted";
import {
  accountRef,
  applyComposioStateFor,
  type MailDeps,
  mailSlugs,
  markNeedsReconnect,
  orgMailAccounts,
} from "./accounts";
import { agentMailPolicy, mailPolicyRefusal } from "./policies";
import { formatAddress, matchesAddressRules, oneLine } from "./text";
import { checkWatchFolder, type MailFilter, watchesFor } from "./watches";

const { mailWatches, mailSeen, mailAccounts, routines, routineRuns } = schema;

/** At most this many messages go into one routine run; the rest are only counted. */
export const MAX_MESSAGES_PER_RUN = 20;
/** The event summary a run shows the agent is cut at 2000 characters: keep under it. */
const SUMMARY_BUDGET = 1900;

/** Whether a message passes a watch's filter (applied here too: Outlook can't filter at the source). */
export function matchesMailFilter(filter: MailFilter, m: MailSummary) {
  if (filter.from?.length && (!m.from || !matchesAddressRules(filter.from, m.from.address))) return false;
  const lower = (s: string) => s.toLowerCase();
  if (filter.subject && !lower(m.subject).includes(lower(filter.subject))) return false;
  if (filter.text && !`${lower(m.subject)} ${lower(m.snippet)}`.includes(lower(filter.text))) return false;
  return true;
}

/** What a watch's filter reads of a message, kept apart from what the prompt shows (thirty-third round, low). */
interface MailMatch {
  /** The sender's address as it came, lower-cased: never reparsed from the display line. */
  address: string | null;
  subject: string;
  snippet: string;
}

const MATCH_CHARS = { subject: 1000, snippet: 2000 };

/** What the filter reads of `m`, as it came. */
const matchOf = (m: MailSummary): MailMatch => ({
  address: m.from?.address ? m.from.address.trim().toLowerCase() : null,
  subject: (m.subject ?? "").slice(0, MATCH_CHARS.subject),
  snippet: (m.snippet ?? "").slice(0, MATCH_CHARS.snippet),
});

/**
 * Whether a queued message still matches the watch's filter now (thirty-first round, low): a watch narrowed since
 * never hands on what only its old filter matched. By what the filter read as it came (`match`, thirty-third round);
 * a message queued before that by its display fields.
 */
export function queuedMatchesFilter(
  filter: MailFilter,
  m: { from?: unknown; subject?: unknown; snippet?: unknown; match?: unknown },
) {
  const kept = m.match as Partial<MailMatch> | undefined;
  if (kept && typeof kept === "object" && typeof kept.subject === "string" && typeof kept.snippet === "string")
    return matchesMailFilter(filter, {
      from: kept.address ? { address: kept.address, name: "" } : null,
      subject: kept.subject,
      snippet: kept.snippet,
    } as unknown as MailSummary);
  const from = typeof m.from === "string" ? m.from : "";
  const address = (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
  return matchesMailFilter(filter, {
    from: address ? { address, name: "" } : null,
    subject: typeof m.subject === "string" ? m.subject : "",
    snippet: typeof m.snippet === "string" ? m.snippet : "",
  } as unknown as MailSummary);
}

interface QueuedMail {
  /** The mailbox it came from: kept with it, so a batch that outlives a change of mailbox keeps each one's. */
  accountId?: string;
  /** The folder it was read in (twenty-second round): a watch moved to another folder keeps it out. */
  folder?: string;
  id: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
  /** What the watch's filter read as it came (thirty-third round): the merge and the prompt recheck it by this. */
  match?: MailMatch;
}

/** The event summary: who, what, when, a short snippet, per message; marker-free, one line each. */
function mailSummary(address: string, folder: string, readTool: string, messages: QueuedMail[], extra: number) {
  const head = `${messages.length + extra} new email${messages.length + extra === 1 ? "" : "s"} in ${address} (${folder}). Read one with ${readTool} and its id.`;
  const room = Math.max(0, Math.floor((SUMMARY_BUDGET - head.length) / Math.max(1, messages.length)));
  const lines = messages.map((m) => {
    const base = `- ${m.date} · ${m.from} · "${m.subject}" · id ${m.id}`;
    const snippetRoom = room - base.length - 3;
    // A list without text: no snippet, no dangling separator.
    const snippet = snippetRoom > 20 ? oneLine(m.snippet, snippetRoom) : "";
    return snippet ? `${base} · ${snippet}` : cutText(base, Math.max(40, room));
  });
  const more = extra > 0 ? [`(and ${extra} more not listed)`] : [];
  return neutralizeUntrusted([head, ...lines, ...more].join("\n"));
}

/**
 * New mail for a watch (a Composio webhook or an IMAP poll): filtered here
 * (the watch's filter and what the routine's agent may read), deduplicated
 * by message id (`mail_seen`), and merged into ONE routine run: a run still
 * queued for this routine takes the new messages instead of a second run.
 * The run's context carries the summary inside the outside-content envelope.
 */
export async function ingestMail(
  deps: { db: Database; now?: () => Date },
  watchId: string,
  messages: MailSummary[],
  /**
   * The mailbox and folder these messages were read from (twenty-first round): a watch moved to another since keeps
   * them out, as read for the watch it no longer is.
   */
  from?: { accountId: string; folder: string },
): Promise<{ added: number; fired: boolean }> {
  const { db } = deps;
  const [watch] = await db.select().from(mailWatches).where(eq(mailWatches.id, watchId));
  if (!watch) return { added: 0, fired: false };
  if (from && (from.accountId !== watch.accountId || from.folder !== watch.folder)) return { added: 0, fired: false };
  const [routine] = await db.select().from(routines).where(eq(routines.id, watch.routineId));
  if (!routine?.active || routine.deletedAt) return { added: 0, fired: false };
  const [account] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, watch.accountId));
  if (!account || account.revokedAt) return { added: 0, fired: false };
  // The watch outlives the agent's access (taken by the mailbox's owner, or dropped as its audience widened).
  if (!(await hasScope(db, routine.orgId, routine.agentId, account.id, "mail:read"))) return { added: 0, fired: false };
  // The right hand's watch outlives its creator too (the routine taken over): another person never gets this mail.
  if (!(await watchesFor(db, routine.orgId, routine.agentId, account, routine.createdByUserId)))
    return { added: 0, fired: false };
  const policy = await agentMailPolicy(db, routine.orgId, routine.agentId, account.id);
  const now = deps.now?.() ?? new Date();
  // Never hand the agent a message it couldn't read itself: the one mailbox policy check (thirty-fifth round, H1), the
  // watch's folder included.
  const wanted = messages.filter(
    (m) =>
      matchesMailFilter(watch.filter, m) &&
      mailPolicyRefusal(policy, { folder: watch.folder, address: m.from?.address ?? null, date: m.date }, now) === null,
  );
  if (wanted.length === 0) return { added: 0, fired: false };
  const fresh = await db
    .insert(mailSeen)
    .values(wanted.map((m) => ({ orgId: watch.orgId, watchId: watch.id, messageKey: m.id })))
    .onConflictDoNothing()
    .returning({ key: mailSeen.messageKey });
  const freshKeys = new Set(fresh.map((r) => r.key));
  const added = wanted
    .filter((m) => freshKeys.has(m.id))
    .map(
      (m): QueuedMail => ({
        accountId: account.id,
        folder: watch.folder,
        id: oneLine(m.id, 200),
        from: oneLine(formatAddress(m.from), 120),
        subject: oneLine(m.subject, 150),
        date: m.date,
        snippet: oneLine(m.snippet, 200),
        match: matchOf(m),
      }),
    );
  if (added.length === 0) return { added: 0, fired: false };
  const merge = await mailMerge(db, routine.orgId, account, watch.folder, watch.filter);
  // Bursts become one run (§6.3, §6.8): the new messages join the run still queued with its job alive,
  // or the run waiting to start (gathered while another works, or emails held from a run that didn't finish).
  const { outcome } = await queueEventRun({ db }, routine, {
    event: merge(
      { type: "email.received", accountId: account.id, watchId: watch.id, messages: [], extra: 0, summary: "" },
      { messages: added },
    ) as RoutineEventPayload,
    merge,
    at: now,
  });
  return { added: added.length, fired: outcome === "queued" };
}

/** How new messages join a mail run's event: one list (the first `MAX_MESSAGES_PER_RUN`, the rest counted). */
async function mailMerge(
  db: Database,
  orgId: string,
  account: { id: string; address: string },
  folder: string,
  filter: MailFilter,
): Promise<EventMerge> {
  const slugs = mailSlugs((await orgMailAccounts(db, orgId)).filter((a) => a.address));
  const readTool = `mail_${slugs.get(account.id) ?? "mailbox"}_read`;
  return (current, incoming) => {
    // Each list by its messages' own mailbox and folder, before the cap (ADR 0283 §13, twenty-fourth round): one the
    // watch no longer reads there (the run waiting kept it from before a move, or it came without its folder) would
    // take the place of mail the run may read, then be dropped as the run reads its event.
    const listed = (e: Record<string, unknown>) =>
      (Array.isArray(e.messages) ? (e.messages as QueuedMail[]) : []).filter(
        (m) => (m.accountId ?? e.accountId) === account.id && m.folder === folder && queuedMatchesFilter(filter, m),
      );
    const counted = (e: Record<string, unknown>) => (typeof e.extra === "number" ? e.extra : 0);
    const all = [...listed(current), ...listed(incoming)];
    const kept = all.slice(0, MAX_MESSAGES_PER_RUN);
    const extra = counted(current) + counted(incoming) + all.length - kept.length;
    return {
      ...current,
      messages: kept,
      extra,
      summary: mailSummary(account.address, folder, readTool, kept, extra),
    };
  };
}

/**
 * An email run that failed, was stopped or never ran (§6.8): its messages are released to the next
 * run (they join the run waiting to start, or wait for the next email), so none is lost.
 */
export async function releaseRoutineEmails(deps: { db: Database }, routineRunId: string): Promise<boolean> {
  const { db } = deps;
  const [run] = await db.select().from(routineRuns).where(eq(routineRuns.id, routineRunId));
  const event = (run?.event ?? null) as { type?: unknown; watchId?: unknown; messages?: unknown } | null;
  if (!run || event?.type !== "email.received" || !Array.isArray(event.messages) || event.messages.length === 0)
    return false;
  const [routine] = await db.select().from(routines).where(eq(routines.id, run.routineId));
  if (!routine || routine.deletedAt) return false;
  const [watch] = await db
    .select()
    .from(mailWatches)
    .where(eq(mailWatches.id, String(event.watchId ?? "")));
  if (!watch || watch.routineId !== routine.id) return false;
  const [account] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, watch.accountId));
  if (!account || account.revokedAt) return false;
  // Each message by its own mailbox and folder (twentieth to twenty-third rounds), before the batch's cap: only the mail
  // read in the mailbox and folder the watch still reads is handed on, whatever the batch's own mailbox said; one kept
  // without its folder can't be placed, and stays out.
  const batchAccount = (event as { accountId?: unknown }).accountId;
  const kept = (event.messages as { accountId?: unknown; folder?: unknown }[]).filter(
    (m) => (m.accountId ?? batchAccount) === watch.accountId && m.folder === watch.folder,
  );
  if (kept.length === 0) return false;
  const merge = await mailMerge(db, routine.orgId, account, watch.folder, watch.filter);
  const released = merge(
    { type: "email.received", accountId: account.id, watchId: watch.id, messages: [], extra: 0, summary: "" },
    { ...(run.event ?? {}), messages: kept },
  ) as RoutineEventPayload;
  await holdForNextRun({ db }, routine, released, merge);
  return true;
}

// ── Composio webhooks ───────────────────────────────────────────────────────

/**
 * `POST /api/webhooks/composio`: the signature is checked by the client
 * (throws `ComposioSignatureError`); then new mail goes to its watch, and an
 * expired account (a mailbox's or a connector's, ADR 0107) or a disabled
 * trigger asks a person to reconnect.
 */
export async function handleComposioWebhook(
  deps: Pick<MailDeps, "db" | "mail" | "now">,
  headers: Headers,
  rawBody: string,
): Promise<{ type: string; fired: number }> {
  const client = deps.mail?.composio?.client;
  if (!client) throw new NotFoundError("Composio is not configured");
  const event = client.verifyWebhook(headers, rawBody);
  const { db } = deps;
  if (event.type === "mail.received") {
    const [watch] = await db.select().from(mailWatches).where(eq(mailWatches.externalTriggerId, event.triggerId));
    if (!watch) return { type: event.type, fired: 0 };
    const [account] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, watch.accountId));
    // The trigger belongs to the account it was created on; anything else is ignored.
    if (!account || account.externalAccountId !== event.connectedAccountId) return { type: event.type, fired: 0 };
    // Composio bills every delivery, a repeated one too (ADR 0103).
    const trigger = COMPOSIO_MAIL_TRIGGERS[account.provider as ComposioMailToolkit];
    if (trigger)
      await countComposio(db, { orgId: account.orgId, toolkit: account.provider, action: trigger, events: 1 });
    const r = await ingestMail(deps, watch.id, [event.message], { accountId: account.id, folder: watch.folder });
    return { type: event.type, fired: r.fired ? 1 : 0 };
  }
  if (event.type === "account.expired") {
    const rows = await db
      .select({ id: mailAccounts.id })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.externalAccountId, event.connectedAccountId), isNull(mailAccounts.revokedAt)));
    for (const r of rows) await markNeedsReconnect(db, r.id, "composio_expired");
    await markComposioAccountBroken(db, event.connectedAccountId, "composio_expired");
    return { type: event.type, fired: 0 };
  }
  if (event.type === "trigger.disabled") {
    await db
      .update(mailWatches)
      .set({ status: "needs_reconnect", lastError: "trigger_disabled", updatedAt: new Date() })
      .where(eq(mailWatches.externalTriggerId, event.triggerId));
    return { type: event.type, fired: 0 };
  }
  return { type: event.type, fired: 0 };
}

// ── Polling (IMAP) ─────────────────────────────────────────────

/** A watch that failed (not the password) waits this many intervals before the next try. */
const ERROR_BACKOFF_INTERVALS = 5;

/**
 * Worker tick: checks the folders watched by active routines on IMAP mailboxes whose last
 * check is older than `intervalMs` (failed ones back off). Watches are claimed with `FOR UPDATE SKIP LOCKED` and stamped before the
 * network call, so replicas never poll the same folder twice. A first check starts from now; a changed IMAP
 * `UIDVALIDITY` starts over from now too (the poller says so).
 */
export async function pollMailWatches(
  deps: MailDeps,
  options: { intervalMs: number; concurrency?: number; limit?: number } = { intervalMs: 300_000 },
): Promise<{ checked: number; fired: number; failed: number }> {
  const pollers: Record<string, MailPoller | undefined> = {
    imap: deps.mail?.imap?.poller,
  };
  const vias = Object.keys(pollers).filter((via) => pollers[via]);
  if (vias.length === 0) return { checked: 0, fired: 0, failed: 0 };
  const now = deps.now?.() ?? new Date();
  const dueBefore = new Date(now.getTime() - options.intervalMs);
  const errorBefore = new Date(now.getTime() - options.intervalMs * ERROR_BACKOFF_INTERVALS);
  const claimed = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .select({ watch: mailWatches, agentId: routines.agentId })
      .from(mailWatches)
      .innerJoin(mailAccounts, eq(mailAccounts.id, mailWatches.accountId))
      .innerJoin(routines, eq(routines.id, mailWatches.routineId))
      .where(
        and(
          inArray(mailAccounts.via, vias),
          eq(mailAccounts.status, "active"),
          isNull(mailAccounts.revokedAt),
          eq(routines.active, true),
          isNull(routines.deletedAt),
          or(
            and(
              eq(mailWatches.status, "active"),
              or(isNull(mailWatches.lastCheckedAt), lt(mailWatches.lastCheckedAt, dueBefore)),
            ),
            and(eq(mailWatches.status, "error"), lt(mailWatches.lastCheckedAt, errorBefore)),
          ),
        ),
      )
      .orderBy(sql`${mailWatches.lastCheckedAt} asc nulls first`)
      .limit(options.limit ?? 100)
      .for("update", { of: mailWatches, skipLocked: true });
    const ids = rows.map((r) => r.watch.id);
    if (ids.length > 0) {
      await tx.update(mailWatches).set({ lastCheckedAt: now }).where(inArray(mailWatches.id, ids));
    }
    return rows.map((r) => ({ ...r.watch, agentId: r.agentId }));
  });
  let fired = 0;
  let failed = 0;
  const queue = [...claimed];
  const worker = async () => {
    for (let w = queue.shift(); w; w = queue.shift()) {
      const [account] = await deps.db.select().from(mailAccounts).where(eq(mailAccounts.id, w.accountId));
      const poller = account ? pollers[account.via] : undefined;
      if (!account || !poller) continue;
      try {
        // A folder its agent's mailbox policy left out since stays that watch's error, never polled nor made active
        // again; one allowed again is polled (forty-first round).
        await checkWatchFolder(deps.db, account.orgId, w.agentId, account.id, w.folder);
        const ref = await accountRef(deps, account);
        const state =
          w.lastUid !== null && w.uidValidity !== null ? { lastUid: w.lastUid, uidValidity: w.uidValidity } : null;
        const r = await poller.newMessages(ref, w.folder, state, { limit: 50 });
        await deps.db
          .update(mailWatches)
          .set({
            lastUid: r.state.lastUid,
            uidValidity: r.state.uidValidity,
            status: "active",
            lastError: null,
            updatedAt: now,
          })
          // Only while the watch is still the one polled: one moved to another mailbox or folder keeps its own place.
          .where(
            and(
              eq(mailWatches.id, w.id),
              eq(mailWatches.accountId, account.id),
              eq(mailWatches.folder, w.folder),
              // A folder refused while it was polled (`syncMailWatchKept`, forty-third round) stays refused.
              sql`not (coalesce(${mailWatches.lastError}, '') = 'mail.folder_not_allowed' and ${mailWatches.updatedAt} > ${now.toISOString()}::timestamptz)`,
            ),
          );
        if (
          r.messages.length > 0 &&
          (await ingestMail(deps, w.id, r.messages, { accountId: account.id, folder: w.folder })).fired
        )
          fired++;
      } catch (error) {
        failed++;
        if (error instanceof MailAuthError) {
          await markNeedsReconnect(deps.db, account.id, error.message);
        } else {
          await deps.db
            .update(mailWatches)
            .set({ status: "error", lastError: errorOf(error).slice(0, 300), updatedAt: now })
            .where(eq(mailWatches.id, w.id));
        }
      }
    }
  };
  const errorOf = (error: unknown) =>
    (error as { code?: unknown }).code === "mail.folder_not_allowed" ? "mail.folder_not_allowed" : String(error);
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 5) }, worker));
  return { checked: claimed.length, fired, failed };
}

// ── Composio reconcile ──────────────────────────────────────────────────────

/** Pending Composio rows older than this were abandoned (the person never finished): removed. */
const PENDING_TTL_MS = 24 * 3600_000;

/**
 * Worker tick (every 15 min): each Composio account's state from Composio.
 * Expired ones ask a person to reconnect; pending ones that finished become
 * active; pending ones abandoned for a day go away. `failed`: the accounts
 * whose check threw (the worker logs them).
 */
export async function reconcileComposioAccounts(deps: MailDeps) {
  const failed: { orgId: string; accountId: string; error: string }[] = [];
  if (!deps.mail?.composio) return { checked: 0, failed };
  const now = deps.now?.() ?? new Date();
  const rows = await deps.db
    .select()
    .from(mailAccounts)
    .where(and(eq(mailAccounts.via, "composio"), isNull(mailAccounts.revokedAt)))
    .limit(500);
  let checked = 0;
  for (const row of rows) {
    if (row.status === "pending" && now.getTime() - row.createdAt.getTime() > PENDING_TTL_MS) {
      await deps.db
        .update(mailAccounts)
        .set({ revokedAt: now, lastError: "abandoned", updatedAt: now })
        .where(eq(mailAccounts.id, row.id));
      continue;
    }
    if (!row.externalAccountId) continue;
    checked++;
    await applyComposioStateFor(deps, row).catch((error: unknown) => {
      failed.push({ orgId: row.orgId, accountId: row.id, error: String(error) });
    });
  }
  return { checked, failed };
}
