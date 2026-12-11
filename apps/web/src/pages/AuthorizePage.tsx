import type { AppAccess, AppConsent } from "@agenteschat/client";
import { useAppConsent, useDecideAppConsent, useMe } from "@agenteschat/client";
import {
  appName,
  type ConsentError,
  consentErrorOf,
  defaultWorkspace,
  requestedAccess,
} from "@agenteschat/client/lib/apps";
import { workspaceLabel, workspaceNotes } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { signInPath } from "@agenteschat/client/lib/guards";
import { visibleText } from "@agenteschat/client/lib/text";
import { isAppLocale } from "@agenteschat/i18n/locale";
import {
  Alert,
  Button,
  Card,
  EmptyState,
  Field,
  HintLine,
  Icon,
  type IconName,
  Locked,
  OptionList,
  Select,
} from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useAuth } from "@/auth/context";
import { AppMark } from "@/components/AiApps";
import { CenteredLayout } from "@/components/AuthLayout";
import { LoadingLine } from "@/components/Loading";
import { signOutByHand } from "@/hooks/useSignOut";
import { DEFAULT_LOCALE, type LocaleCode, locales, TYPED_VALUES, usePageT } from "@/i18n";
import "@/components/ai-apps.css";

/** How long "Pronto" shows before the browser goes back to the app. */
export const LEAVE_MS = 1_100;

/** The states that take the whole card; a paused or lost workspace is said under the picker instead. */
type PageError = Exclude<ConsentError, "workspace_paused" | "not_member" | "agent_refused">;
const isPageError = (e: ConsentError): e is PageError =>
  e !== "workspace_paused" && e !== "not_member" && e !== "agent_refused";

type Outcome = { kind: "allowed"; app: string | null; to: string } | { kind: "denied"; to: string } | null;

/**
 * `/autorizar?req=` (ADR 0119): an AI app asks to act as this person. The page says who asks (a site by its address,
 * never by what it says of itself unless verified; a program on this computer by its name, with where it runs), the
 * workspace and the access, what it can and can never do, and Permitir or Cancelar. Either way the browser goes back to the app once:
 * an app's own scheme (`cursor://`) leaves this page open on its last state. `?erro=` is the server's refusal before
 * there was a request to show. The language switch here is for this page only.
 */
export function AuthorizePage({ requestId, error }: { requestId: string; error: PageError | null }) {
  const { i18n } = useTranslation();
  const [lang, setLang] = useState<LocaleCode>(isAppLocale(i18n.language) ? i18n.language : DEFAULT_LOCALE);
  const t = usePageT(lang);
  return (
    <CenteredLayout narrow sourceLabel={t("settings.about.source")}>
      <div lang={lang} className="consent-page">
        {error || !requestId ? (
          <ConsentErrorCard t={t} error={error ?? "expirado"} />
        ) : (
          <Consent t={t} requestId={requestId} />
        )}
        <div className="consent__lang">
          <Select
            size="sm"
            aria-label={t("shell.language")}
            value={lang}
            onValueChange={(v) => setLang(v as LocaleCode)}
            options={locales.map((l) => ({ value: l.code, label: l.label }))}
          />
        </div>
      </div>
    </CenteredLayout>
  );
}

/** The page's end states: the card's own content, never a dashed box inside it. */
const STATE = "consent__state";

/** A refusal's mark: a stop for what won't go, time for what waits, and a retry for a server out of reach for now. */
const ERROR_ICONS: Partial<Record<PageError, IconName>> = {
  expirado: "waiting",
  muitas_tentativas: "clock",
  indisponivel: "refresh",
};

function ConsentErrorCard({ t, error, onRetry }: { t: TFunction; error: PageError; onRetry?: () => void }) {
  const text = t(`apps.consent.error.${error}Text`);
  return (
    <Card padded as="div" className="consent">
      <EmptyState
        className={STATE}
        icon={ERROR_ICONS[error] ?? "block"}
        title={t(`apps.consent.error.${error}`)}
        actions={
          error === "indisponivel" && onRetry ? (
            <Button onClick={onRetry}>{t("common.retry")}</Button>
          ) : (
            // A stale link or a refused app: a way into agentes.chat itself.
            <Link to="/" className="ac-link small">
              {t("apps.consent.goHome")}
            </Link>
          )
        }
      >
        {error === "app_desconhecido" ? (
          // How to clear it differs in each app: the steps wait behind the ⓘ.
          <HintLine
            name={t("common.about", { label: t("apps.consent.error.app_desconhecido") })}
            hint={t("apps.consent.error.app_desconhecidoHow")}
          >
            {text}
          </HintLine>
        ) : (
          text
        )}
      </EmptyState>
    </Card>
  );
}

function Consent({ t, requestId }: { t: TFunction; requestId: string }) {
  const consent = useAppConsent(requestId);
  const decide = useDecideAppConsent(requestId);
  const user = useMe().data?.user;
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [failed, setFailed] = useState<ConsentError | null>(null);
  // Why connecting as an agent was refused, in the person's words (a personal agent's cap, ADR 0283 §10).
  const [refusal, setRefusal] = useState<string | null>(null);
  const left = useRef(false);
  // Once, whatever renders after: an app's own scheme leaves this page loaded, and a second go would open it again.
  useEffect(() => {
    if (!outcome || left.current) return;
    const timer = setTimeout(
      () => {
        left.current = true;
        window.location.assign(outcome.to);
      },
      outcome.kind === "allowed" ? LEAVE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [outcome]);

  if (outcome?.kind === "allowed") {
    return (
      <Card padded as="div" className="consent">
        <EmptyState className={`${STATE} ${STATE}--ok`} icon="check" title={t("apps.consent.doneTitle")}>
          <span role="status">
            {outcome.app ? t("apps.consent.done", { app: outcome.app }) : t("apps.consent.doneNameless")}
          </span>
        </EmptyState>
      </Card>
    );
  }
  if (outcome?.kind === "denied") {
    return (
      <Card padded as="div" className="consent">
        <EmptyState className={STATE} icon="block" title={t("apps.consent.cancelledTitle")}>
          {t("apps.consent.cancelled")}
        </EmptyState>
      </Card>
    );
  }
  const loadError = consent.isError ? consentErrorOf(consent.error) : null;
  if (loadError) {
    return (
      <ConsentErrorCard
        t={t}
        error={isPageError(loadError) ? loadError : "indisponivel"}
        onRetry={() => void consent.refetch()}
      />
    );
  }
  if (failed && isPageError(failed)) return <ConsentErrorCard t={t} error={failed} onRetry={() => setFailed(null)} />;
  if (!consent.data) {
    return (
      <Card padded as="div" className="consent" aria-busy="true">
        <span className="small muted">{t("apps.consent.loading")}</span>
        <LoadingLine width={260} />
        <LoadingLine width={200} />
      </Card>
    );
  }
  if (consent.data.workspaces.length === 0) {
    const ownerOnly = user?.workspaceCreationBlocked === "owner_only";
    return (
      <Card padded as="div" className="consent">
        <EmptyState
          className={STATE}
          icon="home"
          title={t("apps.consent.error.noWorkspace")}
          actions={
            user && !ownerOnly ? (
              <Button asChild variant="primary">
                <Link to="/onboarding">{t("apps.consent.error.createWorkspace")}</Link>
              </Button>
            ) : undefined
          }
        >
          {user && t(ownerOnly ? "onboarding.workspace.inviteOnly" : "apps.consent.error.noWorkspaceText")}
        </EmptyState>
      </Card>
    );
  }
  return (
    <ConsentForm
      t={t}
      consent={consent.data}
      busy={decide.isPending}
      inlineError={failed === "workspace_paused" || failed === "not_member" ? failed : null}
      refusal={failed === "agent_refused" ? refusal : null}
      onDecide={(input, app) =>
        decide.mutate(input, {
          onSuccess: ({ redirectTo }) =>
            setOutcome(
              input.decision === "allow"
                ? { kind: "allowed", app, to: redirectTo }
                : { kind: "denied", to: redirectTo },
            ),
          onError: (err) => {
            const e = consentErrorOf(err);
            setFailed(e);
            setRefusal(errorText(t, err));
            // The picker then marks the workspace paused, as the alert under it says.
            if (e === "workspace_paused") void consent.refetch();
          },
        })
      }
      onPick={() => {
        setFailed(null);
        setRefusal(null);
      }}
    />
  );
}

/** "Connect as" a personal external agent made now (ADR 0283 §10): never an agent's id. */
const NEW = "new";

/**
 * What the app calls itself, for "Pode voltar ao {app}" and "via {app}": Cursor and a program are named so. Null: a
 * program on this computer that gave no name, which those lines then leave out.
 */
const shownName = (c: AppConsent["request"]["client"]) =>
  c.displayKind === "app_scheme" ? "Cursor" : c.name || c.host || null;

function ConsentForm({
  t,
  consent,
  busy,
  inlineError,
  refusal,
  onDecide,
  onPick,
}: {
  t: TFunction;
  consent: AppConsent;
  busy: boolean;
  inlineError: "workspace_paused" | "not_member" | null;
  refusal: string | null;
  onDecide: (
    input: {
      decision: "allow" | "deny";
      orgId?: string;
      access?: AppAccess;
      agentId?: string;
      newPersonalAgent?: true;
    },
    app: string | null,
  ) => void;
  onPick: () => void;
}) {
  const auth = useAuth();
  const { i18n } = useTranslation();
  const qc = useQueryClient();
  const client = consent.request.client;
  const [orgId, setOrgId] = useState(() => defaultWorkspace(consent));
  const [access, setAccess] = useState<AppAccess>(() => requestedAccess(consent));
  // Connect as an external agent of the workspace (ADR 0281) instead of as the person: "" is the person, `NEW` a
  // personal agent made now and named after the app (ADR 0283 §10).
  const [asAgent, setAsAgent] = useState("");
  const name = appName(client.name);
  const app = shownName(client);
  // A site is named by its address. A program on this computer goes by the name it gives, with where it runs under it:
  // nothing could confirm that name, and only a program already on this computer can receive the code.
  const title =
    client.displayKind === "https" ? "https" : client.displayKind === "loopback" && !name.short ? "loopback" : "named";
  const bold =
    title === "https"
      ? (client.host ?? "")
      : title === "loopback"
        ? t("apps.consent.thisComputer")
        : client.displayKind === "app_scheme"
          ? "Cursor"
          : name.short;
  const canWrite = consent.request.access.requested.includes("write");
  const picked = consent.workspaces.find((w) => w.id === orgId);
  const externals = picked?.externalAgents ?? [];
  const mayMake = picked?.newPersonalAgent === true;
  const agent = externals.find((a) => a.id === asAgent) ?? null;
  const making = mayMake && asAgent === NEW;
  // An agent's connection reads and posts as it, never more (the server caps it at write too).
  const asAnAgent = Boolean(agent) || making;
  const canManage = consent.request.access.requested.includes("manage") && !asAnAgent;
  const shownAccess: AppAccess = asAnAgent && access === "manage" ? "write" : access;
  const only = consent.workspaces.length === 1 ? consent.workspaces[0] : null;
  // Every workspace paused (on hold until billing is paid, say): Permitir can't be pressed, so the page says why.
  const nonePickable = !defaultWorkspace(consent);
  const chosenPaused = consent.workspaces.some((w) => w.id === orgId && w.paused);
  const notes = workspaceNotes(t, i18n.language, consent.workspaces);
  // One being deleted is paused too, and its note says the rest.
  const named = (w: AppConsent["workspaces"][number]) =>
    workspaceLabel(w.paused && !w.deletion ? t("apps.consent.paused", { name: w.name }) : w.name, notes.get(w.id));
  return (
    <Card padded as="div" className="consent">
      <form
        className="consent"
        onSubmit={(e) => {
          e.preventDefault();
          if (orgId && !busy)
            onDecide(
              {
                decision: "allow",
                orgId,
                access: shownAccess,
                ...(agent ? { agentId: agent.id } : making ? { newPersonalAgent: true as const } : {}),
              },
              app,
            );
        }}
      >
        <Locked when={busy}>
          <div className="consent__app">
            <AppMark app={{ ...client, name: app ?? "" }} size="tile" />
            <div className="consent__names">
              <h1 className="consent__title" title={title === "named" ? (name.full ?? undefined) : undefined}>
                <Trans
                  t={t}
                  i18nKey={`apps.consent.title.${title}`}
                  values={{ name: bold }}
                  components={{ b: <b /> }}
                  {...TYPED_VALUES}
                />
              </h1>
              {secondLine(t, client, name) && (
                <span
                  className="small muted"
                  title={client.displayKind === "https" ? (name.full ?? undefined) : undefined}
                >
                  {secondLine(t, client, name)}
                </span>
              )}
            </div>
          </div>
          {client.reservedNameWarning && <Alert>{t("apps.consent.reservedName")}</Alert>}
          <p className="consent__account small muted">
            <span>{t("apps.consent.signedInAs", consent.account)}</span>
            <button
              type="button"
              className="ac-link"
              onClick={async () => {
                await signOutByHand(auth, qc);
                // `add`: the sign-in shows even when another of the browser's accounts is the one in now (ADR 0183).
                window.location.assign(`${signInPath(window.location.pathname + window.location.search)}&add=1`);
              }}
            >
              {t("apps.consent.switchAccount")}
            </button>
          </p>
          {only ? (
            <div className="ac-field">
              <span className="ac-field__label">{t("apps.consent.workspace")}</span>
              <span>{named(only)}</span>
            </div>
          ) : (
            <Field label={t("apps.consent.workspace")} id="consent-org">
              <Select
                value={orgId}
                onValueChange={(v) => {
                  setOrgId(v);
                  setAsAgent("");
                  onPick();
                }}
                options={consent.workspaces.map((w) => ({
                  value: w.id,
                  label: named(w),
                  disabled: w.paused,
                }))}
                // Every one paused: none can be picked, and the box says which there is instead of nothing.
                placeholder={nonePickable && consent.workspaces[0] ? named(consent.workspaces[0]) : undefined}
              />
            </Field>
          )}
          {(externals.length > 0 || mayMake) && (
            <Field
              label={t("apps.consent.as")}
              id="consent-as"
              hint={{ name: t("apps.consent.as"), text: t("apps.consent.asHelp") }}
            >
              <Select
                value={asAgent || "me"}
                onValueChange={(v) => {
                  setAsAgent(v === "me" ? "" : v);
                  onPick();
                }}
                options={[
                  { value: "me", label: t("apps.consent.asMe", { name: consent.account.name }) },
                  ...externals.map((a) => ({
                    value: a.id,
                    label: t("apps.consent.asAgent", {
                      name: a.name,
                      handle: a.handle,
                    }),
                  })),
                  ...(mayMake ? [{ value: NEW, label: t("apps.consent.asNewPersonal") }] : []),
                ]}
              />
            </Field>
          )}
          {agent && <Alert tone="neutral">{t("apps.consent.asAgentNote", { name: agent.name })}</Alert>}
          {making && <Alert tone="neutral">{t("apps.consent.asNewPersonalNote", { app })}</Alert>}
          {inlineError && <Alert>{t(`apps.consent.error.${inlineError}`)}</Alert>}
          {refusal && <Alert>{refusal}</Alert>}
          {!inlineError && nonePickable && (
            <Alert>
              {t(only ? "apps.consent.error.onlyPaused" : "apps.consent.error.allPaused")}{" "}
              <Link
                to="/org/$orgId"
                params={{ orgId: only?.id ?? consent.workspaces[0]?.id ?? "" }}
                className="ac-link"
              >
                {t("apps.consent.error.openWorkspace")}
              </Link>
            </Alert>
          )}
          <div className="ac-field">
            <span className="ac-field__label" id="consent-access">
              {t("apps.consent.access")}
            </span>
            <OptionList
              aria-labelledby="consent-access"
              value={shownAccess}
              onValueChange={setAccess}
              // Titles only: the list under them says what the chosen one gives.
              options={[
                ...(canManage ? [{ value: "manage" as const, title: t("apps.consent.manage") }] : []),
                ...(canWrite ? [{ value: "write" as const, title: t("apps.consent.write") }] : []),
                { value: "read" as const, title: t("apps.consent.read") },
              ]}
            />
          </div>
          <div className="consent__lists">
            <div className="ac-field">
              <span className="ac-field__label">{t("apps.consent.can")}</span>
              <ul className="consent__list consent__list--can small">
                <li className="ac-iconline">
                  <Icon name="check" size={16} />
                  <span>{t("apps.consent.canSee")}</span>
                </li>
                {shownAccess !== "read" && (
                  <li className="ac-iconline">
                    <Icon name="check" size={16} />
                    <span>{app ? t("apps.consent.canSend", { app }) : t("apps.consent.canSendNameless")}</span>
                  </li>
                )}
                {shownAccess === "manage" && (
                  <li className="ac-iconline">
                    <Icon name="check" size={16} />
                    <span>{t("apps.consent.canManage")}</span>
                  </li>
                )}
                <li className="ac-iconline">
                  <Icon name="check" size={16} />
                  <span>{t("apps.consent.canRead")}</span>
                </li>
              </ul>
            </div>
            <div className="ac-field">
              <span className="ac-field__label">{t("apps.consent.never")}</span>
              <ul className="consent__list consent__list--never small">
                {(["neverApprove", "neverSettings", "neverHidden"] as const).map((key) => (
                  <li key={key} className="ac-iconline">
                    <Icon name="dash" size={16} />
                    <span>{t(`apps.consent.${key}`)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="consent__note small muted">
            {/* A program on this computer by its name: any program here could start this with that name (the MCP
                spec's localhost redirect risk), so the line names the one the person should have just used. */}
            <span>
              {client.displayKind === "loopback" && name.short
                ? t("apps.consent.startedIn", { app: name.short })
                : t("apps.consent.startedNow")}
            </span>
            {/* Said once: Cursor's line under the title says where in words, and an address shown above isn't repeated. */}
            {client.displayKind !== "app_scheme" && client.returnsTo !== client.host && (
              <span>{t("apps.consent.returnsTo", { place: visibleText(client.returnsTo) })}</span>
            )}
          </div>
          <div className="consent__actions">
            <Button type="button" disabled={busy} onClick={() => onDecide({ decision: "deny" }, app)}>
              {t("apps.consent.cancel")}
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={busy || !orgId || chosenPaused}>
              {t("apps.consent.allow")}
            </Button>
          </div>
        </Locked>
      </form>
    </Card>
  );
}

/** The line under the title: where a verified app proved itself, where a program runs, or what a site says it is. */
function secondLine(t: TFunction, client: AppConsent["request"]["client"], name: { short: string }) {
  if (client.displayKind === "verified")
    return client.host ? t("apps.consent.second.verified", { host: client.host }) : null;
  if (client.displayKind === "app_scheme") return t("apps.consent.second.app_scheme");
  if (!name.short) return null;
  return client.displayKind === "loopback"
    ? t("apps.consent.second.loopback")
    : t("apps.consent.second.https", { name: name.short });
}
