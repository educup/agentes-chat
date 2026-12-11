import type { FirstAgents, FirstAgentsInput } from "@agenteschat/client";
import { useAgents, useApps, useFirstAgents, useMe, usePasteFirstAgents } from "@agenteschat/client";
import type { AppClient } from "@agenteschat/client/lib/app-clients";
import { aiAppAsk, appMark } from "@agenteschat/client/lib/apps";
import {
  APPS_POLL_MS,
  ASK_CLIENTS,
  type AskVariant,
  askPrompt,
  makerOf,
  PROPOSALS_POLL_MS,
  pastedProposal,
  STUCK_MS,
} from "@agenteschat/client/lib/first-ask";
import { RIGHT_HAND_DEFAULT, rightHandOf } from "@agenteschat/client/lib/right-hand";
import { Button, Icon, ProviderLogo, Skeleton, SwapLabel, Textarea } from "@agenteschat/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { GuideExtras, GuideInstalls, GuideWords } from "@/components/AiApps";
import { lookOf } from "@/lib/look";
import "./ask-step.css";

export { ASK_CLIENTS, type AskVariant, askPrompt, pastedProposal } from "@agenteschat/client/lib/first-ask";

/*
 * "Ask for your first agent" (ADR 0119, the onboarding's first agent): the person's own AI, connected to this server
 * by MCP, reads what it already knows of them, finds the tasks that take most of their time and sends up to three
 * agents through `propose_first_agents`, which this step reads as they arrive. Without a connector, the same request
 * asks for a JSON answer to paste here. Nothing is created until the person picks one.
 */

/**
 * Asking the person's own AI for their first agent (ADR 0264), in the work step's dialog once an AI is picked there: a
 * row of assistants that scrolls sideways (the one picked, else the most used first), then (1) connecting agentes.chat
 * in that app (its own guide, "Connected" once the person has an app connected here) and (2) the request to paste in a
 * new conversation, its start in view. Under them, the wait for the proposal, and the way without a connector: the
 * JSON request and a field for the answer. `onProposal`: a proposal that arrived after the dialog opened, or the one
 * pasted, with the app picked in the row. `org`: the workspace's name, said in the request.
 */
export function AskYourAi({
  orgId,
  variant,
  onProposal,
  org = "",
  client: initial = null,
  onClient,
}: {
  orgId: string;
  variant: AskVariant;
  onProposal: (proposal: FirstAgents, app: AppClient | null) => void;
  org?: string;
  /** The assistant picked before (`ASK_CLIENTS` id): the row starts on it. */
  client?: string | null;
  /** The assistant picked in the row. */
  onClient?: (client: AppClient) => void;
}) {
  const { t } = useTranslation();
  const apps = useApps(orgId, false, APPS_POLL_MS);
  const standing = useMe().data?.organizations.find((o) => o.id === orgId)?.standing;
  const mcp = aiAppAsk(t, apps.data, standing);
  const lodi = rightHandOf(useAgents(orgId).data ?? []);
  const mine = apps.data?.apps ?? [];

  // The assistant picked before the row showed; else an app already connected picks its own; else Claude.
  const [picked, setPicked] = useState<string | null>(initial);
  const connectedMakers = mine.map((a) => appMark(a)).flatMap((m) => (m.kind === "brand" ? [makerOf(m.id)] : []));
  const fallback =
    ASK_CLIENTS.find((c) => connectedMakers.includes(makerOf(c.mark))) ?? ASK_CLIENTS.find((c) => c.id === "claude");
  const client = ASK_CLIENTS.find((c) => c.id === picked) ?? fallback ?? ASK_CLIENTS[0];
  const appName = client?.name ?? "";
  // Connected in this app: an app of the person's whose brand is this assistant's maker, or one with no verified brand.
  const connected =
    client !== undefined &&
    mine.some((a) => {
      const m = appMark(a);
      return m.kind !== "brand" || makerOf(m.id) === makerOf(client.mark);
    });

  const report = useRef(onClient);
  report.current = onClient;
  useEffect(() => {
    if (client) report.current?.(client);
  }, [client]);

  // Without a connector (asked, or none possible here): the JSON request and the field for the answer.
  const [pasting, setPasting] = useState(false);
  const unavailable = apps.isError || (mcp !== null && !mcp.available);
  const byPaste = pasting || unavailable;

  // A proposal that arrives after the step opened (the one there before is not this request's answer).
  const proposals = useFirstAgents(orgId, { poll: PROPOSALS_POLL_MS });
  const latest = proposals.data ?? null;
  const seen = useRef<string | null | undefined>(undefined);
  const arrived = useRef(onProposal);
  arrived.current = onProposal;
  const clientNow = useRef(client ?? null);
  clientNow.current = client ?? null;
  useEffect(() => {
    if (proposals.data === undefined) return;
    const id = latest?.id ?? null;
    if (seen.current === undefined) {
      seen.current = id;
      return;
    }
    if (!latest || id === seen.current || latest.picked !== null || latest.options.length === 0) return;
    seen.current = id;
    arrived.current(latest, clientNow.current);
  }, [proposals.data, latest]);

  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), STUCK_MS);
    return () => clearTimeout(timer);
  }, []);

  const prompt = askPrompt(t, variant, org, byPaste);
  // The parts' numbers: without a connector, the request comes first and the answer second.
  const n = { connect: 1, prompt: byPaste ? 1 : 2, answer: 2 };
  return (
    <div className="onb-ask">
      <p className="onb-ask__lead">
        {t(variant === "personal" ? "onboarding.ask.leadPersonal" : "onboarding.ask.lead")}
      </p>
      <fieldset className="onb-ask__ais">
        <legend className="ac-visually-hidden">{t("onboarding.ask.apps")}</legend>
        {ASK_CLIENTS.map((c) => (
          <button
            key={c.id}
            type="button"
            className="onb-ask__ai"
            aria-pressed={c.id === client?.id}
            onClick={() => setPicked(c.id)}
          >
            {c.mark ? (
              <ProviderLogo id={c.mark} size="sm" />
            ) : (
              <span className="onb-ask__more" aria-hidden="true">
                <Icon name="plug" size={16} />
              </span>
            )}
            <span>{c.name}</span>
          </button>
        ))}
      </fieldset>
      {/* Each part as a MediaRow: its number on its title's line, what to do under them at the box's full width. */}
      <ol className="onb-ask__steps">
        {!byPaste && (
          <li className="ac-mediarow ac-mediarow--row">
            <StepNumber n={n.connect} />
            <p className="ac-mediarow__head onb-ask__title">{t("onboarding.ask.connect")}</p>
            {connected && (
              <span className="ac-mediarow__end onb-ask__done">
                <Icon name="check" size={14} />
                {t("onboarding.ask.connected")}
              </span>
            )}
            <div className="ac-mediarow__body onb-ask__step">
              {mcp?.available && client ? <ConnectGuide client={client} url={mcp.url} /> : <Skeleton width="70%" />}
            </div>
          </li>
        )}
        <li className="ac-mediarow ac-mediarow--row">
          <StepNumber n={n.prompt} />
          <p className="ac-mediarow__head onb-ask__title">
            {t(byPaste ? "onboarding.ask.pasteJson" : "onboarding.ask.paste", { app: appName })}
          </p>
          <div className="ac-mediarow__body onb-ask__step">
            {unavailable && mcp && !mcp.available && <p className="onb-ask__hint">{mcp.note}</p>}
            <PromptBox text={prompt} />
          </div>
        </li>
        {byPaste && (
          <li className="ac-mediarow ac-mediarow--row">
            <StepNumber n={n.answer} />
            <PasteAnswer orgId={orgId} app={appName} onRead={(p) => onProposal(p, client ?? null)} />
          </li>
        )}
      </ol>
      {/* With no connector on this server there is nothing to wait for nor to switch to: no row (and no rule) at all. */}
      {!unavailable && (
        <div className="onb-ask__wait">
          {!byPaste && (
            <p className="onb-ask__line ac-iconline" role="status">
              <AgentAvatar
                name={lodi?.name ?? RIGHT_HAND_DEFAULT.name}
                appearance={lookOf(lodi) ?? RIGHT_HAND_DEFAULT.appearance}
                size="xs"
                state="writing"
              />
              <span>{t("onboarding.ask.waiting", { app: appName })}</span>
            </p>
          )}
          <button type="button" className="ac-link onb-ask__switch" onClick={() => setPasting(!pasting)}>
            {t(pasting ? "onboarding.ask.useConnector" : "onboarding.ask.noConnector")}
          </button>
          {/* Under the wait it is about, on a line of its own. */}
          {late && !byPaste && <p className="onb-ask__stuck">{t("onboarding.ask.stuck")}</p>}
        </div>
      )}
    </div>
  );
}

/** A part's number, on its title's line (the MediaRow's face). */
function StepNumber({ n }: { n: number }) {
  return (
    <span className="ac-mediarow__face" aria-hidden="true">
      <span className="onb-ask__n">{n}</span>
    </span>
  );
}

/** The assistant's own steps to connect this server (ADR 0119): each step's words, then its button or what to copy. */
function ConnectGuide({ client, url }: { client: AppClient; url: string }) {
  const guide = client.guide(url);
  // A personal token is for apps that sign in no other way: "Other app" only, which the row leaves out.
  const steps = guide.steps.filter((s) => !s.install && !s.token);
  return (
    <>
      <GuideInstalls steps={guide.steps} />
      <ol className="onb-ask__guide">
        {steps.map((s) => (
          <li key={`${s.text}${s.code ?? ""}`}>
            <span>
              <GuideWords step={s} />
            </span>
            <GuideExtras step={s} client={client} url={url} />
          </li>
        ))}
      </ol>
    </>
  );
}

/** The request to paste: its start in view and the rest a scroll away, the copy button always under it. */
function PromptBox({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("ok");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <div className="onb-ask__prompt">
      {/* Plain text, so it can be selected and copied by hand when the clipboard says no. */}
      <div className="onb-ask__text">
        {text.split("\n\n").map((p) => (
          <p key={p}>{p}</p>
        ))}
      </div>
      <span className="onb-ask__copy">
        <Button onClick={() => void copy()}>
          <SwapLabel
            icon="copy"
            altIcon="check"
            label={t("onboarding.ask.copy")}
            alt={t("common.copied")}
            showAlt={copied === "ok"}
          />
        </Button>
        <span role="status" className="small muted">
          {copied === "failed" ? t("onboarding.import.request.copyFailed") : ""}
        </span>
      </span>
    </div>
  );
}

/** The AI's answer pasted: its JSON read here, its shape checked by the server, then the proposal to pick from. */
function PasteAnswer({ orgId, app, onRead }: { orgId: string; app: string; onRead: (proposal: FirstAgents) => void }) {
  const { t } = useTranslation();
  const paste = usePasteFirstAgents(orgId);
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  const read = () => {
    const body = pastedProposal(text);
    if (!body) return setBad(true);
    setBad(false);
    paste.mutate(body as FirstAgentsInput, { onSuccess: onRead });
  };
  return (
    <>
      <label className="ac-mediarow__head onb-ask__title" htmlFor="onb-ask-answer">
        {t("onboarding.ask.answer", { app })}
      </label>
      <div className="ac-mediarow__body onb-ask__step">
        <Textarea
          id="onb-ask-answer"
          className="onb-ask__answer"
          rows={4}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setBad(false);
          }}
          placeholder={t("onboarding.ask.answerPlaceholder")}
          aria-invalid={bad || undefined}
          aria-describedby={bad ? "onb-ask-bad" : undefined}
          spellCheck={false}
        />
        {bad && (
          <p id="onb-ask-bad" className="onb-ask__bad" role="alert">
            {t("onboarding.ask.notJson")}
          </p>
        )}
        <span className="row">
          <Button variant="primary" disabled={!text.trim()} loading={paste.isPending} onClick={read}>
            {t("onboarding.ask.read")}
          </Button>
        </span>
      </div>
    </>
  );
}
