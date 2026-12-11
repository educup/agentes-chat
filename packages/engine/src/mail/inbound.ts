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
  composioUserId,
  type MailDeps,
  mailSlugs,
  markNeedsReconnect,
  orgMailAccounts,
} from "./accounts";
import { agentMailPolicy, type MailPolicy, mailPolicyRefusal } from "./policies";
import { formatAddress, inFolder, matchesAddressRules, oneLine, reportedFolders } from "./text";
import { checkWatchFolder, type MailFilter, upgradeMailTriggers, watchesFor } from "./watches";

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
  id: string;
  /** The one folder it was read in, as phase 2 stamped it (before `folders` was kept): judged by it, never assumed. */
  folder?: string;
  /** The mailbox it came from (absent on mail queued before it was kept: the event's `accountId`). */
  accountId?: string;
  from: string;
  /** The sender's address, for the policy checked again at each merge (absent on mail queued before it was kept). */
  address?: string;
  subject: string;
  date: string;
  snippet: string;
  /** What the watch's filter read as it came (thirty-third round): the merge and the prompt recheck it by this. */
  match?: MailMatch;
  /** The folders the mailbox reported it in (absent on mail queued before they were kept). */
  folders?: string[];
}

/** What a message past the list keeps: enough to check it again before it is counted, never its text. */
interface CountedMail {
  accountId: string;
  address: string | null;
  date: string;
  folders: string[];
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** At most this many messages past the list are kept to count; more are not counted. */
const MAX_COUNTED = 200;

/** What the policy reads of a message. */
interface MailFacts {
  accountId: string | null;
  folders: string[];
  address: string | null;
  date: string;
}

/** The address in a `formatAddress` line (`Name <a@x.com>` or `a@x.com`); null for `(unknown)`. */
const addressIn = (from: string) => {
  const address = (/<([^<>]+)>\s*$/.exec(from)?.[1] ?? from).trim().toLowerCase();
  return address.includes("@") ? address : null;
};

/**
 * Whether a message may reach the routine's agent under its mail policy as it is NOW: in the watched folder and an
 * allowed one, from an allowed sender, inside the window. A message whose folder can't be established is withheld.
 */
function mailAllowed(policy: MailPolicy, watchFolder: string, now: Date) {
  // The one mailbox policy check (ADR 0283 §13, thirty-fifth round, H1), by every folder the message was reported in.
  return (m: Omit<MailFacts, "accountId">) =>
    inFolder(m.folders, watchFolder) &&
    mailPolicyRefusal(policy, { folder: null, folders: m.folders, address: m.address, date: m.date }, now) === null;
}

/**
 * What decides a routine's mail now: its watch, the mailbox the watch reads, and the agent's access to it as they are
 * at this moment. Null when the routine may get none of it (the watch is gone or another routine's, the mailbox
 * revoked, the agent's reading taken away, the right hand's creator no longer its creator). `allows` takes a message
 * only from that mailbox: mail queued from the one the watch read before is never judged by this one's policy.
 */
async function mailGate(
  db: Database,
  routine: Pick<typeof routines.$inferSelect, "id" | "orgId" | "agentId" | "createdByUserId">,
  watchId: string,
  now: Date,
) {
  if (!UUID.test(watchId)) return null;
  const [watch] = await db.select().from(mailWatches).where(eq(mailWatches.id, watchId));
  if (!watch || watch.routineId !== routine.id) return null;
  const [account] = await db.select().from(mailAccounts).where(eq(mailAccounts.id, watch.accountId));
  if (!account || account.revokedAt) return null;
  // The watch outlives the agent's access (taken by the mailbox's owner, or dropped as its audience widened).
  if (!(await hasScope(db, routine.orgId, routine.agentId, account.id, "mail:read"))) return null;
  // The right hand's watch outlives its creator too (the routine taken over): another person never gets this mail.
  if (!(await watchesFor(db, routine.orgId, routine.agentId, account, routine.createdByUserId))) return null;
  const policy = await agentMailPolicy(db, routine.orgId, routine.agentId, account.id);
  const ok = mailAllowed(policy, watch.folder, now);
  const allows = (m: MailFacts) => m.accountId === account.id && ok(m);
  return { watch, account, allows };
}

/**
 * A queued message as the policy reads it. Mail queued before its mailbox was kept is the event's (`eventAccountId`);
 * before its folders were kept, it counts as the watched folder's only when a poll of that folder found it (IMAP); a
 * webhook's delivery then said nothing that can be trusted.
 */
const queuedFacts = (
  q: QueuedMail,
  eventAccountId: string | null,
  watchFolder: string,
  polled: boolean,
): MailFacts => ({
  accountId: q.accountId ?? eventAccountId,
  folders: q.folders ?? (q.folder ? [q.folder] : polled ? [watchFolder] : []),
  address: q.address ?? addressIn(q.from),
  date: q.date,
});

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
 * The run's context carries the summary inside the outside-content envelope,
 * checked again as it is built (`mailEventForModel`).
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
  const now = deps.now?.() ?? new Date();
  const gate = await mailGate(db, routine, watch.id, now);
  if (!gate) return { added: 0, fired: false };
  const { account } = gate;
  const wanted = messages.filter(
    (m) =>
      matchesMailFilter(watch.filter, m) &&
      // Never hand the agent a message it couldn't read itself, nor one from outside the watched folder (a Composio
      // delivery is checked by the folders its mailbox reported, never by the folder the watch asked for).
      gate.allows({
        accountId: account.id,
        folders: reportedFolders(m),
        address: m.from?.address ?? null,
        date: m.date,
      }),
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
        id: oneLine(m.id, 200),
        accountId: account.id,
        from: oneLine(formatAddress(m.from), 120),
        ...(m.from ? { address: m.from.address } : {}),
        subject: oneLine(m.subject, 150),
        date: m.date,
        snippet: oneLine(m.snippet, 200),
        match: matchOf(m),
        folders: reportedFolders(m)
          .slice(0, 50)
          .map((f) => oneLine(f, 300)),
      }),
    );
  if (added.length === 0) return { added: 0, fired: false };
  const merge = await mailMerge(db, routine.orgId, gate);
  // Bursts become one run (§6.3, §6.8): the new messages join the run still queued with its job alive,
  // or the run waiting to start (gathered while another works, or emails held from a run that didn't finish).
  const { outcome } = await queueEventRun({ db }, routine, {
    event: merge(emptyMailEvent(gate), { accountId: account.id, messages: added }) as RoutineEventPayload,
    merge,
    at: now,
  });
  return { added: added.length, fired: outcome === "queued" };
}

const emptyMailEvent = (gate: { account: { id: string }; watch: { id: string } }) => ({
  type: "email.received",
  accountId: gate.account.id,
  watchId: gate.watch.id,
  messages: [],
  counted: [],
  extra: 0,
  summary: "",
});

/**
 * How new messages join a mail run's event: one list (the first `MAX_MESSAGES_PER_RUN`) and a count of the rest. Every
 * message, listed or counted, is checked again against the gate as it stands now (`mailGate`): what the policy no
 * longer allows, or what came from a mailbox the watch no longer reads, leaves before the cap, so it never crowds out
 * mail the agent may read. Only what can be checked again is counted: a count from before it was kept is dropped.
 */
async function mailMerge(
  db: Database,
  orgId: string,
  gate: {
    account: { id: string; address: string; via: string };
    watch: { folder: string; filter: MailFilter };
    allows: (m: MailFacts) => boolean;
  },
): Promise<EventMerge> {
  const { account, watch } = gate;
  const slugs = mailSlugs((await orgMailAccounts(db, orgId)).filter((a) => a.address));
  const readTool = `mail_${slugs.get(account.id) ?? "mailbox"}_read`;
  const polled = (accountId: string | null) => accountId === account.id && account.via === "imap";
  return (current, incoming) => {
    const facts = (e: Record<string, unknown>) => {
      const eventAccount = typeof e.accountId === "string" ? e.accountId : null;
      const listed = Array.isArray(e.messages) ? (e.messages as QueuedMail[]) : [];
      return listed.map((q) => ({
        q,
        f: queuedFacts(q, eventAccount, watch.folder, polled(q.accountId ?? eventAccount)),
      }));
    };
    const counted = (e: Record<string, unknown>) => (Array.isArray(e.counted) ? (e.counted as CountedMail[]) : []);
    // Each by its own mailbox, folders and the policy as they are now (`mailGate`), and by the watch's filter as it is
    // now, read from what the message said as it came (ADR 0283 §13, thirty-third round): before the cap, so one the
    // watch no longer takes never crowds out mail the agent may read.
    const all = [...facts(current), ...facts(incoming)].filter(
      ({ q, f }) => gate.allows(f) && queuedMatchesFilter(watch.filter, q),
    );
    const kept = all.slice(0, MAX_MESSAGES_PER_RUN);
    const rest = [
      ...[...counted(current), ...counted(incoming)].filter((c) => gate.allows(c)),
      ...all.slice(MAX_MESSAGES_PER_RUN).map(({ f }) => ({ ...f, accountId: f.accountId ?? account.id })),
    ].slice(0, MAX_COUNTED);
    const messages = kept.map(({ q, f }) => ({ ...q, accountId: f.accountId ?? account.id }));
    return {
      ...current,
      accountId: account.id,
      messages,
      counted: rest,
      extra: rest.length,
      summary: mailSummary(account.address, watch.folder, readTool, messages, rest.length),
    };
  };
}

/**
 * An email run's event as the model may read it, right before its context is built: whatever was queued is checked
 * again against the routine's watch, its mailbox and the agent's access as they are now (`mailGate`): a run that
 * waited, or starts again, after the access was taken or the watch moved to another mailbox carries none of it.
 */
export async function mailEventForModel(
  db: Database,
  orgId: string,
  routineId: string,
  event: Record<string, unknown>,
  now = new Date(),
): Promise<Record<string, unknown>> {
  const [routine] = UUID.test(routineId)
    ? await db
        .select()
        .from(routines)
        .where(and(eq(routines.orgId, orgId), eq(routines.id, routineId)))
    : [];
  const gate = routine ? await mailGate(db, routine, String(event.watchId ?? ""), now) : null;
  if (!gate)
    return {
      type: "email.received",
      messages: [],
      extra: 0,
      summary:
        "The emails this run was started for are no longer yours to read here (the mailbox, or your access to it, changed since): there is nothing from them to work on.",
    };
  const merge = await mailMerge(db, orgId, gate);
  // The model reads the list and its count, never what is kept only to count.
  const { counted: _counted, ...shown } = merge(emptyMailEvent(gate), event);
  return shown;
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
  // Released mail is checked again as the agent's access stands now, as new mail is.
  const gate = await mailGate(db, routine, String(event.watchId ?? ""), new Date());
  if (!gate) return false;
  const merge = await mailMerge(db, routine.orgId, gate);
  const released = merge(emptyMailEvent(gate), run.event ?? {}) as RoutineEventPayload;
  if ((released.messages as unknown[]).length === 0) return false;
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
    const message = await withEstablishedFolders(deps, account, watch.folder, event.message);
    const r = await ingestMail(deps, watch.id, [message], { accountId: account.id, folder: watch.folder });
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

/** Outlook's inbox id per mailbox (and connected account, which a reconnect changes), for an hour: one lookup an hour. */
const inboxIds = new Map<string, { id: string; at: number }>();
const INBOX_ID_TTL_MS = 3600_000;

async function inboxIdOf(
  account: { id: string; externalAccountId: string | null },
  provider: { inboxId?: () => Promise<string | null> },
): Promise<string | null> {
  const key = `${account.id}:${account.externalAccountId ?? ""}`;
  const kept = inboxIds.get(key);
  if (kept && Date.now() - kept.at < INBOX_ID_TTL_MS) return kept.id;
  const id = (await provider.inboxId?.()) ?? null;
  // Only what the provider said is kept: a failed or empty answer asks again next time.
  if (id) {
    if (inboxIds.size > 5000) inboxIds.clear();
    inboxIds.set(key, { id, at: Date.now() });
  }
  return id;
}

/**
 * A delivered message as its mailbox reports it. A delivery that names no folder (an Outlook trigger may send only
 * the message's id) is read back whole, so the watch's filter and the policy see its real sender, subject and date.
 * A watch that names the inbox by its default name (`INBOX`, which an Outlook folder id never is) finds it by the id
 * the provider itself gives its inbox (Graph's well-known `inbox`), never by a folder's display name. Whatever can't
 * be established stays unknown, and `ingestMail` withholds the message.
 */
async function withEstablishedFolders(
  deps: Pick<MailDeps, "mail">,
  account: typeof mailAccounts.$inferSelect,
  folder: string,
  message: MailSummary,
): Promise<MailSummary> {
  let placed = message;
  let known = reportedFolders(message);
  if (inFolder(known, folder)) return message;
  const connector = deps.mail?.composio?.connector;
  if (!connector) return message;
  try {
    const provider = await connector.open({
      id: account.id,
      orgId: account.orgId,
      provider: account.provider as "gmail" | "outlook",
      via: "composio",
      address: account.address,
      externalAccountId: account.externalAccountId,
      externalUserId: composioUserId(account.orgId),
    });
    try {
      if (known.length === 0) {
        const {
          text: _text,
          replyTo: _replyTo,
          deliveredTo: _deliveredTo,
          messageIdHeader: _header,
          references: _references,
          attachments: _attachments,
          ...summary
        } = await provider.read(message.id);
        placed = summary;
        known = reportedFolders(summary);
      }
      if (!inFolder(known, folder) && folder.toUpperCase() === "INBOX" && provider.inboxId) {
        const inbox = await inboxIdOf(account, provider);
        if (inbox && known.includes(inbox)) known = [...known, folder];
      }
    } finally {
      await provider.close().catch(() => {});
    }
  } catch {
    // The mailbox couldn't say: the message stays unplaced (withheld).
    return { ...message, folder: undefined, folders: [] };
  }
  return { ...placed, folders: known };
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
        // The poll listed the watched folder itself: that is where these messages are.
        const placed = r.messages.map((m) => ({ ...m, folders: [...reportedFolders(m), w.folder] }));
        if (
          placed.length > 0 &&
          (await ingestMail(deps, w.id, placed, { accountId: account.id, folder: w.folder })).fired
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
  if (!deps.mail?.composio) return { checked: 0, failed, upgraded: 0 };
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
  // Watches whose trigger an older server made get one that asks for their folder.
  const upgraded = await upgradeMailTriggers(deps).catch(() => 0);
  return { checked, failed, upgraded };
}
