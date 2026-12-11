import type { Agent } from "@agenteschat/client";
import { askKindWords } from "@agenteschat/client/lib/approval-words";
import { choiceOfKey } from "@agenteschat/client/lib/choices";
import {
  actionTone,
  ButtonTint,
  cx,
  EventPill,
  EventPillMore,
  Icon,
  type IconName,
  InfoHint,
  Locked,
  Spinner,
  useMorph,
} from "@agenteschat/ui";
import type { TFunction } from "i18next";
import {
  createContext,
  type FormEvent,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { lookOf } from "@/lib/look";
import { inlineWords } from "@/lib/markdown";
import { AgentAvatar } from "./AgentAvatar";
import { CardSky, colorOf } from "./Sky";
import "./request-card.css";

/**
 * What an agent can ask of a person in the conversation: each says so in the card's header and in the bar.
 * "location": the person's location, shared once (`ask_location`); "proposal": a change to the workspace's context or
 * an agent's instructions; "agent": a new agent; "code": a code session for a change asked in the chat (ADR 0215 §11).
 */
export type RequestKind =
  | "approval"
  | "secret"
  | "question"
  | "location"
  | "browser"
  | "desktop"
  | "proposal"
  | "agent"
  | "team"
  | "firstTask"
  | "code";

/**
 * The kinds where an agent asks a person for something: in a message such a card is one of its bubbles, as wide as its
 * words (request-card.css `.rq--ask`). The others (a proposal, a team, a code session) hold wider things and keep the
 * card's width.
 */
const ASKS: ReadonlySet<RequestKind> = new Set<RequestKind>([
  "approval",
  "secret",
  "question",
  "location",
  "browser",
  "desktop",
]);

/**
 * What a decided request asked, in the past tense ("Asked for your approval"): of the viewer only when it was theirs
 * to answer, else said of no one ("Asked for approval"). A kind with no past of its own (a first task) keeps its words.
 */
const askedWords = (t: TFunction, kind: RequestKind, theirs: boolean) =>
  (t as unknown as (keys: string[]) => string)(
    theirs
      ? [`ask.kindDone.${kind}`, `ask.kind.${kind}`]
      : [`ask.kindDoneOther.${kind}`, `ask.kindDone.${kind}`, `ask.kindOther.${kind}`, `ask.kind.${kind}`],
  );

/**
 * A request waiting for the viewer, as its card registers it: the bar above the composer says it. `runId`: the run that
 * asked, null when the card doesn't know it.
 */
export type PendingAsk = { id: string; kind: RequestKind; agentId: string; runId: string | null; what: string };

/** The same request, said the same way: nothing for the bar to redraw. */
export const sameAsk = (a: PendingAsk | undefined, b: PendingAsk | undefined) =>
  a?.id === b?.id && a?.kind === b?.kind && a?.agentId === b?.agentId && a?.runId === b?.runId && a?.what === b?.what;

/**
 * The request cards waiting for the viewer in one conversation's scroller, by their root element. A card puts
 * itself here while it waits for the viewer and takes itself out after; the bar above the composer watches them
 * (`useAsksOutOfView`), so nothing has to scan the rows while an agent writes.
 */
export function createAskRegistry() {
  const cards = new Map<HTMLElement, PendingAsk>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    cards: cards as ReadonlyMap<HTMLElement, PendingAsk>,
    put(el: HTMLElement, ask: PendingAsk) {
      if (sameAsk(cards.get(el), ask)) return;
      cards.set(el, ask);
      changed();
    },
    drop(el: HTMLElement) {
      if (cards.delete(el)) changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type AskRegistry = ReturnType<typeof createAskRegistry>;

const AskRegistryContext = createContext<AskRegistry | null>(null);

/**
 * Around one conversation's scroller, and only it: a card anywhere else (a panel beside it, a dialog) would
 * never read as in view there. Without one, a card registers nothing.
 */
export const AskRegistryProvider = AskRegistryContext.Provider;

const NO_ASKS: readonly PendingAsk[] = [];

/**
 * Every request card in this conversation waiting for the viewer, in view or not: the divider and the bar say "esperando
 * sua aprovação" from them before the conversation's list hears the agent stopped. `registry`: one read from outside the
 * scroller (the bar); without it, the scroller's own.
 */
export function usePendingAsks(registry?: AskRegistry): readonly PendingAsk[] {
  const around = useContext(AskRegistryContext);
  const source = registry ?? around;
  const [asks, setAsks] = useState<readonly PendingAsk[]>(NO_ASKS);
  useEffect(() => {
    if (!source) return;
    const read = () =>
      setAsks((before) => {
        const now = [...source.cards.values()];
        return now.length === before.length && now.every((a, i) => sameAsk(a, before[i])) ? before : now;
      });
    read();
    return source.subscribe(read);
  }, [source]);
  return asks;
}

/**
 * What waits on the viewer from `agentId` here: an approval, or anything else to answer; null when nothing. With
 * `runId` (a hand-off's run, as its list says), only a card of that run: another run of the agent's is not its wait.
 */
export function askOf(
  asks: readonly PendingAsk[],
  agentId: string,
  runId?: string | null,
): { ask: PendingAsk; on: "approval" | "answer" } | null {
  const ask = asks.find((a) => a.agentId === agentId && (!runId || a.runId === runId));
  return ask ? { ask, on: ask.kind === "approval" ? "approval" : "answer" } : null;
}

/** setTimeout's longest wait (about 24.8 days): a later deadline is waited for in steps. */
const LONGEST_WAIT = 2_147_483_647;

/**
 * Whether `expiresAt` has passed, drawn again the moment it does (one timer for that moment, no clock), so a
 * request stops waiting on time even when no event says it expired. None: no deadline.
 */
export function useExpired(expiresAt: string | null | undefined) {
  const end = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const passed = Date.now() >= end;
  const [, redraw] = useState(0);
  useEffect(() => {
    if (Number.isNaN(end) || passed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      const ms = end - Date.now();
      // A timer may fire a little early: it waits out the rest.
      if (ms > 0) timer = setTimeout(wait, Math.min(ms, LONGEST_WAIT));
      else redraw((n) => n + 1);
    };
    wait();
    return () => clearTimeout(timer);
  }, [end, passed]);
  return passed;
}

/**
 * A message that is only this request (an approval, a question, a secret): in bubbles the card is the message's bubble
 * and its name (`who`) leads the card's first line. That line says no time while it waits (it reads as a message, not a
 * form); once it ends with a time of its own, the row's time leaves (one time, ADR 0273, addendum of 2026-12-03).
 * Null elsewhere: a request under words, a grouped row, Compact, a card away from its conversation.
 */
export type RequestHead = { who: ReactNode | null };
export const RequestHeadContext = createContext<RequestHead | null>(null);

/** How a request ended, where its fields and buttons were: the card keeps its box, its words and its object. */
export type RequestAnswer = {
  /** It went through: said in green on a card that folds (`heading`). */
  done: boolean;
  /** A person refused it: said in red on a card that folds. Neither (canceled, expired): said quietly. */
  refused?: boolean;
  /** How it ended and who did it ("Você respondeu: X", "Aprovado por Ana"). */
  text: ReactNode;
  /** When. */
  time?: string;
  /** A quiet line under it (when one approved ahead runs, a save that failed). */
  note?: ReactNode;
  /** What can still be done about it (Desfazer, Cancelar): small ghost buttons. */
  action?: ReactNode;
};

/**
 * One card for every request an agent makes in the conversation, read as one of its messages, so each reads the same
 * way and its decision sits in the same place: the agent's sky, light, across its top; a first line with its face and
 * what it asks in words ("Asks for your approval"; the face only where the row shows none beside the card); the agent's
 * own words at a message's size; then what it asks for, quieter (its title and one muted line: `heading`, or `object`
 * with "See …" under its words opening it whole); what will happen drawn edge to edge (its preview, as an attachment's
 * cover); anything to fill in; and the decision under them on the left. Someone else decides: who, in the decision's
 * place. One surface, the bubbles' fill: nothing inside has a background of its own. Never a big title: what it asks
 * reads as the agent's words.
 *
 * Decided (`answer`), it is the same card: its first line says it in the past ("Asked for your approval"), what was
 * asked stays to read, and one line of how it ended, who did it and when, in that state's color, takes the buttons'
 * place. A card with a `heading` (an approval, a secret) keeps what it is about (its title, where it acts, its preview
 * and "See …", so what was decided is still there to read) and drops what asked (the agent's why, the warning, the
 * buttons).
 *
 * While it waits for the viewer it registers with its conversation (`AskRegistryProvider`), so the bar above the
 * composer can say it waits while it is out of view; `data-ask-id` lets "Ver" find it and bring it back.
 */
export function RequestCard({
  id,
  kind,
  agent,
  runId = null,
  label,
  mine: waitsOnMe,
  waitingFor,
  who,
  asker,
  source,
  close,
  lead,
  heading,
  warning,
  more,
  headless = false,
  preview,
  object,
  details,
  open: openProp,
  onOpenChange,
  body,
  actions,
  end,
  what,
  onSubmit,
  muted = false,
  locked = false,
  answer,
  ended: over = false,
}: {
  id: string;
  kind: RequestKind;
  agent: Agent | undefined;
  /** The run that asked: a hand-off's bar and divider know their run's card by it. */
  runId?: string | null;
  /** The group's accessible name. */
  label: string;
  /**
   * The viewer can answer it: its first line says it asks them (and the bar may bring it back). Kept once it ended, so
   * the first line still says it asked them.
   */
  mine: boolean;
  /** Who it waits for when it isn't the viewer. */
  waitingFor?: string;
  /** Who asks, before the kind ("Ada · Pergunta"), where the card stands away from its conversation. */
  who?: ReactNode;
  /** Another agent than the conversation's own asks here (work handed to it): "Atlas asks you". */
  asker?: string;
  /** Where it was asked, after the kind ("Thread · #eng"), where the card stands away from its conversation. */
  source?: ReactNode;
  /** A close at the first line's end (a choice card's ×, ADR 0124: folds it for this reader, declines nothing). */
  close?: ReactNode;
  /**
   * The agent's own words, at a message's size: what it asks (a question), or why (an approval, a secret: three lines
   * at most). None on a card whose object says it all (one of a summary's).
   */
  lead?: ReactNode;
  /**
   * What it asks for, under the agent's words, quieter (an approval's action, a secret's key, ADR 0273): its title,
   * then where it acts, after the service's `mark` at the text's size (never a tile). Decided, the card folds to it and
   * how it ended.
   */
  heading?: { title: ReactNode; where?: ReactNode; mark?: ReactNode };
  /** The one warning worth saying before deciding (production, leaving the company), on a line of its own. */
  warning?: { text: ReactNode; icon: IconName; tone: "warn" | "quiet" };
  /** "Ver …" right under the preview, with no object line: it opens `details` in the preview's place. */
  more?: string;
  /** One of several cards under a line that already says what they are: no first line of its own. */
  headless?: boolean;
  /**
   * What will happen, drawn edge to edge between hairlines above the object's line (an email as it will go out, an
   * action's values): its start, fading at the foot. "Ver …" replaces it with the whole thing.
   */
  preview?: ReactNode;
  /** The thing it is about, in two quiet lines with a logo; `more` labels the button that opens `details`. */
  object?: { logo?: ReactNode; title: ReactNode; detail?: ReactNode; more?: string };
  /** What "Ver …" opens: the whole action (an email as the email), the change, where it came from. */
  details?: ReactNode;
  /** Controlled "Ver …" (otherwise the card keeps it); with no `details`, what it opens lives outside the card. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Anything to fill in before deciding (a secret's field), above the decision. */
  body?: ReactNode;
  /** The decision, primary first. Without it (and without `end`) the card has no footer. */
  actions?: ReactNode;
  /** The footer's right end, after the decision (a question's Skip). Nothing counts down there (ADR 0273). */
  end?: ReactNode;
  /** The object's short title, for the bar ("Enviar e-mail"). */
  what: string;
  /** Its field and footer are a form (a secret): Enter sends it. */
  onSubmit?: () => void;
  /** Overtaken (a newer card took its place): drawn quiet, nothing to do. */
  muted?: boolean;
  /** Its decision is on its way or can't be made any more: what is filled in and clicked turns off, "Ver …" stays. */
  locked?: boolean;
  /** Decided: how it ended takes the place of `actions` and `end`; `body` is then what stays to read. */
  answer?: RequestAnswer;
  /**
   * Decided with nothing to say in the footer (a card of several requests: each row says how it ended). `"dated"`:
   * each says when too, so the message's own time leaves, as it does once a card of one request ends with its time.
   */
  ended?: boolean | "dated";
}) {
  const { t, i18n } = useTranslation();
  const registry = useContext(AskRegistryContext);
  const head = useContext(RequestHeadContext);
  const root = useRef<HTMLDivElement>(null);
  const agentId = agent?.id ?? "";
  const ended = Boolean(over) || Boolean(answer);
  // Nothing waits on the viewer once it is decided.
  const mine = waitsOnMe && !ended;
  // Answered, it glides from its last height to the new one as its waiting look fades out over it, also when the
  // answered card is another instance (its caller's branches differ): the same request's id carries it over.
  useMorph(root, { key: id, live: !ended });
  // Waiting for the viewer: in the conversation's list, with what the bar says (kept current in place).
  useEffect(() => {
    const el = root.current;
    if (registry && mine && el) registry.put(el, { id, kind, agentId, runId, what });
  }, [registry, mine, id, kind, agentId, runId, what]);
  useEffect(() => {
    const el = root.current;
    if (!registry || !mine || !el) return;
    return () => registry.drop(el);
  }, [registry, mine]);
  const [openSelf, setOpenSelf] = useState(false);
  const open = openProp ?? openSelf;
  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setOpenSelf(next);
    onOpenChange?.(next);
  };
  // Someone else decides. A card with a heading (an approval, a secret) says who where the buttons would be, at its
  // left as the rest of its words (ADR 0273, addendum of 2026-12-03); the others at the first line's end.
  const waitsOnOther = !mine && !ended && Boolean(waitingFor);
  const waits =
    waitsOnOther && heading && waitingFor ? (
      <span className="rq__waits">{waitingFor.charAt(0).toLocaleUpperCase(i18n.language) + waitingFor.slice(1)}</span>
    ) : null;
  const waitsOnTop = waitsOnOther && !heading;
  // Decided, how it ended takes the buttons' place: one line in its state's color.
  const foot = answer ? (
    <RequestResult answer={answer} />
  ) : (
    (actions || end || waits) && (
      <div className="rq__foot ac-tailrow">
        {/* An agent asking a person: its main action in the agent's deep tone, the others their words alone. */}
        <ButtonTint color={ASKS.has(kind) ? actionTone(colorOf(agent)) : null}>
          {actions ?? waits}
          {end && <span className="rq__end ac-tail">{end}</span>}
        </ButtonTint>
      </div>
    )
  );
  // Decided, a card with a heading keeps what it is about and folds away what asked; how it ended takes the buttons'
  // place.
  const folded = Boolean(heading && answer);
  const fill = folded ? null : (
    <Locked when={locked}>
      {body}
      {foot}
    </Locked>
  );
  // A message that is only this request, ended with a time of its own (each request's, on a card of several:
  // `ended="dated"`): that time says when, and the message's own leaves (request-card.css).
  const dated = Boolean(head && ended && (answer?.time || over === "dated"));
  // What it asks, in words: of the viewer while it waits on them, in the past once decided.
  const kindWords = ended
    ? askedWords(t, kind, waitsOnMe)
    : asker && mine
      ? t("chat.request.asksYou", { name: asker })
      : askKindWords(t, kind, mine);
  const topLine = !headless || waitsOnTop;
  const inner = (
    <>
      <CardSky color={colorOf(agent)} seeThrough />
      {topLine && (
        // The agent's face and what it asks, in one quiet line (the face hidden where the row shows it beside the
        // card): the message's name first in bubbles, who asks and where it was asked around the kind away from its
        // conversation, then at its end who else decides (on a card with no heading). No time.
        <div className="rq__head">
          {!headless && (
            <AgentAvatar
              appearance={lookOf(agent)}
              name={agent?.name ?? ""}
              size="sm"
              className="rq__face"
              state={mine ? "waiting" : undefined}
            />
          )}
          {head?.who && <span className="rq__name">{head.who}</span>}
          {!headless && (
            <span className="rq__kind">
              {who && (
                <>
                  <span className="rq__who">{who}</span>
                  {" · "}
                </>
              )}
              {kindWords}
              {source && (
                <span className="rq__source">
                  {" · "}
                  {source}
                </span>
              )}
            </span>
          )}
          {/* Who else it waits for; waiting for me needs no words (the buttons say it). */}
          {waitsOnTop && <span className="rq__state rq__state--other">{waitingFor}</span>}
          {close && <span className="rq__close ac-acts">{close}</span>}
        </div>
      )}
      {!folded && lead != null && lead !== "" && (
        <p className={heading ? "rq__why" : "rq__lead"}>{inlineWords(lead, "rq")}</p>
      )}
      {heading && (
        <div className="rq__heading">
          <b>{heading.title}</b>
          {heading.where && (
            // The service's mark at the text's size on the words' first line, also when they wrap (the kit's icon line).
            <span className={cx("rq__where", heading.mark ? "ac-iconline" : undefined)}>
              {heading.mark && <span className="rq__where-mark">{heading.mark}</span>}
              <span>{heading.where}</span>
            </span>
          )}
        </div>
      )}
      {!folded && warning && (
        <p className="rq__warning ac-iconline" data-tone={warning.tone}>
          <Icon name={warning.icon} size={14} />
          <span>{warning.text}</span>
        </p>
      )}
      {preview && !(open && details) && <div className="rq__preview">{preview}</div>}
      {more && !object && (details || onOpenChange) && (
        <RequestMore open={open} onClick={toggle}>
          {more}
        </RequestMore>
      )}
      {object && (
        <div className="rq__well">
          {object.logo && <span className="rq__logo">{object.logo}</span>}
          {/* "Ver …" under the words, never a column beside them that would squeeze them. */}
          <span className="rq__wt">
            <b>{object.title}</b>
            {object.detail && <small>{inlineWords(object.detail, "rq-d")}</small>}
            {object.more && (details || onOpenChange) && (
              <RequestMore open={open} onClick={toggle}>
                {object.more}
              </RequestMore>
            )}
          </span>
        </div>
      )}
      {open && details && (
        <div className="rq__details">
          <Locked when={locked}>{details}</Locked>
        </div>
      )}
      {answer && folded && <RequestResult answer={answer} />}
      {onSubmit ? (
        // Only what is filled in and sent is the form (laid out as if it weren't there).
        <form
          className="rq__form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          {fill}
        </form>
      ) : (
        fill
      )}
    </>
  );
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group inside a message, not a fieldset
    <div
      ref={root}
      className={cx(
        "rq",
        // An agent asking a person: in a message, one of its bubbles.
        ASKS.has(kind) && "rq--ask",
        muted && "rq--muted",
        ended && "rq--ended",
        heading && "rq--headed",
        folded && "rq--folded",
        // The message's only part: in bubbles, its bubble.
        head && "rq--alone",
        // It ended with a time of its own: the message's leaves (in the other looks, its name line's).
        dated && "rq--dated",
      )}
      role="group"
      aria-label={label}
      data-ask-id={ended ? undefined : id}
      data-ask-kind={kind}
      data-ask-mine={mine ? "" : undefined}
    >
      {inner}
    </div>
  );
}

/** "Ver …": opens what a request holds back; its arrow turns while it is open. */
export function RequestMore({ open, onClick, children }: { open: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="rq__more" aria-expanded={open} onClick={onClick}>
      {children}
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="m4.5 2.5 3.5 3.5-3.5 3.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    </button>
  );
}

/**
 * How a request ended, in the buttons' place: its mark and its words in that state's color (a check in green when it
 * went through, a cross in red when a person refused it, a dash, quiet, when it was canceled or ran out), then when it
 * ended; a quiet line under them (when one approved ahead runs, the reason), then what can still be done about it.
 */
function RequestResult({ answer }: { answer: RequestAnswer }) {
  return (
    <div className="rq__result" data-tone={answer.done ? "ok" : answer.refused ? "danger" : undefined}>
      <p className="rq__result-line ac-iconline">
        <RequestResultMark done={answer.done} refused={answer.refused} />
        {/* The words and when, wrapping as one. */}
        <span>
          <span className="rq__result-text">{answer.text}</span>
          {answer.time && (
            <>
              {" · "}
              <span className="rq__result-time">{answer.time}</span>
            </>
          )}
        </span>
      </p>
      {answer.note && <div className="rq__result-note">{answer.note}</div>}
      {answer.action && <div className="rq__result-acts ac-acts">{answer.action}</div>}
    </div>
  );
}

/**
 * The mark that starts how a request ended, in its line's color: a check when it went through, a cross when a person
 * refused it, a dash when it was canceled or ran out.
 */
export function RequestResultMark({ done, refused = false }: { done: boolean; refused?: boolean }) {
  return (
    <Icon
      name={done ? "check" : refused ? "close" : "dash"}
      size={16}
      className="rq__result-mark"
      data-done={done || undefined}
    />
  );
}

/**
 * A decided request: no card, one event pill in the conversation (`EventPill`). A pixel mark (a square when it went
 * through, a short bar when it was refused, expired or not applied), its words, its time, and its actions in the
 * frame: "Ver …" opens the rest under it.
 */
export function RequestDone({
  done,
  label,
  more,
  action,
  time,
  note,
  morphKey,
  children,
}: {
  /** It went through. */
  done: boolean;
  /** The group's accessible name. */
  label: string;
  /** What the pill leaves out, and the action that opens it. */
  more?: { label: string; content: ReactNode };
  /** Its own actions (Desfazer, Cancelar): `EventPillAction`s. */
  action?: ReactNode;
  /** When it was decided. */
  time?: string;
  /** A quiet line under the pill (when one approved ahead runs, when it ran): a long time never squeezes the words. */
  note?: ReactNode;
  /** The same key as the `RequestOpen` it replaces: it glides and fades from it. */
  morphKey?: string;
  /** The words: what it was and how it ended. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const actions =
    action || more ? (
      <>
        {action}
        {more && (
          <EventPillMore open={open} onClick={() => setOpen((v) => !v)}>
            {more.label}
          </EventPillMore>
        )}
      </>
    ) : undefined;
  return (
    <EventPill
      className="rq-done"
      morphKey={morphKey}
      role="group"
      aria-label={label}
      mark={
        <span className="rq-done__mark" data-done={done || undefined} aria-hidden="true">
          <span />
        </span>
      }
      time={time}
      actions={actions}
      below={
        note || (open && more) ? (
          <>
            {note && <p className="rq-done__note">{note}</p>}
            {open && more && <div className="rq__details">{more.content}</div>}
          </>
        ) : undefined
      }
    >
      <span className="rq-done__text">{children}</span>
    </EventPill>
  );
}

/**
 * A request still waiting, as the same event pill it becomes once decided (`RequestDone`): its words in ink, and
 * - waiting for the viewer (`mine`): the pulsing pixel square (`WaitMark`) and what it asks for as the `primary`
 *   `EventPillAction` ("Connect", "Continue now"), the other actions plain after it;
 * - waiting for someone else (or for something, a computer): a quiet icon and no primary action.
 * Its words stay one sentence: a why, what a proposal gives or a command go under the frame (`below`), or behind
 * "See details" (`more`). Never a card inside it.
 */
export function RequestOpen({
  mine,
  icon = "clock",
  label,
  action,
  more,
  below,
  time,
  children,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  /** It waits for the viewer: the pulsing mark, and its main action is `primary`. */
  mine: boolean;
  /** The quiet mark while it waits for someone else. */
  icon?: IconName;
  /** The group's accessible name (its sentence when that is plain text). */
  label?: string;
  /** Its `EventPillAction`s, the main one first. */
  action?: ReactNode;
  /** What the pill leaves out, and the action that opens it. */
  more?: { label: string; content: ReactNode };
  /** Always under the frame: the why, what it gives, who may decide. */
  below?: ReactNode;
  time?: string;
  /** The same key as the `RequestDone` that takes its place once decided. */
  morphKey?: string;
  /** The one sentence: what it asks. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const actions =
    action || more ? (
      <>
        {action}
        {more && (
          <EventPillMore open={open} onClick={() => setOpen((v) => !v)}>
            {more.label}
          </EventPillMore>
        )}
      </>
    ) : undefined;
  const under =
    below || (open && more) ? (
      <>
        {open && more && <div className="rq__details">{more.content}</div>}
        {below && <div className="rq-open__below">{below}</div>}
      </>
    ) : undefined;
  return (
    <EventPill
      waiting
      className={className ? `rq-open ${className}` : "rq-open"}
      role="group"
      aria-label={label ?? (typeof children === "string" ? children : undefined)}
      mark={mine ? <WaitMark /> : <Icon name={icon} size={14} />}
      time={time}
      actions={actions}
      below={under}
      {...rest}
    >
      {children}
    </EventPill>
  );
}

/**
 * A card that says one thing and offers its way out, with no request behind it (a plan to pick, an AI to connect, a
 * screen to open): the request card's surface with a title and its detail behind the ⓘ beside it, or the agent's own
 * words leading it (`lead`), one sentence, and the footer's buttons, the main one first.
 */
export function RequestNote({
  agent,
  title,
  lead,
  label = title,
  hint,
  actions,
  children,
}: {
  agent: Agent | undefined;
  /** In the app's words. */
  title?: string;
  /** The agent's own words at a message's size (an offer's why): what a card with no title leads with. */
  lead?: string;
  /** The group's accessible name: its title by default. */
  label?: string;
  /** Behind the ⓘ beside the title: plain sentences only. */
  hint?: ReactNode;
  /** The footer's kit buttons: one primary, the others ghosts. */
  actions?: ReactNode;
  /** The one sentence. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group inside a message, not a fieldset
    <div className="rq rq--note" role="group" aria-label={label}>
      <CardSky color={colorOf(agent)} seeThrough />
      {title && (
        <p className="rq__title">
          <span className="ac-hintline">
            <b>{title}</b>
            {hint && <InfoHint name={t("common.about", { label: title })}>{hint}</InfoHint>}
          </span>
        </p>
      )}
      {lead && <p className="rq__lead">{inlineWords(lead, "rq")}</p>}
      {children && <p className="rq__note">{children}</p>}
      {actions && <div className="rq__foot">{actions}</div>}
    </div>
  );
}

/** The keys a request's answers take: one to nine. */
const CHOICE_KEYS = 9;

/** Number keys pick one of `count` answers while the focus is in the list (never while typing elsewhere). */
function choiceKeys(count: number, pick: (index: number) => void) {
  return (list: HTMLElement | null) => {
    if (!list) return;
    const onKey = (e: KeyboardEvent) => {
      const i = e.metaKey || e.ctrlKey || e.altKey ? null : choiceOfKey(e.key, Math.min(count, CHOICE_KEYS));
      if (i === null) return;
      e.preventDefault();
      pick(i);
    };
    list.addEventListener("keydown", onKey);
    return () => list.removeEventListener("keydown", onKey);
  };
}

/**
 * The answers an agent offers, in a request card's body: a list, one a line in the full width with its number key
 * (1 to 9 pick while the focus is in the list), whole sentences wrapping in their line, an answer's `description` a
 * quiet line under its words, and `other` ("Another answer") its last line. `picked`: the answer chosen before, back on
 * its question (a choice card's steps, ADR 0124). Only answers: deciding (approve, accept, create) stays the footer's
 * buttons.
 */
export function RequestChoices({
  choices,
  onPick,
  disabled = false,
  other,
  words = (text) => text,
}: {
  /** `id`: where two may read the same. */
  choices: readonly { id?: string; label: string; description?: string; busy?: boolean; picked?: boolean }[];
  onPick: (index: number) => void;
  disabled?: boolean;
  /** The last line, writing an answer of one's own; none while that field is open. */
  other?: {
    label: string;
    onClick: () => void;
    ref?: Ref<HTMLButtonElement>;
    picked?: boolean;
    /** What was written there before. */
    description?: string;
  };
  /** How an answer's words are drawn (an agent's `code` and **bold**); as they are by default. */
  words?: (text: string, key: string) => ReactNode;
}) {
  return (
    <ul
      className="rq__choices"
      aria-keyshortcuts={choices
        .slice(0, CHOICE_KEYS)
        .map((_, i) => String(i + 1))
        .join(" ")}
      ref={choiceKeys(choices.length, (i) => {
        if (!disabled) onPick(i);
      })}
    >
      {choices.map((c, i) => (
        <li key={c.id ?? c.label}>
          <button
            type="button"
            className="rq__choice"
            data-choice=""
            disabled={disabled}
            aria-busy={c.busy || undefined}
            aria-pressed={c.picked}
            onClick={() => onPick(i)}
          >
            {i < CHOICE_KEYS && (
              <span className="rq__key" aria-hidden="true">
                {i + 1}
              </span>
            )}
            <span className="rq__choice-text">
              {words(c.label, `l${i}`)}
              {c.description && <small className="rq__choice-detail">{words(c.description, `d${i}`)}</small>}
            </span>
            {c.busy && <Spinner size={14} />}
          </button>
        </li>
      ))}
      {other && (
        <li>
          <button
            ref={other.ref}
            type="button"
            className="rq__choice rq__choice--other"
            disabled={disabled}
            aria-pressed={other.picked}
            onClick={other.onClick}
          >
            <span className="rq__key" aria-hidden="true">
              <Icon name="edit" size={14} />
            </span>
            <span className="rq__choice-text">
              {other.label}
              {other.description && <small className="rq__choice-detail">{other.description}</small>}
            </span>
          </button>
        </li>
      )}
    </ul>
  );
}

/** The footer's "Tecle 1–3 para responder" under a list of two or more answers. */
export function RequestKeys({ count }: { count: number }) {
  const { t } = useTranslation();
  if (count < 2) return null;
  return <span className="rq__keys">{t("question.keysHint", { count: Math.min(count, CHOICE_KEYS) })}</span>;
}

/**
 * Waiting for you: a small pixel square outline that pulses inside the conversation (the bar above the composer, the
 * divider, the cards); `still` in lists and chips.
 */
export function WaitMark({ still = false }: { still?: boolean }) {
  return (
    <span className={still ? "rq-wait rq-wait--still" : "rq-wait"} aria-hidden="true">
      <span />
    </span>
  );
}

/** The well's logo tile with an icon of ours (a lock, the browser, a document). */
export function RequestTile({ children }: { children: ReactNode }) {
  return <span className="rq__tile">{children}</span>;
}

/** "Ver" in the bar: the request centered on screen, lit up for a moment. */
export function showRequest(root: HTMLElement | null, id: string, smooth: boolean) {
  const card = Array.from(root?.querySelectorAll<HTMLElement>("[data-ask-id]") ?? []).find(
    (el) => el.dataset.askId === id,
  );
  if (!card) return;
  card.scrollIntoView?.({ block: "center", behavior: smooth ? "smooth" : "auto" });
  card.classList.remove("rq--flash");
  // Restarts the animation when it is asked for again.
  void card.offsetWidth;
  card.classList.add("rq--flash");
  card.addEventListener("animationend", () => card.classList.remove("rq--flash"), { once: true });
}
