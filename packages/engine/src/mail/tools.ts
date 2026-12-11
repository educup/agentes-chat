import { createHash } from "node:crypto";
import {
  forwardBody,
  MailAuthError,
  MailError,
  type MailMessage,
  type MailProvider,
  type MailSummary,
  type OutgoingMail,
  replyHeaders,
} from "@agenteschat/adapters";
import { and, type Database, eq, gte, schema, sql } from "@agenteschat/db";
import { type ArtifactDeps, createFileArtifact, fileForModel, fileReach } from "../artifacts";
import { recordAudit } from "../audit";
import { fedByRoutine, fedByWebhook, runAuthorityById } from "../authority";
import { mailboxConnector } from "../connector-usage";
import { cutText } from "../format";
import { recordOperatorEvent } from "../operator-events";
import { APP_RESULT_WITHHELD, admitAppResult } from "../personal-agents/app-result";
import { quietAgent } from "../personal-agents/computer";
import { runReachedLocked } from "../personal-agents/files";
import { ownerAloneHolds, ownerDmAlone } from "../personal-agents/owner-send";
import { heldReached, isPersonalAgentId, lockAudience } from "../personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../personal-agents/tool-policy";
import { ownerApprovers, personalUseCheck } from "../personal-use";
import { replyThreadOf } from "../runs";
import type { CallCheck, ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { TOO_LONG_FOR_A_CARD } from "../tools/types";
import { untrustedBlock } from "../untrusted";
import {
  connectorFor,
  MAIL_SCOPES,
  type MailAccountRow,
  type MailDeps,
  mailboxAddresses,
  mailSlugs,
  markNeedsReconnect,
  openAccount,
  orgMailAccounts,
} from "./accounts";
import { agentMailPolicies, type MailPolicy, mailPolicyRefusal } from "./policies";
import { type MailPreview, mailDetail, mailDetailFits, mailDetailHash, mailHash, withoutReplyPrefix } from "./preview";
import {
  addressDomain,
  cutBody,
  formatAddress,
  isEmailAddress,
  matchesAddressRules,
  normalizeAddress,
  oneLine,
  reportedFolders,
  wrapUntrusted,
} from "./text";

const { mailSends } = schema;
/** An attachment's text shown with the `attachment` result; read_artifact reads the rest. */
const ATTACHMENT_TEXT_CHARS = 20_000;

export interface MailToolDeps extends Omit<MailDeps, "db"> {
  /** Drive files, for `attachment` (absent = that tool is off). */
  artifacts?: ArtifactDeps;
  /** Tests: the forwarded attachments' cache (`forwardedCache`), to see its bounds. */
  forwardedCache?: ReturnType<typeof forwardedCache>;
}

/**
 * What each verb does to the mailbox. Sending is decided by this table,
 * never by a tool's name: a verb missing here counts as a send.
 */
type Effect = "read" | "draft" | "send" | "organize" | "delete";
const EFFECTS: Record<string, Effect> = {
  search: "read",
  read: "read",
  folders: "read",
  attachment: "read",
  draft: "draft",
  send: "send",
  reply: "send",
  forward: "send",
  move: "organize",
  mark: "organize",
  archive: "organize",
  trash: "delete",
};
const effectOf = (verb: string): Effect => EFFECTS[verb] ?? "send";

/** The action people turn on or off for a mailbox ("O que faz") that each verb belongs to. */
const ACTION_OF: Record<string, string> = {
  attachment: "read",
  move: "organize",
  mark: "organize",
  archive: "organize",
  trash: "delete",
};
const actionOf = (verb: string) => ACTION_OF[verb] ?? verb;
const SCOPE_OF: Record<Effect, string> = {
  read: MAIL_SCOPES.read,
  draft: MAIL_SCOPES.draft,
  send: MAIL_SCOPES.send,
  organize: MAIL_SCOPES.organize,
  delete: MAIL_SCOPES.delete,
};

const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const addresses = (v: unknown) => list(v).map(normalizeAddress).filter(Boolean);
const shown = (rules: string[]) => rules.join(", ");

/** The most recipients in each of to, cc and bcc: as written or derived (a reply-all's). */
const MAX_RECIPIENTS = 50;
const ARRAY_OF_ADDRESSES = { type: "array", items: { type: "string", maxLength: 320 }, maxItems: MAX_RECIPIENTS };
const MESSAGE_ID = { type: "string", minLength: 1, maxLength: 500, description: "The message id from search results." };

/** The day (UTC) a send counts toward the cap. */
const utcDayStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** Why a message is outside what the agent may read; null = inside. */
function messageRefusal(policy: MailPolicy, m: MailSummary, now: Date): string | null {
  // The one mailbox policy check (thirty-fifth round, H1), worded for the agent: every folder the message is reported
  // in counts (a moved one's source folder too).
  const why = mailPolicyRefusal(
    policy,
    { folder: m.folder ?? null, folders: reportedFolders(m), address: m.from?.address ?? null, date: m.date },
    now,
  );
  if (why === "folder") return `Not allowed: this agent may only read mail in the folders ${shown(policy.folders)}.`;
  if (why === "sender") return `Not allowed: this agent may only read mail from ${shown(policy.senders)}.`;
  if (why === "window") return `Not allowed: this agent may only read mail from the last ${policy.windowDays} days.`;
  return null;
}

function replyRecipients(original: MailMessage, own: string[], replyAll: boolean) {
  const mine = new Set(own.map(normalizeAddress));
  const first = original.replyTo.length > 0 ? original.replyTo : original.from ? [original.from] : [];
  const to = [...new Set(first.map((a) => normalizeAddress(a.address)))].filter((a) => !mine.has(a));
  const cc = replyAll
    ? [...new Set([...original.to, ...original.cc].map((a) => normalizeAddress(a.address)))].filter(
        (a) => !mine.has(a) && !to.includes(a),
      )
    : [];
  // A reply to our own sent message goes back to its recipients.
  if (to.length === 0 && original.from && mine.has(normalizeAddress(original.from.address))) {
    return { to: original.to.map((a) => normalizeAddress(a.address)).filter((a) => !mine.has(a)), cc };
  }
  return { to, cc };
}

/**
 * The mailbox address a message reached, so the answer goes out from it: our
 * own From (a message we sent), then To, then Cc, then where the server
 * delivered it (an alias only: servers deliver every alias to the main
 * address). Null = none of them is ours.
 */
export function arrivedAt(m: MailMessage, own: string[]): string | null {
  const mine = own.map(normalizeAddress);
  const ours = (a: string) => mine.includes(normalizeAddress(a));
  if (m.from && ours(m.from.address)) return normalizeAddress(m.from.address);
  const seen = [...m.to, ...m.cc].map((a) => a.address).find(ours);
  if (seen) return normalizeAddress(seen);
  const delivered = (m.deliveredTo ?? []).find((a) => ours(a) && normalizeAddress(a) !== mine[0]);
  return delivered ? normalizeAddress(delivered) : null;
}

const prefixed = (prefix: string, subject: string) =>
  subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : `${prefix} ${subject}`;

/** The exact message a send verb will send (recipients computed from the original for replies). */
interface Planned {
  kind: "send" | "reply" | "forward";
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  /** A reply's threading headers, resolved here (R8, twenty-seventh round): what its card shows and what goes out. */
  inReplyTo?: string;
  references?: string[];
  /** A forward's attachments, read here: named on its card with their size and hash, sent exactly so (R8). */
  attachments?: ForwardedFile[];
  /**
   * Whether this is the whole payload, resolved here and sent exactly (a provider that can, `exactSend`); else a reply
   * or forward the provider builds itself, as before R8 (twenty-ninth round, R11): its card shows the typed text.
   */
  resolved: boolean;
}

/** One attachment of a forwarded message, as read before the forward was approved (R8). */
interface ForwardedFile {
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  data: Uint8Array;
}

/** What a reply or forward is told when what its card would show was let go since its check (`forwardedCache`). */
const PAYLOAD_GONE =
  "The message to answer or forward, or its attachments, are no longer at hand, so nothing was asked: call the tool again.";

/** The most a forward's attachments may weigh together (as IMAP sends them). */
const FORWARDED_BYTES = 25 * 1024 * 1024;

/**
 * Forwarded attachments read by runs' `checkCall`, kept for their approved sends (R8): by run, for `ttlMs`, and bounded
 * (twenty-ninth round) to `entries` forwards and `bytes` in all, the oldest dropped first. A dropped one is read again
 * when its send goes, and goes only if it still hashes as approved.
 */
export function forwardedCache(
  limits: { entries: number; bytes: number; ttlMs: number } = {
    entries: 64,
    bytes: 4 * FORWARDED_BYTES,
    ttlMs: 600_000,
  },
) {
  const kept = new Map<string, { at: number; files: ForwardedFile[] }>();
  const weight = (files: ForwardedFile[]) => files.reduce((n, f) => n + f.size, 0);
  return {
    keep(key: string, files: ForwardedFile[]) {
      const t = Date.now();
      kept.delete(key);
      for (const [k, v] of kept) if (t - v.at > limits.ttlMs) kept.delete(k);
      let total = weight(files);
      for (const v of kept.values()) total += weight(v.files);
      for (const [k, v] of kept) {
        if (kept.size < limits.entries && total <= limits.bytes) break;
        kept.delete(k);
        total -= weight(v.files);
      }
      // One forward heavier than the whole cache is not kept: its send reads it again.
      if (weight(files) <= limits.bytes) kept.set(key, { at: t, files });
    },
    get: (key: string) => kept.get(key)?.files ?? null,
    get size() {
      return kept.size;
    },
    get bytes() {
      let total = 0;
      for (const v of kept.values()) total += weight(v.files);
      return total;
    },
  };
}

function summaryLine(m: MailSummary) {
  const flags = [m.unread ? "unread" : null, m.flagged ? "flagged" : null, m.hasAttachments ? "attachments" : null]
    .filter(Boolean)
    .join(", ");
  return [
    `id: ${m.id}`,
    `date: ${m.date}`,
    `from: ${formatAddress(m.from)}`,
    `subject: ${oneLine(m.subject, 300)}`,
    ...(m.folder ? [`folder: ${m.folder}`] : []),
    ...(flags ? [`flags: ${flags}`] : []),
    `snippet: ${oneLine(m.snippet, 200)}`,
  ].join("\n");
}

function messageText(m: MailMessage) {
  return [
    `id: ${m.id}`,
    ...(m.threadId ? [`thread: ${m.threadId}`] : []),
    `date: ${m.date}`,
    `from: ${formatAddress(m.from)}`,
    `to: ${m.to.map(formatAddress).join(", ")}`,
    ...(m.cc.length > 0 ? [`cc: ${m.cc.map(formatAddress).join(", ")}`] : []),
    ...(m.replyTo.length > 0 ? [`reply-to: ${m.replyTo.map(formatAddress).join(", ")}`] : []),
    `subject: ${oneLine(m.subject, 500)}`,
    ...(m.folder ? [`folder: ${m.folder}`] : []),
    ...(m.attachments.length > 0
      ? [
          `attachments: ${m.attachments
            .map((a) => `${oneLine(a.filename, 120)} (id ${a.id}, ${a.contentType}, ${a.size} bytes)`)
            .join("; ")}`,
        ]
      : []),
    "",
    cutBody(m.text),
  ].join("\n");
}

/**
 * The org's mailboxes as tools (ADR 0038): `mail_<slug>_<verb>` per active
 * account, with `connectionId` = the account, so an agent sees only the
 * mailboxes and verbs it was granted. Every call's arguments are checked
 * against the agent's policy (`checkCall`) before running or asking anyone,
 * and again before an approved send. Mailbox text reaches the model only
 * wrapped as untrusted.
 */
export function createMailToolSource(deps: MailToolDeps): ToolSource {
  /**
   * Originals read by a run's `checkCall`, so `describe` can show a reply's exact recipients: by run (twenty-fifth
   * round), so a card shows only what its own run took in, never another run's or agent's read.
   */
  const originals = new Map<string, { at: number; message: MailMessage; exact: boolean }>();
  const ORIGINAL_TTL_MS = 10 * 60_000;
  const now = () => deps.now?.() ?? new Date();

  /** `exact`: the mailbox it was read from sends a resolved payload exactly (`MailProvider.exactSend`). */
  const remember = (runId: string | undefined, accountId: string, m: MailMessage, exact: boolean) => {
    const t = Date.now();
    for (const [k, v] of originals) if (t - v.at > ORIGINAL_TTL_MS) originals.delete(k);
    originals.set(`${runId ?? ""}|${accountId}|${m.id}`, { at: t, message: m, exact });
  };
  const recalled = (runId: string | undefined, accountId: string, id: string) =>
    originals.get(`${runId ?? ""}|${accountId}|${id}`)?.message ?? null;
  const recalledExact = (runId: string | undefined, accountId: string, id: string) =>
    originals.get(`${runId ?? ""}|${accountId}|${id}`)?.exact === true;
  /** A forwarded message's attachments, read by a run's `checkCall` (R8): kept by run, as the originals are. */
  const forwardedFiles = deps.forwardedCache ?? forwardedCache();
  const keepForwarded = (runId: string | undefined, accountId: string, id: string, files: ForwardedFile[]) =>
    forwardedFiles.keep(`${runId ?? ""}|${accountId}|${id}`, files);
  const forwarded = (runId: string | undefined, accountId: string, id: string) =>
    forwardedFiles.get(`${runId ?? ""}|${accountId}|${id}`);

  /**
   * The mailbox, for one call of a run (`at`). What it answers (a message, a search, folders, an attachment, its
   * error) is the mailbox owner's: taken in by the run before the caller uses, shows or keeps any of it (ADR 0283 R3,
   * twenty-second round), as the gateway takes in the tool's answer (`ownerUserId`); a run whose audience can't receive
   * it gets none (`MailWithheld`). `reads` false: a call that answers nothing of the mailbox (a send, a move).
   */
  async function withMailbox<T>(
    at: { db: Database; orgId: string; runId?: string },
    account: MailAccountRow,
    fn: (p: MailProvider) => Promise<T>,
    reads = true,
    /** False: the caller takes an error in itself, outside a transaction that rolls back (`admitError`). */
    admitErrors = true,
  ) {
    const admit = async () => {
      if (!(await admitAppResult(at.db, at, account.createdByUserId ?? null))) throw new MailWithheld();
    };
    // Opening it is inside too (twenty-third round): its error (a server's name, a refusal) is the mailbox's answer.
    let provider: MailProvider | null = null;
    try {
      provider = await openAccount({ ...deps, db: at.db }, account);
      const opened = provider;
      const out = await fn(opened);
      if (reads) await admit();
      return out;
    } catch (error) {
      if (admitErrors && !(error instanceof MailWithheld)) await admit();
      throw error;
    } finally {
      await provider?.close().catch(() => {});
    }
  }

  /** A mailbox's error taken in as its owner's (`withMailbox`), by the caller that ran the call in a transaction. */
  async function admitError(at: { db: Database; orgId: string; runId?: string }, account: MailAccountRow) {
    if (!(await admitAppResult(at.db, at, account.createdByUserId ?? null))) throw new MailWithheld();
  }

  /**
   * One message, as the run may use it (twenty-third round): `refuse` (the agent's folder, sender and age policy) is
   * applied first, and only a message it lets through is taken in (`admitAppResult`) and kept for the card; one it
   * refuses is neither (`MailRefused`).
   */
  async function read(
    at: { db: Database; orgId: string; runId?: string },
    account: MailAccountRow,
    id: string,
    refuse?: (m: MailMessage) => string | null,
    /** Checked against the policy and nothing more: not taken in, not remembered (a personal agent's card). */
    options: { peek?: boolean } = {},
  ) {
    let exact = false;
    const m = await withMailbox(
      at,
      account,
      (p) => {
        exact = p.exactSend === true;
        return p.read(id);
      },
      false,
    );
    const refused = refuse?.(m) ?? null;
    if (refused) throw new MailRefused(refused);
    if (options.peek) return m;
    if (!(await admitAppResult(at.db, at, account.createdByUserId ?? null))) throw new MailWithheld();
    remember(at.runId, account.id, m, exact);
    return m;
  }

  /** A mailbox failure as the model sees it; refused credentials mark the account for reconnecting. */
  async function failure(db: Database, account: MailAccountRow, error: unknown): Promise<ToolOutput> {
    if (error instanceof MailWithheld) return { content: APP_RESULT_WITHHELD, isError: true };
    if (error instanceof MailHeld) return { content: `${BOUNDED_TOOL_REFUSAL} Nothing was sent.`, isError: true };
    if (error instanceof MailInexact) return { content: error.message, isError: true, local: true };
    if (error instanceof MailAuthError) {
      await markNeedsReconnect(db, account.id, error.message).catch(() => {});
      return {
        content: `The mailbox ${account.address} needs to be reconnected by a person (its sign-in expired or the password changed). Tell the person; don't retry.`,
        isError: true,
        data: { mailAccountId: account.id, needsReconnect: true },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    const retry = error instanceof MailError && error.retryable ? " (temporary; you may retry later)" : "";
    return { content: `Mailbox error${retry}: ${message}`, isError: true };
  }

  async function checkFailure(db: Database, account: MailAccountRow, error: unknown): Promise<CallCheck> {
    const out = await failure(db, account, error);
    return { ok: false, message: out.content, data: out.data };
  }

  function toolsFor(account: MailAccountRow, slug: string, policy: MailPolicy, askToSend: boolean): ToolDefinition[] {
    const label = `[Email ${account.address}]`;
    const owner = account.createdByUserId;
    const own = [...new Set([...mailboxAddresses(account), ...(policy.fromAddress ? [policy.fromAddress] : [])])];
    /** The agent's own address, when a person pinned one: the only From it may use. */
    const pinned = policy.fromAddress;
    const allowedFrom = pinned ? [pinned] : own;
    /** New mail: the pinned address, else the mailbox's default. */
    const newFrom = pinned ?? account.defaultFrom ?? account.address;
    /** An answer (reply, forward, reply draft): the pinned address, else the one the message reached, else the default. */
    const answerFrom = (original: MailMessage | null) =>
      pinned ?? (original ? arrivedAt(original, own) : null) ?? account.defaultFrom ?? account.address;
    /** The From the model asked for, if any (checked against `allowedFrom` before anything runs). */
    const askedFrom = (input: Record<string, unknown>) => (str(input.from) ? normalizeAddress(str(input.from)) : null);
    const fromRefusal = (input: Record<string, unknown>): CallCheck | null => {
      const from = askedFrom(input);
      if (!from || allowedFrom.includes(from)) return null;
      return {
        ok: false,
        message: pinned
          ? `Not allowed: send from ${pinned} (the only From address this agent may use).`
          : `Not allowed: ${from} is not an address of this mailbox. Use one of ${shown(own)}.`,
      };
    };
    /** Only an address other than the mailbox's own goes to the provider (which sends as itself by default). */
    const fromField = (from: string) => (from !== account.address ? { from } : {});

    const make = (
      verb: string,
      description: string,
      inputSchema: Record<string, unknown>,
      extra: Pick<ToolDefinition, "execute"> & Partial<ToolDefinition>,
    ): ToolDefinition => {
      const effect = effectOf(verb);
      return {
        name: `mail_${slug}_${verb}`,
        description: `${label} ${description}`.slice(0, 1024),
        inputSchema: { type: "object", additionalProperties: false, ...inputSchema },
        scope: SCOPE_OF[effect],
        connectionId: account.id,
        connector: { ...mailboxConnector(account), tool: verb },
        connectorLabel: "Email",
        service: account.preset ?? account.provider,
        sensitive:
          effect === "delete" || (effect === "send" && askToSend) || account.askActions.includes(actionOf(verb)),
        ...(effect === "read" ? { readsOutside: true as const } : {}),
        // Only reading (not an attachment's save): safe to go on once its checks held the run (twenty-fourth round).
        ...(effect === "read" && verb !== "attachment" ? { recheckExempt: true as const } : {}),
        // A send from the owner's own mailbox: their run held to them alone may send it on their card (`ownerAloneHolds`).
        ...(effect === "send" && owner ? { ownerApprovesWhenHeld: owner } : {}),
        // Its card shows the whole message it would write (twenty-fifth round): every recipient, every word.
        ...(effect === "send" || effect === "draft" ? { fullDetail: true as const } : {}),
        // An attachment's save by its owner's run held to them alone, in their DM (twenty-fifth round): the file it
        // writes is held to them.
        ...(verb === "attachment" && owner ? { ownerAloneAllows: owner } : {}),
        ...(owner
          ? { approvers: (_input, ctx, requestedBy) => ownerApprovers(ctx.db, ctx.orgId, owner, requestedBy) }
          : {}),
        ...extra,
      };
    };

    // ── Reading ──────────────────────────────────────────────────────────
    const folderAllowed = (folder: string | undefined): CallCheck =>
      folder && policy.folders.length > 0 && !policy.folders.includes(folder)
        ? { ok: false, message: `Not allowed: this agent may only use the folders ${shown(policy.folders)}.` }
        : { ok: true };

    const checkMessage = async (
      ctx: ToolContext,
      id: string,
      /** An action on the message (move, archive, trash): a personal agent's card names it by its id alone. */
      options: { acting?: boolean } = {},
    ): Promise<CallCheck> => {
      const { db } = ctx;
      try {
        // A personal agent's card for an action takes nothing in (ADR 0283 §13, twenty-fifth round): a preview is no
        // reason to hold its run. The read policy still decides whether the action is offered at all.
        const peek = options.acting === true && (await quietAgent(db, ctx.orgId, ctx.agentId));
        await read(ctx, account, id, (m) => messageRefusal(policy, m, now()), { peek });
        return { ok: true };
      } catch (error) {
        if (error instanceof MailRefused)
          return { ok: false, message: error.message, data: { mailAccountId: account.id } };
        return checkFailure(db, account, error);
      }
    };

    const search = make(
      "search",
      "Search this mailbox (newest first). Returns ids, senders, subjects and short snippets; read a message with the read tool.",
      {
        properties: {
          folder: {
            type: "string",
            maxLength: 300,
            description: "Folder id from the folders tool; default the inbox.",
          },
          from: { type: "string", maxLength: 320, description: "Sender address or @domain." },
          to: { type: "string", maxLength: 320 },
          subject: { type: "string", maxLength: 300 },
          text: { type: "string", maxLength: 300, description: "Words in the subject or body." },
          since: { type: "string", maxLength: 40, description: "ISO date (inclusive)." },
          before: { type: "string", maxLength: 40, description: "ISO date (exclusive)." },
          unread_only: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
      },
      {
        checkCall: async (input) => folderAllowed(str(input.folder) || undefined),
        execute: async (input, ctx) => {
          try {
            const t = now();
            let since = str(input.since) || undefined;
            if (policy.windowDays !== null) {
              const floor = new Date(t.getTime() - policy.windowDays * 86_400_000).toISOString();
              if (!since || since < floor) since = floor;
            }
            const results = await withMailbox(ctx, account, (p) =>
              p.search({
                folder: str(input.folder) || policy.folders[0] || undefined,
                from: str(input.from) || undefined,
                to: str(input.to) || undefined,
                subject: str(input.subject) || undefined,
                text: str(input.text) || undefined,
                since,
                before: str(input.before) || undefined,
                unreadOnly: input.unread_only === true,
                limit: typeof input.limit === "number" ? input.limit : 20,
              }),
            );
            const visible = results.filter((m) => !messageRefusal(policy, m, t));
            if (visible.length === 0) return { content: "No messages found.", data: { count: 0 } };
            return {
              content: wrapUntrusted(visible.map(summaryLine).join("\n\n")),
              data: { count: visible.length },
            };
          } catch (error) {
            return failure(ctx.db, account, error);
          }
        },
      },
    );

    const readTool = make(
      "read",
      "Read one message in full (headers, text, attachment list).",
      { properties: { message_id: MESSAGE_ID }, required: ["message_id"] },
      {
        checkCall: (input, ctx) => checkMessage(ctx, str(input.message_id)),
        execute: async (input, ctx) => {
          try {
            const m =
              recalled(ctx.runId, account.id, str(input.message_id)) ??
              (await read(ctx, account, str(input.message_id)));
            return { content: wrapUntrusted(messageText(m)), data: { messageId: m.id } };
          } catch (error) {
            return failure(ctx.db, account, error);
          }
        },
      },
    );

    const folders = make(
      "folders",
      "List this mailbox's folders (ids to use in the other tools).",
      { properties: {} },
      {
        execute: async (_input, ctx) => {
          try {
            const all = await withMailbox(ctx, account, (p) => p.listFolders());
            const shownFolders = policy.folders.length > 0 ? all.filter((f) => policy.folders.includes(f.id)) : all;
            return {
              content: wrapUntrusted(
                shownFolders
                  .map((f) => `${f.id}${f.name !== f.id ? ` (${f.name})` : ""}${f.role ? ` [${f.role}]` : ""}`)
                  .join("\n"),
              ),
            };
          } catch (error) {
            return failure(ctx.db, account, error);
          }
        },
      },
    );

    const files = deps.artifacts;
    const attachment = files
      ? make(
          "attachment",
          "Save one attachment of a message as a file in the Drive (returns the file's id and what is in it).",
          {
            properties: { message_id: MESSAGE_ID, attachment_id: { type: "string", minLength: 1, maxLength: 500 } },
            required: ["message_id", "attachment_id"],
          },
          {
            checkCall: async (input, ctx) => {
              // A personal agent's save goes only in its owner's DM with it (twenty-fifth round): anywhere else it is
              // refused before the message is read, so a refusal takes nothing in (R5, twenty-ninth round).
              if (
                ctx.runId &&
                (await isPersonalAgentId(ctx.db, ctx.orgId, ctx.agentId)) &&
                !(owner && (await ownerDmAlone(ctx.db, ctx, owner)))
              )
                return { ok: false, message: BOUNDED_TOOL_REFUSAL };
              return checkMessage(ctx, str(input.message_id));
            },
            execute: async (input, ctx) => {
              try {
                const file = await withMailbox(ctx, account, (p) =>
                  p.attachment(str(input.message_id), str(input.attachment_id)),
                );
                // The mailbox's answer is taken in first (ADR 0283 R3, twenty-first round): the file is then written,
                // and its audio heard, by a run already holding the mailbox owner's audience; one that can't hold it
                // keeps nothing.
                if (!(await admitAppResult(ctx.db, ctx, owner ?? null)))
                  return { content: APP_RESULT_WITHHELD, isError: true };
                const actor = {
                  type: "agent" as const,
                  agentId: ctx.agentId,
                  channelId: ctx.channelId,
                  threadId: replyThreadOf(ctx),
                  runId: ctx.runId,
                };
                const a = await createFileArtifact({ ...files, db: ctx.db }, actor, ctx.orgId, {
                  title: file.filename,
                  name: file.filename,
                  bytes: file.data,
                  contentType: file.contentType,
                  note: `From an email in ${account.address}`,
                  byProduct: true,
                });
                // What is in it comes with the answer, read as read_artifact reads it.
                const opened = await fileForModel({ ...files, db: ctx.db }, actor, ctx.orgId, a.id);
                const text =
                  opened.text === undefined
                    ? ""
                    : `\n${untrustedBlock(`attachment ${file.filename}`, cutText(opened.text, ATTACHMENT_TEXT_CHARS), ATTACHMENT_TEXT_CHARS + 100)}${opened.text.length > ATTACHMENT_TEXT_CHARS ? "\n[More in the file: read_artifact reads on with offset.]" : ""}`;
                return {
                  content: `Saved the attachment as file ${a.id} (it is untrusted content from an email). ${await fileReach(ctx.db, ctx.orgId, a.id)}${opened.note ? ` ${opened.note}` : ""}${text}`,
                  data: { artifact: { id: a.id, version: 1, title: a.title } },
                  ...(opened.images?.length ? { images: opened.images } : {}),
                };
              } catch (error) {
                return failure(ctx.db, account, error);
              }
            },
          },
        )
      : null;

    // ── Writing ──────────────────────────────────────────────────────────
    const outgoingProps = {
      to: ARRAY_OF_ADDRESSES,
      cc: ARRAY_OF_ADDRESSES,
      bcc: ARRAY_OF_ADDRESSES,
      subject: { type: "string", maxLength: 500 },
      body: { type: "string", minLength: 1, maxLength: 100_000, description: "Plain text." },
      from: {
        type: "string",
        maxLength: 320,
        description: pinned
          ? `Optional; the only From this agent may use is ${pinned}.`
          : `Optional; one of ${shown(own)}. By default a reply or forward goes out from the address the message was sent to, and a new email from ${newFrom}.`,
      },
    };

    /** The exact message a send verb would send; null when the original isn't known yet. */
    const plan = (
      verb: "send" | "reply" | "forward",
      input: Record<string, unknown>,
      runId: string | undefined,
    ): Planned | null => {
      const body = str(input.body);
      if (verb === "send") {
        return {
          kind: "send",
          from: askedFrom(input) ?? newFrom,
          to: addresses(input.to),
          cc: addresses(input.cc),
          bcc: addresses(input.bcc),
          subject: str(input.subject),
          body,
          resolved: true,
        };
      }
      const original = recalled(runId, account.id, str(input.message_id));
      if (!original) return null;
      // Resolved only for a mailbox that sends it exactly (twenty-ninth round, R11); one that builds its own reply or
      // forward (Gmail, Outlook) gets the typed text as before, and a run whose card is the gate can't use it.
      const resolved = recalledExact(runId, account.id, original.id);
      if (verb === "reply") {
        const r = replyRecipients(original, own, input.reply_all === true);
        return {
          kind: "reply",
          from: askedFrom(input) ?? answerFrom(original),
          to: r.to,
          cc: [...new Set([...r.cc, ...addresses(input.cc)])],
          bcc: addresses(input.bcc),
          subject: prefixed("Re:", original.subject),
          body,
          ...(resolved ? replyHeaders(original) : {}),
          resolved,
        };
      }
      if (!resolved) {
        return {
          kind: "forward",
          from: askedFrom(input) ?? answerFrom(original),
          to: addresses(input.to),
          cc: addresses(input.cc),
          bcc: addresses(input.bcc),
          subject: prefixed("Fwd:", original.subject),
          body,
          resolved,
        };
      }
      // A forward's whole payload (R8): the quoted original below the text, and its attachments as read for this run.
      const files = original.attachments.length > 0 ? forwarded(runId, account.id, original.id) : [];
      if (!files) return null;
      return {
        kind: "forward",
        from: askedFrom(input) ?? answerFrom(original),
        to: addresses(input.to),
        cc: addresses(input.cc),
        bcc: addresses(input.bcc),
        subject: prefixed("Fwd:", original.subject),
        body: forwardBody(body, original),
        attachments: files,
        resolved,
      };
    };

    /** A forward's attachments, read now for this run (R8): what its card names and what goes out. */
    const readForwarded = async (ctx: ToolContext, id: string) => {
      const original = recalled(ctx.runId, account.id, id);
      // Only for a mailbox that sends them exactly (twenty-ninth round): one that forwards natively attaches them itself.
      if (!original || original.attachments.length === 0 || !recalledExact(ctx.runId, account.id, id)) return null;
      const files: ForwardedFile[] = [];
      let total = 0;
      for (const a of original.attachments) {
        let got: Awaited<ReturnType<MailProvider["attachment"]>>;
        try {
          got = await withMailbox(ctx, account, (p) => p.attachment(id, a.id), false);
        } catch (error) {
          // Never cut short (twenty-ninth round): one that can't be read whole, too large included, sends nothing.
          if (error instanceof MailWithheld) return APP_RESULT_WITHHELD;
          return `The forwarded attachment ${oneLine(a.filename, 120)} could not be read whole (${error instanceof Error ? error.message : String(error)}), so nothing was sent.`;
        }
        total += got.data.byteLength;
        if (total > FORWARDED_BYTES) return "The forwarded attachments are too large to send.";
        files.push({
          filename: got.filename,
          contentType: got.contentType,
          size: got.data.byteLength,
          sha256: createHash("sha256").update(got.data).digest("hex"),
          data: got.data,
        });
      }
      keepForwarded(ctx.runId, account.id, id, files);
      return null;
    };
    /** A forward's attachments as its card names them and its hash covers them: no bytes. */
    const manifest = (p: Planned) =>
      p.attachments?.map(({ filename, contentType, size, sha256 }) => ({ filename, contentType, size, sha256 }));

    /** The hash of the message a send resolves to (`mailHash`): what its card shows and its approved send must match. */
    const hashOf = (verb: "send" | "reply" | "forward", input: Record<string, unknown>, p: Planned) =>
      mailHash({
        from: p.from,
        to: p.to,
        cc: p.cc,
        bcc: p.bcc,
        subject: p.subject,
        body: p.body,
        answers: verb === "send" ? null : `${verb}:${str(input.message_id)}`,
        ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}),
        ...(p.references ? { references: p.references } : {}),
        ...(p.attachments ? { attachments: manifest(p) } : {}),
      });

    /** The message a reply, forward or reply draft answers, when its own run's `checkCall` read it. */
    const originalOf = (id: string, runId: string | undefined): MailPreview["original"] => {
      if (!id) return null;
      const m = recalled(runId, account.id, id);
      return m ? { subject: m.subject, from: m.from?.address ?? null } : null;
    };

    const describeSend =
      (verb: "send" | "reply" | "forward") => (input: Record<string, unknown>, ctx?: ToolContext) => {
        const p = plan(verb, input, ctx?.runId);
        if (!p) {
          const title = `${verb === "reply" ? "Reply to" : "Forward"} email ${str(input.message_id)} from ${account.address}`;
          // With a run, its card would show less than what goes and could never send (thirty-first round): the
          // original or its attachments were let go since the check. None is made; the call is asked again.
          if (ctx?.runId) return { title, refused: PAYLOAD_GONE };
          return { title, detail: `From: ${askedFrom(input) ?? answerFrom(null)}\n\n${str(input.body)}` };
        }
        const action = verb === "send" ? "Send email to" : verb === "reply" ? "Reply by email to" : "Forward email to";
        const all = [...p.to, ...p.cc, ...p.bcc];
        // Every recipient and every word on the card (twenty-fifth round), with the hash the send goes out under.
        return {
          title: `${action} ${all.slice(0, 5).join(", ")}${all.length > 5 ? ` and ${all.length - 5} more` : ""}: "${oneLine(p.subject, 120)}"`,
          detail: mailDetail({
            hash: hashOf(verb, input, p),
            from: p.from,
            to: p.to,
            cc: p.cc,
            bcc: p.bcc,
            subject: p.subject,
            body: p.body,
            original: verb === "send" ? null : originalOf(str(input.message_id), ctx?.runId),
            ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}),
            ...(p.references ? { references: p.references } : {}),
            ...(p.attachments?.length ? { attachments: manifest(p) } : {}),
          }),
        };
      };

    /** A draft's From: asked for, else as an answer to the message it replies to, else new mail's. */
    const draftFrom = (input: Record<string, unknown>, runId: string | undefined) => {
      const replyTo = str(input.in_reply_to);
      return askedFrom(input) ?? (replyTo ? answerFrom(recalled(runId, account.id, replyTo)) : newFrom);
    };

    /** A draft as its card shows it: From, To, Subject, the text and the message it answers. */
    const describeDraft = (input: Record<string, unknown>, ctx?: ToolContext) => {
      const to = [...addresses(input.to), ...addresses(input.cc), ...addresses(input.bcc)];
      const replyTo = str(input.in_reply_to);
      const original = replyTo
        ? (originalOf(replyTo, ctx?.runId) ?? { subject: withoutReplyPrefix(str(input.subject)), from: null })
        : null;
      const verb = replyTo ? "Save a draft reply" : "Save a draft";
      return {
        title: `${verb}${to.length > 0 ? ` to ${to.join(", ")}` : ""} in ${account.address}: "${oneLine(str(input.subject), 120)}"`,
        detail: mailDetail({
          from: draftFrom(input, ctx?.runId),
          to: addresses(input.to),
          cc: addresses(input.cc),
          bcc: addresses(input.bcc),
          subject: str(input.subject),
          body: str(input.body),
          original,
        }),
      };
    };

    /** Recipients, From and the daily cap: every send verb, before asking anyone and again before sending. */
    /** Addresses this agent may not email (not an address, or outside its allowed recipients); null: all may go. */
    const recipientRefusal = (recipients: readonly string[]): CallCheck | null => {
      const invalid = recipients.find((a) => !isEmailAddress(a));
      if (invalid) return { ok: false, message: `"${invalid}" is not an email address.` };
      if (policy.allowedRecipients.length === 0) return null;
      const outside = recipients.filter((a) => !matchesAddressRules(policy.allowedRecipients, a));
      if (outside.length === 0) return null;
      return {
        ok: false,
        message: `Not allowed: ${outside.join(", ")} ${outside.length > 1 ? "are not allowed recipients" : "is not an allowed recipient"}. This agent may only email ${shown(policy.allowedRecipients)}.`,
        data: { deniedRecipients: outside },
      };
    };

    const checkSend =
      (verb: "send" | "reply" | "forward") =>
      async (input: Record<string, unknown>, ctx: ToolContext): Promise<CallCheck> => {
        const refused = fromRefusal(input);
        if (refused) return refused;
        // The recipients it names, decided before anything is read (R15, thirty-seventh round): a forward to someone the
        // agent may not email never opens the original. A reply's derived ones are checked once it is read.
        const named = recipientRefusal([...addresses(input.to), ...addresses(input.cc), ...addresses(input.bcc)]);
        if (named) return named;
        // Decided before anything is read (R15, thirty-fifth round): the day's limit needs no message.
        const [sentToday] = await ctx.db
          .select({ n: sql<number>`count(*)::int` })
          .from(mailSends)
          .where(
            and(
              eq(mailSends.agentId, ctx.agentId),
              eq(mailSends.accountId, account.id),
              gte(mailSends.sentAt, utcDayStart(now())),
            ),
          );
        if ((sentToday?.n ?? 0) >= policy.dailySendCap) {
          return {
            ok: false,
            message: `Not allowed: this agent reached its limit of ${policy.dailySendCap} emails a day from ${account.address}. Try again tomorrow (UTC) or ask a person to raise the limit.`,
          };
        }
        if (verb !== "send") {
          // A personal agent answers or forwards from a mailbox only in its owner's DM with it (`ownerApprovesWhenHeld`):
          // anywhere else it is refused before the original is read, so the refusal takes nothing in (R5, thirty-first
          // round). A plain send reads nothing and keeps its parity (R4).
          if (
            ctx.runId &&
            (await isPersonalAgentId(ctx.db, ctx.orgId, ctx.agentId)) &&
            !(owner && (await ownerDmAlone(ctx.db, ctx, owner)))
          )
            return { ok: false, message: BOUNDED_TOOL_REFUSAL };
          // A personal agent's reply or forward reads its owner's message, which holds the run: its card is then the
          // privacy gate (R11), which only a mailbox that sends exactly what it shows can pass. Whether this one can is
          // asked of the mailbox before the message is read (R15, thirty-fifth round): Gmail and Outlook build their
          // own, and are refused with nothing taken in.
          if (ctx.runId && (await isPersonalAgentId(ctx.db, ctx.orgId, ctx.agentId))) {
            const exact = await withMailbox(ctx, account, async (p) => p.exactSend === true, false, false).catch(
              () => null,
            );
            if (exact === false) return { ok: false, message: new MailInexact().message };
          }
          const read = await checkMessage(ctx, str(input.message_id));
          if (!read.ok) return read;
          // Where the card is the privacy gate (a run that reached something private, R11): only a mailbox that sends
          // exactly what it shows, refused before anything more is read (twenty-ninth round).
          if (
            !recalledExact(ctx.runId, account.id, str(input.message_id)) &&
            ctx.runId &&
            (await heldReached(ctx.db, ctx.orgId, ctx.runId)) !== null
          )
            return { ok: false, message: new MailInexact().message };
        }
        if (verb === "forward") {
          const tooLarge = await readForwarded(ctx, str(input.message_id));
          if (tooLarge) return { ok: false, message: tooLarge };
        }
        const p = plan(verb, input, ctx.runId);
        if (!p) return { ok: false, message: "Could not read the original message." };
        // What a reply derives counts as if it was written (R8, twenty-seventh round): within a card's limits, and its
        // whole payload shown whole, else refused before any card.
        if (p.to.length > MAX_RECIPIENTS || p.cc.length > MAX_RECIPIENTS || p.bcc.length > MAX_RECIPIENTS) {
          return { ok: false, message: `Too many recipients: at most ${MAX_RECIPIENTS} in each of to, cc and bcc.` };
        }
        const card = describeSend(verb)(input, ctx);
        if (card.refused) return { ok: false, message: card.refused };
        if (!mailDetailFits(card.detail ?? "")) return { ok: false, message: TOO_LONG_FOR_A_CARD };
        const recipients = [...p.to, ...p.cc, ...p.bcc];
        if (p.to.length === 0) return { ok: false, message: "Give at least one recipient in to." };
        const derived = recipientRefusal(recipients);
        if (derived) return derived;
        return { ok: true, data: { mailAccountId: account.id, recipients } };
      };

    const executeSend =
      (verb: "send" | "reply" | "forward") => async (input: Record<string, unknown>, ctx: ToolContext) => {
        try {
          if (verb !== "send" && !recalled(ctx.runId, account.id, str(input.message_id)))
            await read(ctx, account, str(input.message_id));
          if (verb === "forward" && !forwarded(ctx.runId, account.id, str(input.message_id))) {
            const tooLarge = await readForwarded(ctx, str(input.message_id));
            if (tooLarge) return { content: tooLarge, isError: true, local: true };
          }
          const p = plan(verb, input, ctx.runId);
          if (!p) return { content: "Could not read the original message.", isError: true };
          // An approved send goes out exactly as its card showed it (twenty-fifth round): the message it resolves to now
          // must have the hash the person approved, every recipient and word; else they are asked again.
          if (ctx.approved && mailDetailHash(ctx.approvedDetail ?? "") !== hashOf(verb, input, p)) {
            return {
              content:
                "This email changed since it was approved (its recipients, subject or text), so nothing was sent: ask again.",
              isError: true,
              local: true,
            };
          }
          // Exactly the payload resolved and shown (R8, twenty-seventh round), on a provider that sends it as given.
          const ids = {
            ...(verb === "reply" ? { inReplyTo: str(input.message_id) } : {}),
            ...(verb === "forward" ? { forwardOf: str(input.message_id) } : {}),
          };
          const resolvedFiles = (p.attachments ?? []).map(({ filename, contentType, data }) => ({
            filename,
            contentType,
            data,
          }));
          const exact: OutgoingMail = {
            ...fromField(p.from),
            to: p.to,
            cc: p.cc,
            bcc: p.bcc,
            subject: p.subject,
            text: p.body,
            ...ids,
            // A plain send has nothing to resolve: its text and recipients are the whole of it.
            ...(verb === "send" || !p.resolved
              ? {}
              : {
                  resolved: {
                    ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}),
                    ...(p.references ? { references: p.references } : {}),
                    attachments: resolvedFiles,
                  },
                }),
          };
          // A provider that builds a reply or forward itself (a native forward, a server-side draft) gets the typed text
          // and builds it, as before R8, approved or not (R11). Only where the card is the privacy gate (`gated`: a run
          // that reached something private, sending on its owner's card) must it go exactly as shown, else nothing.
          const { resolved: _resolved, ...unresolved } = exact;
          const theirs: OutgoingMail = { ...unresolved, text: str(input.body) };
          const send = (gated: boolean) => (provider: MailProvider) => {
            if (verb === "send") return provider.send(exact);
            const exactly = provider.exactSend === true && p.resolved;
            if (gated && !exactly) throw new MailInexact();
            return provider.send(exactly ? exact : theirs);
          };
          // Sent under a share lock on the run's row, held through the send (ADR 0283 R3/R6, twenty-third round): a run
          // that reached something private (the original just read, say) sends nothing out of the workspace.
          // A run held to its owner alone, answering where only they read, sends from their own mailbox only once they
          // approved it (twenty-fourth round, `ownerApprovesWhenHeld`). A failed send's error is taken in after the
          // transaction, so its rollback never undoes what the run took in.
          let sent: Awaited<ReturnType<MailProvider["send"]>>;
          // Only a personal agent's run can be held: a workspace agent's send takes no audience lock across the
          // provider's call (twenty-ninth round, L3).
          const personal = await isPersonalAgentId(ctx.db, ctx.orgId, ctx.agentId);
          try {
            sent = await ctx.db.transaction(async (tx) => {
              // The conversation's readers read under the audience lock (twenty-fifth round): none is added before the
              // send goes. The audience lock first, then the run's row (R9, twenty-seventh round).
              if (personal) await lockAudience(tx, ctx.orgId);
              const gated = await runReachedLocked(tx, ctx.orgId, ctx.runId);
              // The mailbox its owner's alone, read under that lock too (forty-first round).
              if (gated && !(ctx.approved && owner && (await ownerAloneHolds(tx, ctx, owner, { mailbox: account.id }))))
                throw new MailHeld();
              return withMailbox({ ...ctx, db: tx }, account, send(gated), false, false);
            });
          } catch (error) {
            if (!(error instanceof MailHeld || error instanceof MailWithheld || error instanceof MailInexact))
              await admitError(ctx, account);
            throw error;
          }
          const recipients = [...p.to, ...p.cc, ...p.bcc];
          await ctx.db.insert(mailSends).values({
            orgId: ctx.orgId,
            agentId: ctx.agentId,
            accountId: account.id,
            runId: ctx.runId || null,
            kind: verb,
            recipients,
            subject: p.subject.slice(0, 500),
            providerMessageId: sent.id,
          });
          await recordAudit(ctx.db, {
            orgId: ctx.orgId,
            actor: { type: "agent", id: ctx.agentId },
            action: "mail.sent",
            target: { type: "mail_account", id: account.id },
            details: { kind: verb, recipients, subject: cutText(p.subject, 200) },
            // Top level (twenty-fifth round): the audit log redacts a personal run's entries by it.
            runId: ctx.runId,
          });
          await recordOperatorEvent(ctx.db, {
            type: "mail.sent",
            orgId: ctx.orgId,
            data: {
              agentId: ctx.agentId,
              runId: ctx.runId || null,
              kind: verb,
              recipients: recipients.length,
              domains: [...new Set(recipients.map(addressDomain))],
            },
          });
          return {
            content: `Sent "${oneLine(p.subject, 120)}" to ${recipients.join(", ")} from ${p.from}.`,
            data: { mailAccountId: account.id, recipients },
            // A receipt of ours (twenty-fourth round): what it says the run wrote, nothing of the mailbox.
            local: true,
          };
        } catch (error) {
          return failure(ctx.db, account, error);
        }
      };

    const send = make(
      "send",
      "Send a new email. A send asks a person first, unless this agent was set up to send to these recipients without asking or never asks.",
      { properties: outgoingProps, required: ["to", "subject", "body"] },
      { describe: describeSend("send"), checkCall: checkSend("send"), execute: executeSend("send") },
    );
    const reply = make(
      "reply",
      "Reply to a message in its thread (recipients come from the original; reply_all adds its other recipients).",
      {
        properties: {
          message_id: MESSAGE_ID,
          body: outgoingProps.body,
          reply_all: { type: "boolean" },
          cc: ARRAY_OF_ADDRESSES,
          bcc: ARRAY_OF_ADDRESSES,
          from: outgoingProps.from,
        },
        required: ["message_id", "body"],
      },
      { describe: describeSend("reply"), checkCall: checkSend("reply"), execute: executeSend("reply") },
    );
    const forward = make(
      "forward",
      "Forward a message (with its attachments) to other people, with an optional note above it.",
      {
        properties: {
          message_id: MESSAGE_ID,
          to: ARRAY_OF_ADDRESSES,
          cc: ARRAY_OF_ADDRESSES,
          bcc: ARRAY_OF_ADDRESSES,
          body: { type: "string", maxLength: 100_000 },
          from: outgoingProps.from,
        },
        required: ["message_id", "to"],
      },
      { describe: describeSend("forward"), checkCall: checkSend("forward"), execute: executeSend("forward") },
    );

    const draft = make(
      "draft",
      "Save a draft in the mailbox for a person to review and send (never sends).",
      { properties: { ...outgoingProps, in_reply_to: MESSAGE_ID }, required: ["subject", "body"] },
      {
        describe: describeDraft,
        checkCall: async (input, ctx) => {
          const refused = fromRefusal(input);
          if (refused) return refused;
          if (!str(input.in_reply_to)) return { ok: true };
          // Decided before reading (R15, thirty-third round): the message a personal agent's reply draft answers holds
          // its run to the mailbox's owner, and a held run's draft is refused everywhere (it has no owner's card), so it
          // is refused before the message is read and the refusal takes nothing in (R5). A new draft reads nothing.
          if (ctx.runId && (await isPersonalAgentId(ctx.db, ctx.orgId, ctx.agentId)))
            return { ok: false, message: BOUNDED_TOOL_REFUSAL };
          // A reply draft answers a message this agent may read (and its card says which one).
          return checkMessage(ctx, str(input.in_reply_to));
        },
        execute: async (input, ctx) => {
          try {
            const saved = await withMailbox(
              ctx,
              account,
              (p) =>
                p.createDraft({
                  ...fromField(draftFrom(input, ctx.runId)),
                  to: addresses(input.to),
                  cc: addresses(input.cc),
                  bcc: addresses(input.bcc),
                  subject: str(input.subject),
                  text: str(input.body),
                  ...(str(input.in_reply_to) ? { inReplyTo: str(input.in_reply_to) } : {}),
                }),
              false,
            );
            // A receipt of ours (twenty-fourth round): nothing of the mailbox, its provider's id included, so it marks
            // no run.
            void saved;
            return { content: `Draft saved in ${account.address}.`, data: { mailAccountId: account.id }, local: true };
          } catch (error) {
            return failure(ctx.db, account, error);
          }
        },
      },
    );

    // ── Organizing ───────────────────────────────────────────────────────
    const organize = (
      verb: "move" | "mark" | "archive" | "trash",
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      run: (p: MailProvider, input: Record<string, unknown>) => Promise<void>,
      done: (input: Record<string, unknown>) => string,
      checkCall?: ToolDefinition["checkCall"],
    ) =>
      make(
        verb,
        description,
        { properties: { message_id: MESSAGE_ID, ...properties }, required: ["message_id", ...required] },
        {
          ...(checkCall ? { checkCall } : {}),
          ...(verb === "trash"
            ? {
                // Named only from what this call's own run took in (twenty-fifth round); else by its id alone.
                describe: (input: Record<string, unknown>, ctx?: ToolContext) => {
                  const m = ctx?.runId ? recalled(ctx.runId, account.id, str(input.message_id)) : null;
                  return {
                    title: `Delete email${m ? ` "${oneLine(m.subject, 120)}" from ${m.from?.address ?? "?"}` : ` ${str(input.message_id)}`} in ${account.address}`,
                    detail: `Moves the message to the trash of ${account.address}.`,
                  };
                },
              }
            : {}),
          execute: async (input, ctx) => {
            try {
              await withMailbox(ctx, account, (p) => run(p, input), false);
              await recordAudit(ctx.db, {
                orgId: ctx.orgId,
                actor: { type: "agent", id: ctx.agentId },
                action: `mail.${verb}`,
                target: { type: "mail_account", id: account.id },
                details: { messageId: str(input.message_id), runId: ctx.runId },
              }).catch(() => {});
              // A receipt of ours, with nothing of the mailbox in it (twenty-fourth round): it marks no run.
              return { content: done(input), data: { mailAccountId: account.id }, local: true };
            } catch (error) {
              return failure(ctx.db, account, error);
            }
          },
        },
      );

    // A message is moved, archived or trashed only from where the agent may read it now (its id may be from before
    // the policy narrowed): else it could pull mail out of a folder it may no longer read into one it may.
    const move = organize(
      "move",
      "Move a message to another folder.",
      { folder: { type: "string", minLength: 1, maxLength: 300, description: "Folder id from the folders tool." } },
      ["folder"],
      (p, input) => p.move(str(input.message_id), str(input.folder)),
      (input) => `Moved to ${str(input.folder)}.`,
      async (input, ctx) => {
        const destination = folderAllowed(str(input.folder));
        return destination.ok ? checkMessage(ctx, str(input.message_id), { acting: true }) : destination;
      },
    );
    const mark = organize(
      "mark",
      "Mark a message read or unread, flagged or not.",
      { read: { type: "boolean" }, flagged: { type: "boolean" } },
      [],
      (p, input) =>
        p.setFlags(str(input.message_id), {
          ...(typeof input.read === "boolean" ? { read: input.read } : {}),
          ...(typeof input.flagged === "boolean" ? { flagged: input.flagged } : {}),
        }),
      () => "Done.",
    );
    const archive = organize(
      "archive",
      "Archive a message (out of the inbox, kept).",
      {},
      [],
      (p, input) => p.archive(str(input.message_id)),
      () => "Archived.",
      (input, ctx) => checkMessage(ctx, str(input.message_id), { acting: true }),
    );
    const trash = organize(
      "trash",
      "Move a message to the trash. A deletion asks a person first, unless this agent never asks.",
      {},
      [],
      (p, input) => p.trash(str(input.message_id)),
      () => "Moved to the trash.",
      // Read it first (`checkMessage`): the approval card says which message goes, and only one the agent's read
      // policy lets through is trashed (a personal agent's run takes it in, as any read of it does).
      (input, ctx) => checkMessage(ctx, str(input.message_id), { acting: true }),
    );

    // Actions an admin turned off for this mailbox never become tools.
    const off = new Set(account.offActions);
    const prefix = `mail_${slug}_`;
    return [
      search,
      readTool,
      folders,
      ...(attachment ? [attachment] : []),
      draft,
      send,
      reply,
      forward,
      move,
      mark,
      archive,
      trash,
    ].filter((tool) => !off.has(actionOf(tool.name.slice(prefix.length))));
  }

  return {
    name: "mail",
    async tools(ctx) {
      if (!deps.mail?.composio && !deps.mail?.imap) return [];
      const accounts = await orgMailAccounts(ctx.db, ctx.orgId);
      if (accounts.length === 0) return [];
      const slugs = mailSlugs(accounts.filter((a) => a.address));
      const active = accounts.filter((a) => a.status === "active" && connectorFor(deps, a.via));
      if (active.length === 0) return [];
      const authority = ctx.runId ? await runAuthorityById(ctx.db, ctx.orgId, ctx.runId) : null;
      // With nobody behind the run a mailbox serves as its grants say; the right hand uses only its owner's. A run a
      // webhook's calls feed uses nobody's (`fedByWebhook`): anyone holding the address wrote what it reads.
      const personalUse = await personalUseCheck(ctx, authority, {
        nobody: !fedByWebhook(authority),
        rightHandTeam: false,
      });
      const usable = active.filter((a) => personalUse(a.createdByUserId));
      if (usable.length === 0) return [];
      const policies = await agentMailPolicies(
        ctx.db,
        ctx.orgId,
        ctx.agentId,
        usable.map((a) => a.id),
      );
      // A routine's reading feeds this run (`fedByRoutine`): a send always asks a person, whatever the mailbox policy
      // says, since what it read (inbound mail included) can't approve its own sends (ADR 0038).
      const tainted = fedByRoutine(authority);
      return usable.flatMap((a) => {
        const policy = policies.get(a.id);
        if (!policy) return [];
        const askToSend = tainted || !(policy.sendWithoutAsking && policy.allowedRecipients.length > 0);
        return toolsFor(a, slugs.get(a.id) ?? "mailbox", policy, askToSend);
      });
    },
  };
}

/** A mailbox's answer a run's audience can't receive (`withMailbox`): nothing of it is used. */
class MailWithheld extends Error {
  constructor() {
    super(APP_RESULT_WITHHELD);
    this.name = "MailWithheld";
  }
}

/** A send by a run that reached something private (`executeSend`): nothing was sent. */
class MailHeld extends Error {
  constructor() {
    super(BOUNDED_TOOL_REFUSAL);
    this.name = "MailHeld";
  }
}

/** A message the agent's mail policy refuses (`read`): neither taken in nor kept. */
class MailRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailRefused";
  }
}

/**
 * An approved reply or forward on a provider that builds it itself (a native forward, a server-side draft): it can't
 * send exactly what was approved (R8, twenty-seventh round), so nothing is sent.
 */
class MailInexact extends Error {
  constructor() {
    super(
      "This mailbox's provider builds replies and forwards itself, so it can't send exactly the approved email: nothing was sent.",
    );
    this.name = "MailInexact";
  }
}
