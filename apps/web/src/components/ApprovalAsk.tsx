import {
  type Agent,
  type Approval,
  type Member,
  useApprovals,
  useApprovalsDeciding,
  useRoles,
  useRoutineZone,
} from "@agenteschat/client";
import { ownerNameOf } from "@agenteschat/client/lib/agent-owner";
import {
  approvalLine,
  approvalRuns,
  approveAllScope,
  approveAlwaysAlso,
  approveAlwaysOn,
  itemOwnWords,
  type LinePlace,
  runKeys,
} from "@agenteschat/client/lib/approval-card";
import { aheadPhase, approvalEndedAt } from "@agenteschat/client/lib/approval-kind";
import { approvalOriginShort, approvalWords } from "@agenteschat/client/lib/approval-origin";
import {
  type ApprovalWarning,
  approvalChange,
  approvalDetail,
  approvalPlace,
  approvalWarning,
  whereOnCard,
} from "@agenteschat/client/lib/approval-review";
import {
  aheadEndLine,
  approvalAskLine,
  approvalGroupWaitsFor,
  approvalLetter,
  approvalLetterTo,
  approvalOwnerOf,
  approvalTitle,
  approvalWaitsFor,
  decisionOutcome,
  requesterDecidesLine,
} from "@agenteschat/client/lib/approval-words";
import { daysBetween, formatTime, nextLabel, whenAt } from "@agenteschat/client/lib/format";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { Button, cx, type IconName } from "@agenteschat/ui";
import type { TFunction } from "i18next";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AheadLine, ApprovalMore, CancelAhead } from "@/components/ApprovalItem";
import { hasOwnMark } from "@/components/ConnectorIcon";
import { useOrg } from "@/components/org-context";
import { inlineWords, Markdown } from "@/lib/markdown";
import {
  ApproveAll,
  ApproveButton,
  approveAllPartial,
  ConnectorMark,
  ExactAction,
  HeldLine,
  RefuseBox,
  useApprovalVia,
} from "@/pages/ApprovalsPage";
import { type RequestAnswer, RequestCard, RequestResultMark, useExpired } from "./RequestCard";

/** The warning line's icon, by what it warns of. */
const WARNING_ICON: Record<ApprovalWarning, IconName> = {
  production: "alert",
  leaves: "external",
  noUndo: "alert",
  revert: "undo",
  unsent: "mail",
};

/**
 * What a request will do, at a glance (ADR 0273): the action with its object, where it acts (the repository and the
 * service or the app's own tool, or the mailbox an email goes from), the one warning worth saying, and the text it
 * will write.
 */
export function useApprovalGlance(approval: Approval) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const via = useApprovalVia(approval);
  const title = approvalTitle(t, approval);
  // The read draws the service's mark before these words, and a mark alone says nothing: the tool is named beside a
  // place, and a connector even alone; the app's own tool with no place gives no words, so the read draws no line.
  const place = approvalPlace(approval);
  const where = approval.email
    ? t("approval.from", { mailbox: approval.email.from || approval.email.mailbox })
    : [place, place || via.kind === "connector" ? via.name : null].filter(Boolean).join(" · ") || undefined;
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const found = approvalWarning(approval);
  const warning = found
    ? {
        text: tt(
          `approval.warning.${found.warning === "leaves" && isPersonal(org) ? "leavesPersonal" : found.warning}`,
        ),
        icon: WARNING_ICON[found.warning],
        tone: found.tone,
      }
    : undefined;
  // On the card, where it acts only for a connector and only what the title doesn't say (`whereOnCard`): its mark at the
  // text's size before the place, else its name in the words. The app's own tools and a mailbox: nothing.
  const card = approval.email
    ? { card: null, marked: false }
    : whereOnCard(approvalPlace(approval), title, {
        kind: via.kind === "connector" ? "connector" : via.kind === "mail" ? "mail" : "builtin",
        name: via.name,
        logo: hasOwnMark(via.def, via.image),
      });
  return { title, where, card, warning, change: approvalChange(approval) };
}

/** The text a request will write, as the conversation draws it, under what it is ("New description"). */
export function ApprovalChange({ change }: { change: NonNullable<ReturnType<typeof approvalChange>> }) {
  const { t } = useTranslation();
  const tt = t as unknown as (key: string) => string;
  return (
    <div className="rq-change">
      <span className="rq-change__label">{tt(`approval.change.${change.kind}`)}</span>
      <Markdown source={change.text} variant="message" excerpt />
    </div>
  );
}

/**
 * Who a request waits for by name when nobody was named: the person or the role that answers for it (ADR 0085,
 * addendum of 2026-11-21), the request's own first, else its agent's.
 */
export function useOwnerName(approval: Approval | undefined, agent: Agent | undefined, members: Map<string, Member>) {
  const { org } = useOrg();
  const roles = useRoles(org.id).data?.roles;
  if (!approval) return undefined;
  return ownerNameOf(approvalOwnerOf(approval, agent), {
    person: (id) => members.get(id)?.name,
    role: (id) => roles?.find((r) => r.id === id)?.name,
  });
}

/**
 * An approval waiting in the conversation, as a request card: the agent's words, what will happen drawn as an
 * attachment's cover (an email as it will go out), the exact action on its line with the app's
 * mark, "Ver o e-mail" / "Ver detalhes" opening it whole in the preview's place (with where it came from), then one row
 * under the text: Approve (held for high risk), "Agora não" (which asks why, kept as a lesson) and the ⋯ holding
 * "Aprovar sempre" where offered and "Mudar quando perguntar" (`ApprovalMore`). Who can't decide sees who it waits for.
 * Decided, expired or canceled, it is the same card with what it does still on it: who decided and when where the
 * buttons were.
 */
export function ApprovalAsk({
  approval: row,
  agent,
  members,
  who,
  tail,
  summary = false,
}: {
  approval: Approval;
  agent: Agent | undefined;
  members: Map<string, Member>;
  /** Who asks, before the kind (Notificações: the card stands away from its conversation). */
  who?: ReactNode;
  /** After the fuse at the footer's end (the notifications' Remind me later and Done). */
  tail?: ReactNode;
  /** One of a summary's cards: the line over them says what they are, so it has no header and no asking line. */
  summary?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const deciding = useApprovalsDeciding(org.id, [row.id]);
  const known = useApprovals(org.id).data;
  const zone = useRoutineZone(org.id, row.routineId);
  // Past its deadline it has expired, even before the server's event says so.
  const expired = useExpired(row.status === "pending" ? row.expiresAt : null);
  const approval: Approval = expired && row.status === "pending" ? { ...row, status: "expired" } : row;
  const pending = approval.status === "pending";
  const [refusing, setRefusing] = useState(false);
  const why = approvalWords(approval);
  const origin = approvalOriginShort(approval);
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const ownerName = useOwnerName(approval, agent, members);
  const waits = approvalWaitsFor(approval, ownerName);
  const requester = requesterDecidesLine(t, approval);
  const glance = useApprovalGlance(approval);
  const email = approval.email;
  const letter = approvalLetter(approval);
  // What it changes (an email as it goes, the text it writes) stays once decided: what was approved is still there.
  const preview =
    email || letter ? (
      <ApprovalPreview approval={approval} />
    ) : glance.change ? (
      <ApprovalChange change={glance.change} />
    ) : undefined;
  return (
    <RequestCard
      id={approval.id}
      kind="approval"
      agent={agent}
      runId={approval.runId}
      who={who}
      label={t(
        pending
          ? "approval.group"
          : approval.status === "approved"
            ? "approval.groupDone"
            : approval.status === "expired"
              ? "approval.groupExpired"
              : approval.status === "canceled"
                ? "approval.groupCanceled"
                : "approval.groupRefused",
      )}
      mine={approval.canDecide}
      waitingFor={waits ? t("ask.waitingFor", { name: waits }) : t("approval.waitingAdmin")}
      answer={
        pending
          ? undefined
          : approvalAnswer(t, i18n.language, approval, me.user.id, members, approvalLine([approval], known), zone)
      }
      heading={{
        title: glance.title,
        where: glance.card.card ?? undefined,
        mark: glance.card.marked ? <ConnectorMark approval={approval} /> : undefined,
      }}
      // The agent's why under what it will do; a card with no why of its own says nothing generic there.
      lead={pending && !summary ? (why ?? undefined) : undefined}
      warning={pending ? glance.warning : undefined}
      headless={summary}
      preview={preview}
      more={email ? t("approval.seeEmail") : glance.change ? t("approval.seeAll") : t("approval.seeDetails")}
      details={
        <>
          {glance.change && <ApprovalChange change={glance.change} />}
          <ExactAction approval={approval} without={glance.change?.key} />
          {origin && <p className="rq__origin">{tt(origin.key, origin.values)}</p>}
          {requester && <p className="rq__origin">{requester}</p>}
        </>
      }
      body={<AheadLine approval={approval} className="ap-ask__ahead" />}
      actions={
        !pending || !approval.canDecide ? undefined : refusing ? (
          <RefuseBox approval={approval} agent={agent} onCancel={() => setRefusing(false)} />
        ) : (
          <>
            <ApproveButton approval={approval} />
            <Button size="sm" onClick={() => setRefusing(true)}>
              {t("approval.refuse")}
            </Button>
            <ApprovalMore approval={approval} agent={agent} />
          </>
        )
      }
      // No countdown (ADR 0273): when it runs out shows in its details and on the card once it has.
      end={tail}
      what={glance.title}
      locked={deciding}
    />
  );
}

/**
 * How a request ended, for its folded card: who decided ("Approved by you", "Refused by Ana, covering for Bia") in that
 * state's color, when (the card's one time then; an expired one by its deadline, `approvalEndedAt`), when one approved
 * ahead runs or ran and the reason under it, and Cancel while that can still be withdrawn.
 */
function approvalAnswer(
  t: TFunction,
  locale: string,
  approval: Approval,
  meId: string,
  members: Map<string, Member>,
  /** Where it stands among the requests asked before it (`approvalLine`): approved and waiting, it says for what. */
  line: Map<string, LinePlace>,
  /** The zone its routine runs in (`useRoutineZone`): a run's time reads as on the routine's page. */
  zone: string,
): RequestAnswer {
  const ahead = aheadPhase(approval);
  const waitsOn = line.get(approval.id)?.waitsOn;
  const ended = approvalEndedAt(approval);
  const lines = endNotes(t, locale, approval, zone);
  return {
    done: approval.status === "approved",
    refused: approval.status === "refused",
    text: decisionOutcome(t, approval, meId, (id) => members.get(id)?.name),
    time: ended ? endedWords(t, locale, approval, ended) : undefined,
    note: waitsOn ? (
      <HeldLine approval={approval} waitsOn={waitsOn} />
    ) : lines.length > 0 ? (
      lines.map((l) => <p key={l}>{l}</p>)
    ) : undefined,
    action: ahead === "scheduled" && approval.canCancel ? <CancelAhead id={approval.id} /> : undefined,
  };
}

/** What a decided request says under how it ended: when an approved-ahead one runs or ran, and the refusal's reason. */
function endNotes(t: TFunction, locale: string, approval: Approval, zone: string): string[] {
  const ahead = aheadPhase(approval);
  return [
    ahead === "scheduled" && approval.runAt
      ? t("approval.ahead.scheduled", { when: nextLabel(locale, approval.runAt, zone) })
      : ahead === "ran" && approval.executedAt
        ? t("approval.ahead.ran", { when: whenAt(t, locale, approval.executedAt) })
        : aheadEndLine(t, approval),
    approval.reason ? t("approval.reasonLine", { reason: approval.reason }) : null,
  ].filter((l): l is string => Boolean(l));
}

/**
 * What an approval will do, drawn as an attachment's cover: an email as it will go out (its subject, to whom, its
 * words). Only an email: an action's values stay on its line (their names are the tool's own, often English), the
 * whole call under "Ver detalhes".
 */
function ApprovalPreview({ approval }: { approval: Approval }) {
  const { t } = useTranslation();
  const email = approval.email;
  const letter = approvalLetter(approval);
  if (letter) {
    return (
      <div className="rq-mail">
        {letter.subject && <b className="rq-mail__subject">{letter.subject}</b>}
        {approvalLetterTo(t, letter) && <span className="rq-mail__to">{approvalLetterTo(t, letter)}</span>}
        <p className="rq-mail__body">{letter.body}</p>
      </div>
    );
  }
  if (!email) return null;
  return (
    <div className="rq-mail">
      <b className="rq-mail__subject">{email.subject || t("approval.email.noSubject")}</b>
      <span className="rq-mail__to">{email.to.join(", ")}</span>
      {email.body && <p className="rq-mail__body">{email.body}</p>}
    </div>
  );
}

/**
 * When a request ended, as its card says it: the clock on the day it was asked (the conversation's day says that day),
 * else with its day ("ontem 10:30", "12 out").
 */
const endedWords = (t: TFunction, locale: string, approval: Approval, ended: string) =>
  daysBetween(ended, new Date(approval.createdAt)) === 0 ? formatTime(locale, ended) : whenAt(t, locale, ended);

/** "3 pedidos de Ada para Executar sql": a run of requests, said as one. */
const runHead = (t: TFunction, run: Approval[], agent: Agent | undefined) =>
  t("approval.run.head", {
    count: run.length,
    name: agent?.name ?? t("channel.unknownAgent"),
    what: run[0] ? approvalTitle(t, run[0]) : "",
  });

/**
 * Several requests of one agent in one conversation, on one card (the server joins them: `openApprovalCard`).
 * Waiting requests of one kind in a row fold into one run (`approvalRuns`) with "Aprovar todos" and "Ver cada um";
 * a card that is one run is that run, its buttons in the footer. Otherwise each item (or run) is one row: its values
 * and its own buttons at the row's right end, decided ones folded into the list with how they ended, and "Aprovar tudo" /
 * "Agora não para todos" over the ones listed now in the footer, with the earliest deadline's fuse. Someone who may
 * decide only some reads that "Aprovar tudo" covers only those. With every request decided it is the same card, each
 * row saying how it ended, and no footer.
 */
export function ApprovalGroupAsk({
  items,
  agent,
  members,
  who,
  tail,
}: {
  items: Approval[];
  agent: Agent | undefined;
  members: Map<string, Member>;
  /** Who asks, before the kind (Notificações: the card stands away from its conversation). */
  who?: ReactNode;
  /** After the fuse at the footer's end (the notifications' Remind me later and Done). */
  tail?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const deciding = useApprovalsDeciding(
    org.id,
    items.map((a) => a.id),
  );
  const known = useApprovals(org.id).data;
  // Which runs are unfolded, by `runKeys`: one stays open while its requests are decided, the card reshaping or not.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const first = items[0];
  const ownerName = useOwnerName(first, agent, members);
  if (!first) return null;
  const waiting = items.filter((a) => a.status === "pending");
  const decider = waiting.find((a) => a.canDecide);
  const mine = Boolean(decider);
  const waits = approvalGroupWaitsFor(items, ownerName);
  const leadItem = waiting[0] ?? first;
  const why = approvalWords(leadItem);
  const always = approveAlwaysOn(items);
  const partial = approveAllPartial(t, items, waits);
  const runs = approvalRuns(items);
  const keys = runKeys(runs);
  const line = approvalLine(items, known);
  // One time on the card: while anything waits, when it was asked (its top line); once every request ended with a time
  // of its own, each says it and the asked time leaves.
  const dated = waiting.length === 0 && items.every((a) => approvalEndedAt(a));
  const [only] = runs;
  const one = runs.length === 1 && only && only.length > 1 ? only : null;
  const isOpen = (key = "") => opened.has(key);
  const setOpen = (key = "", open: boolean) =>
    setOpened((o) => {
      const next = new Set(o);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  const item = (a: Approval, inRun: boolean) => (
    <GroupItem
      key={a.id}
      approval={a}
      lead={leadItem}
      always={!inRun && always.has(a.id)}
      also={approveAlwaysAlso(items, a)}
      place={line.get(a.id)}
      dated={dated}
      agent={agent}
      members={members}
    />
  );
  return (
    <RequestCard
      id={first.id}
      kind="approval"
      agent={agent}
      runId={first.runId}
      who={who}
      label={t("approval.group")}
      mine={mine}
      ended={dated ? "dated" : waiting.length === 0}
      waitingFor={waits ? t("ask.waitingFor", { name: waits }) : t("approval.waitingAdmin")}
      lead={why ?? approvalAskLine(t, mine, waiting.length || items.length)}
      object={one ? { title: runHead(t, one, agent), more: t("approval.run.show") } : undefined}
      open={one ? isOpen(keys[0]) : undefined}
      onOpenChange={one ? (open) => setOpen(keys[0], open) : undefined}
      body={
        <>
          {one ? (
            isOpen(keys[0]) && <ul className="rq__items">{one.map((a) => item(a, true))}</ul>
          ) : (
            <ul className="rq__items">
              {runs.map((run, i) =>
                run.length > 1 && run[0] ? (
                  <RunItem
                    key={keys[i]}
                    run={run}
                    items={items}
                    always={always}
                    agent={agent}
                    open={isOpen(keys[i])}
                    onOpenChange={(open) => setOpen(keys[i], open)}
                  >
                    {run.map((a) => item(a, true))}
                  </RunItem>
                ) : (
                  run[0] && item(run[0], false)
                ),
              )}
            </ul>
          )}
          {partial && <p className="rq__note">{partial}</p>}
        </>
      }
      actions={
        one ? (
          <RunActions run={one} items={items} always={always} agent={agent} />
        ) : approveAllScope(items).ids.length > 1 ? (
          <ApproveAll items={items} />
        ) : undefined
      }
      // No countdown (ADR 0273).
      end={tail}
      what={one ? runHead(t, one, agent) : approvalAskLine(t, mine, waiting.length)}
      locked={deciding}
    />
  );
}

/**
 * A run's decision: "Aprovar todos", "Agora não para todos", then its ⋯: "Aprovar sempre" where its kind offers it and
 * "Mudar quando perguntar".
 */
function RunActions({
  run,
  items,
  always,
  agent,
}: {
  run: Approval[];
  items: Approval[];
  always: Set<string>;
  agent: Agent | undefined;
}) {
  const { t } = useTranslation();
  const lead = run.find((a) => always.has(a.id) && a.canDecide);
  const decider = lead ?? run.find((a) => a.status === "pending" && a.canDecide);
  return (
    <>
      <ApproveAll items={run} label={t("approval.run.approve")} />
      {decider && (
        <ApprovalMore
          approval={decider}
          agent={agent}
          always={Boolean(lead)}
          also={approveAlwaysAlso(items, decider)}
        />
      )}
    </>
  );
}

/** A run among other requests on a card: said as one, its buttons under it, "Ver cada um" unfolding its requests. */
function RunItem({
  run,
  items,
  always,
  agent,
  open,
  onOpenChange,
  children,
}: {
  run: Approval[];
  items: Approval[];
  always: Set<string>;
  agent: Agent | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const first = run[0];
  if (!first) return null;
  return (
    <li className="rq__item rq__run ac-actline" data-status="pending">
      <div className="rq__well">
        <span className="rq__wt">
          <b>{runHead(t, run, agent)}</b>
          <button type="button" className="rq__more" aria-expanded={open} onClick={() => onOpenChange(!open)}>
            {t("approval.run.show")}
          </button>
        </span>
      </div>
      <div className="rq__item-acts">
        <RunActions run={run} items={items} always={always} agent={agent} />
      </div>
      {open && <ul className="rq__items">{children}</ul>}
    </li>
  );
}

/**
 * One request on a shared card, one row: its title, then where it acts in words (`approvalDetail`: a connector's place
 * after its mark at the text's size, else its service's name; never the values it runs with, which "See details" shows),
 * its own why and origin where they differ from the card's lead, "See details" under them, and its own decision at the
 * row's right end while it waits, its ⋯ holding "Always approve" on the first of its kind. Decided, it folds to its title and how it
 * ended in that state's color, with when once the card is `dated`.
 */
function GroupItem({
  approval,
  lead,
  always,
  also,
  place,
  dated,
  agent,
  members,
}: {
  approval: Approval;
  lead: Approval;
  always: boolean;
  also: string[];
  /** Where it stands on the card: an approved one runs after what the agent asked before it (`approvalLine`). */
  place: LinePlace | undefined;
  /** Every request on the card ended with a time of its own: each says it (the card's one time then). */
  dated: boolean;
  agent: Agent | undefined;
  members: Map<string, Member>;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const zone = useRoutineZone(org.id, approval.routineId);
  const via = useApprovalVia(approval);
  const [refusing, setRefusing] = useState(false);
  const [open, setOpen] = useState(false);
  const email = approval.email;
  const title = approvalTitle(t, approval);
  const detail = approvalDetail(approval, { title, service: via.name }) || undefined;
  // A connector's mark at the text's size before where it acts, when it has one of its own (else its name says it).
  const marked = via.kind === "connector" && hasOwnMark(via.def, via.image) && Boolean(detail);
  const pending = approval.status === "pending";
  const own = itemOwnWords(approval, lead);
  const ahead = aheadPhase(approval);
  const runAt = approval.runAt ? nextLabel(i18n.language, approval.runAt, zone) : "";
  const tt = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const letter = approvalLetter(approval);
  if (!pending) {
    const ended = dated ? approvalEndedAt(approval) : null;
    // Replaced by the agent's newer request for the same action, on the card under it: quiet, nothing to do about it.
    const replaced = approval.status === "canceled" && Boolean(approval.supersededById);
    // As the card of one says it, unless something before it holds it (that line says why).
    const notes = replaced || place?.waitsOn ? [] : endNotes(t, i18n.language, approval, zone);
    return (
      <li
        className={cx("rq__item rq__item--done ac-actline", replaced && "rq__item--replaced")}
        data-status={approval.status}
      >
        <div className="rq__well">
          <span className="rq__wt">
            <b>{title}</b>
          </span>
        </div>
        <div
          className="rq__result"
          data-tone={approval.status === "approved" ? "ok" : approval.status === "refused" ? "danger" : undefined}
        >
          <p className="rq__result-line ac-iconline">
            <RequestResultMark done={approval.status === "approved"} refused={approval.status === "refused"} />
            <span>
              <span className="rq__result-text">
                {decisionOutcome(t, approval, me.user.id, (id) => members.get(id)?.name)}
              </span>
              {ended && (
                <>
                  {" · "}
                  <span className="rq__result-time">{endedWords(t, i18n.language, approval, ended)}</span>
                </>
              )}
              {!replaced && !place?.waitsOn && (approval.result?.notRunAfter || approval.result?.notRunReason)
                ? ` · ${t("approval.line.notRun")}`
                : null}
            </span>
          </p>
          {notes.length > 0 && (
            <div className="rq__result-note">
              {notes.map((l) => (
                <p key={l}>{l}</p>
              ))}
            </div>
          )}
          {!replaced && (place?.waitsOn || (ahead === "scheduled" && approval.canCancel)) && (
            <div className="rq__result-acts ac-acts">
              {place?.waitsOn && <HeldLine approval={approval} waitsOn={place.waitsOn} />}
              {ahead === "scheduled" && approval.canCancel && <CancelAhead id={approval.id} />}
            </div>
          )}
        </div>
      </li>
    );
  }
  return (
    <li className="rq__item ac-actline" data-status={approval.status}>
      <div className="rq__well">
        <span className="rq__wt">
          <b>{title}</b>
          {detail && (
            <small className={marked ? "rq__where ac-iconline" : undefined}>
              {marked && (
                <span className="rq__where-mark">
                  <ConnectorMark approval={approval} />
                </span>
              )}
              <span>{inlineWords(detail, "it-d")}</span>
            </small>
          )}
          {letter && (
            <span className="rq-letter">
              {letter.subject && <b className="rq-letter__subject">{letter.subject}</b>}
              {approvalLetterTo(t, letter) && <small className="rq-letter__to">{approvalLetterTo(t, letter)}</small>}
              <span className="rq-letter__body">{letter.body}</span>
            </span>
          )}
          {own.why && <small className="rq__item-why">{inlineWords(own.why, "it-w")}</small>}
          {own.origin && <small className="rq__item-why">{tt(own.origin.key, own.origin.values)}</small>}
          {runAt && ahead === "asking" && (
            <small className="rq__item-why">{t("approval.ahead.line", { when: runAt })}</small>
          )}
          {/* Under its words: the row's right end holds its decision. */}
          <button type="button" className="rq__more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {email ? t("approval.seeEmail") : t("approval.seeDetails")}
          </button>
        </span>
      </div>
      {approval.canDecide && !refusing && (
        <div className="rq__item-acts">
          <ApproveButton approval={approval} />
          <Button size="sm" onClick={() => setRefusing(true)}>
            {t("approval.refuse")}
          </Button>
          <ApprovalMore approval={approval} agent={agent} also={also} always={always} />
        </div>
      )}
      {open && (
        <div className="rq__details">
          <ExactAction approval={approval} />
        </div>
      )}
      {refusing && <RefuseBox approval={approval} agent={agent} onCancel={() => setRefusing(false)} />}
    </li>
  );
}
