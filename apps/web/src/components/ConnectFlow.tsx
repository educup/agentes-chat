import type {
  ConnectOutcome,
  ConnectorDef,
  CustomConnectStart,
  CustomServer,
  RequestHeader,
} from "@agenteschat/client";
import {
  keys,
  useAgents,
  useCatalog,
  useConnections,
  useConnectWithKey,
  useCustomServerAction,
  useCustomServers,
  useGitHubApp,
  useGithubAccess,
  useInstallGitHubApp,
  useOwnOAuthClient,
  useRenameConnection,
  useStartOAuth,
} from "@agenteschat/client";
import {
  catalogToolClass,
  LEVELS,
  type Level,
  type LevelState,
  levelIn,
  resourcesOf,
  saveLevels,
  sharedLevel,
} from "@agenteschat/client/lib/access-levels";
import { canEditAudience, managesAgent } from "@agenteschat/client/lib/audience";
import { composioConnectText } from "@agenteschat/client/lib/composio";
import {
  accountUnchecked,
  asksCount,
  type ConnectedItem,
  connectedSummary,
  fromConnection,
  fromServer,
  isGitHostConnector,
  itemName,
  orgAccessChange,
  outcomeText,
  personalAllowed,
} from "@agenteschat/client/lib/connected";
import {
  humanize,
  instructionsSave,
  instructionsView,
  isHttpsUrl,
  isServerUrl,
  KEY_GUIDES,
  type KeyGuideId,
  keyGuideOf,
  sameServer,
} from "@agenteschat/client/lib/custom-tools";
import { errorText } from "@agenteschat/client/lib/errors";
import { useHeldWhile } from "@agenteschat/client/lib/hold";
import { can } from "@agenteschat/client/lib/permissions";
import {
  BLANK_HEADER,
  connectsWithoutKey,
  HEADER_NAME_EXAMPLE,
  type HeaderRefused,
  type HeaderRow,
  headerRefused,
  headersToSend,
  MAX_HEADER_NAME,
  MAX_REQUEST_HEADERS,
  savedHeadersLine,
  savedHeadersUnreadable,
} from "@agenteschat/client/lib/request-headers";
import { connectorBrand, connectorDescription, connectorName } from "@agenteschat/client/lib/scopes";
import {
  partsOf,
  type ReviewTool,
  reviewDecisions,
  reviewToolsOf,
  toolName,
} from "@agenteschat/client/lib/tool-review";
import {
  Alert,
  Button,
  Chip,
  CloseButton,
  codeAndBold,
  Dialog,
  DialogBody,
  DialogFooter,
  Disclosure,
  Field,
  HintLine,
  Icon,
  Input,
  Locked,
  OptionList,
  Segmented,
  SettingRow,
  Skeleton,
  Switch,
} from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { FoldedBody } from "@/chat/FoldedBody";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ConnectorIcon } from "@/components/ConnectorIcon";
import { offerTaken, RoutineOfferRow, useRoutineOffer, useStartRoutine } from "@/components/ConnectRoutine";
import { FlowTitle } from "@/components/FlowTitle";
import { LoadingList, useStepText } from "@/components/Loading";
import { CommandBlock } from "@/components/machine-bits";
import { ForWhom, type OwnerTab } from "@/components/OwnerScope";
import { useOrg } from "@/components/org-context";
import { useAgentsAccess } from "@/hooks/useAgentsAccess";
import { useDirectory } from "@/hooks/useDirectory";
import { useMyRoleIds } from "@/hooks/useMyRoleIds";
import { oauthReturnPath } from "@/lib/desktop";
import { forgetGithubOrgs, keepGithubOrgs, readGithubOrgs } from "@/lib/github-orgs";
import { navigateAway } from "@/lib/navigate";
import { useToast } from "@/lib/toast";
import { ToolLevelsView, ToolReview, type ToolReviewState } from "./ToolReview";

/**
 * Connecting a service, in one dialog: connect (OAuth or an API key), then a short confirmation ("done": every agent
 * can use it, so many actions ask) that ends the flow. "Ajustar" there, and the rows of "Conectados", open the two
 * steps of detail: what it does (each tool reads, writes or always asks for approval; off = never offered) and who can
 * use it (one level per agent).
 */
export type FlowState =
  /**
   * Step 1: a catalog entry, or `null` for any MCP server by address. `add`: another account of `item`'s server
   * (an MCP server takes several); `reconnect`: a new sign-in for `item`, whose name, tools and agents stay. `url`: the
   * address already typed in (an agent's card). `account`: GitHub's sign-in alone, without the agentes.chat app first.
   * `personal`: where "Para quem" starts (Pessoal for who may not add the team's, whatever this says).
   */
  | {
      step: 0;
      def: ConnectorDef | null;
      mode?: "add" | "reconnect";
      item?: ConnectedItem;
      url?: string;
      account?: boolean;
      personal?: boolean;
    }
  /** `naming`: a new account the provider didn't name ("Stripe 2"): its name comes first, above its tools. */
  | { step: "done" | 1 | 2; item: ConnectedItem; naming?: boolean };

/** Back from OAuth the app lands here; the server adds `?connected=…`. In the desktop app, through its window. */
const returnPath = (orgId: string) => oauthReturnPath(`/org/${orgId}/settings/connectors`);

export function ConnectFlow({
  flow,
  onChange,
  onClose,
  returnTo,
}: {
  flow: FlowState | null;
  onChange: (flow: FlowState) => void;
  onClose: () => void;
  /** Where signing in elsewhere comes back to (a path on the site); Conectores by default. */
  returnTo?: string;
}) {
  const { t } = useTranslation();
  if (!flow) return null;
  const name =
    flow.step === 0
      ? flow.def
        ? connectorName(t, flow.def)
        : flow.item
          ? itemName(t, flow.item)
          : null
      : itemName(t, flow.item);
  const icon = flow.step === 0 ? (flow.def ?? flow.item?.def ?? null) : flow.item.def;
  const title =
    flow.step === 0
      ? flow.mode === "reconnect" && flow.item
        ? t("connectFlow.reconnectTitle", { name: itemName(t, flow.item) })
        : name
          ? t(flow.mode === "add" ? "connectFlow.addTitle" : "connectFlow.connectTitle", { name })
          : t("connectFlow.customTitle")
      : flow.step === "done"
        ? t("connectFlow.done.title", { name })
        : flow.step === 1
          ? flow.item.server
            ? t("toolReview.title")
            : t("connectFlow.toolsTitle", { name })
          : t("connectFlow.whoTitle", { name });
  // The confirmation is no step of the dots.
  const at = flow.step === "done" ? null : flow.step;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={
        <FlowTitle
          tile={
            name ? (
              <ConnectorIcon def={icon} image={flow.item?.image ?? null} label={name} size="lg" />
            ) : (
              <span className="connector-icon connector-icon--lg connector-icon--mono" aria-hidden="true">
                <Icon name="plus" />
              </span>
            )
          }
        >
          {title}
        </FlowTitle>
      }
      closeLabel={t("common.close")}
      className="cflow"
    >
      {at !== null && (
        <ol className="cflow__steps" aria-label={t("connectFlow.steps")}>
          {([0, 1, 2] as const).map((i) => (
            <li key={i} data-on={i <= at || undefined} aria-current={i === at ? "step" : undefined}>
              <span className="ac-visually-hidden">{t(`connectFlow.step.${i}`)}</span>
            </li>
          ))}
        </ol>
      )}
      {flow.step === 0 && (
        <ConnectStep
          def={flow.def}
          returnTo={returnTo}
          mode={flow.mode}
          item={flow.item}
          initialUrl={flow.url}
          accountOnly={flow.account === true}
          startPersonal={flow.personal}
          onConnected={(item, naming) => onChange({ step: "done", item, naming })}
          onClose={onClose}
        />
      )}
      {flow.step === "done" && (
        <DoneStep
          key={flow.item.id}
          item={flow.item}
          onAdjust={() => onChange({ step: 1, item: flow.item, naming: flow.naming })}
          onClose={onClose}
        />
      )}
      {flow.step === 1 && (
        <ToolsStep
          key={flow.item.id}
          item={flow.item}
          naming={flow.naming === true}
          onNext={(item) => onChange({ step: 2, item })}
          onClose={onClose}
        />
      )}
      {flow.step === 2 && (
        <WhoStep
          key={flow.item.id}
          item={flow.item}
          onBack={() => onChange({ step: 1, item: flow.item })}
          onClose={onClose}
        />
      )}
    </Dialog>
  );
}

/**
 * Step 1: OAuth ("Continuar no Linear"), or an API key. A service through Composio signs in on Composio's page
 * ("Continuar na Composio"): no key field of ours. A new account goes on to its confirmation; a new sign-in for an account,
 * or the same account again, ends here with a toast saying which. GitHub, where the server has the agentes.chat app
 * (ADR 0156), offers the app first (installed on GitHub's page, which comes back to Conectores) and an account second.
 * A server by address the catalog doesn't list also takes request headers (ADR 0186), with a key or alone.
 * Where the workspace has more than one person, a new connection asks "Para quem": the person's own (Pessoal, which
 * any member adds) or the team's (who manages connectors). Another account or a new sign-in keeps its owner.
 */
function ConnectStep({
  def,
  returnTo,
  mode,
  item,
  initialUrl,
  accountOnly,
  startPersonal,
  onConnected,
  onClose,
}: {
  def: ConnectorDef | null;
  returnTo?: string;
  mode?: "add" | "reconnect";
  item?: ConnectedItem;
  initialUrl?: string;
  accountOnly?: boolean;
  startPersonal?: boolean;
  /** `naming`: another account of a server the provider didn't name ("Stripe 2"). */
  onConnected: (item: ConnectedItem, naming: boolean) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const admin = can(org, "manage_connectors");
  const members = useDirectory(org.id).members.length;
  const [scope, setScope] = useState<OwnerTab>((startPersonal ?? !admin) ? "personal" : "team");
  const catalog = useCatalog();
  // The lists Conectores reads (others' rows for who manages connectors): already in hand, and `sameOwner` skips them.
  const connections = useConnections(org.id, true, { others: admin });
  const servers = useCustomServers(org.id, true, { others: admin });
  const { connect } = useCustomServerAction(org.id);
  const withKey = useConnectWithKey(org.id);
  const oauth = useStartOAuth(org.id);
  const githubApp = useGitHubApp(org.id);
  const installApp = useInstallGitHubApp(org.id);
  const [how, setHow] = useState<"app" | "account">("app");
  const [url, setUrl] = useState(initialUrl ?? "");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  /** A git host at an address of one's own (a company's GitLab, a git server): asked for with the key. */
  const [address, setAddress] = useState("");
  const [keyOpen, setKeyOpen] = useState(false);
  const [ownOpen, setOwnOpen] = useState(false);
  const [needsKey, setNeedsKey] = useState<Extract<CustomConnectStart, { status: "needs_key" }> | null>(null);
  const [touched, setTouched] = useState<"oauth" | "key" | null>(null);
  // Reconectar: the headers the account has, by name. They stay unless new ones are typed or "Remover" drops them.
  const savedHeaders = (mode === "reconnect" && item?.server?.headerNames) || [];
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>(savedHeaders.length > 0 ? [] : [BLANK_HEADER]);
  const [dropSaved, setDropSaved] = useState(false);
  const [headersOpen, setHeadersOpen] = useState(savedHeaders.length > 0);
  const [refused, setRefused] = useState<HeaderRefused | null>(null);
  // The saved headers couldn't be read: kept until the form closes, so nothing brings "they stay" back.
  const [unreadable, setUnreadable] = useState<HeaderRefused | null>(null);

  // An account of a server by address: its own address, whatever the catalog says.
  const fixed = item?.server?.serverUrl ?? null;
  // A server by address (any, or a vendor's official one) or our catalog connector.
  const byAddress = fixed !== null || def === null || def.kind === "remote_mcp";
  const askUrl = fixed === null && def === null;
  const viaComposio = item ? item.viaComposio : def?.via === "composio";
  const canOAuth = byAddress || Boolean(def?.oauthConfigured && def.auth.includes("oauth"));
  // A one-click server the catalog lists without a key (Intercom on the Cloud) offers none, unless it answers that it
  // needs one; a service through Composio signs in there.
  // An account by address follows its catalog entry's rule too, so Reconectar doesn't bring the key back.
  const listed =
    fixed === null
      ? def
      : (catalog.data?.connectors.find((c) => c.kind === "remote_mcp" && sameServer(c.serverUrl, fixed)) ?? null);
  const canKey = !viaComposio && (listed === null || listed.auth.includes("api_key") || needsKey !== null);
  const canHeaders = byAddress && !viaComposio && (listed === null || savedHeaders.length > 0);
  // The workspace's own OAuth app, for a server that lets in only apps it approved: who manages connectors sets it.
  const ownOffered = admin && byAddress && !viaComposio;
  const headers = canHeaders ? headersToSend(headerRows, dropSaved) : undefined;
  const sendsHeaders = canHeaders && (headers ? headers.length > 0 : savedHeaders.length > 0);
  // Headers alone connect, and an account's saved ones are removed with no key: with none typed, the key's button
  // would only ask for one.
  const keyed =
    canKey &&
    (keyOpen || !canOAuth) &&
    !(canHeaders && connectsWithoutKey(headers, savedHeaders) && apiKey.trim() === "");
  const serverUrl = fixed ?? (def?.kind === "remote_mcp" ? def.serverUrl : url.trim());
  const teamOnly = !personalAllowed(def?.id ?? item?.def?.id);
  const personal = mode ? Boolean(item?.ownerUserId) : !teamOnly && (scope === "personal" || !admin);
  const forWhom = !mode && !teamOnly && members > 1;
  const mine = personal ? { personal: true } : {};
  // The accounts this one joins or replaces: the person's own for a personal one, else the team's.
  const sameOwner = (owner: string | null | undefined) => (personal ? owner === me.user.id : !owner);
  // The app is the workspace's GitHub: a person's own account is always a sign-in.
  const appOffered =
    def?.id === "github" && !viaComposio && !mode && !accountOnly && !personal && githubApp.data?.installable === true;
  const viaApp = appOffered && how === "app";
  // Offered before an address is typed, so an admin sees the way exists. Read once its form opens with an https
  // address: asking takes a request to the server, about that address.
  const ownReady = !askUrl || isServerUrl(url);
  const own = useOwnOAuthClient(org.id, serverUrl, ownOffered && ownOpen && ownReady);
  // Its form open, the dialog's main button saves the app and goes on to the sign-in.
  const ownForm = ownOffered && ownOpen && own.current.isSuccess;
  const busy = connect.isPending || withKey.isPending || oauth.isPending || installApp.isPending || own.save.isPending;
  const sent = busy || withKey.isSuccess || connect.data?.status === "connected";
  // As the server does: a server by address takes another account, a catalog connector a new sign-in.
  const accounts = useHeldWhile(
    (servers.data ?? []).filter((s) => sameServer(s.serverUrl, serverUrl) && sameOwner(s.ownerUserId)),
    sent,
  );
  const again = useHeldWhile(
    byAddress
      ? accounts.length > 0
      : (connections.data ?? []).some((c) => c.connector === def?.id && !c.revokedAt && sameOwner(c.ownerUserId)),
    sent,
  );
  const replacing = mode === "reconnect" || (!byAddress && again);
  const connectionId = mode === "reconnect" && item?.custom ? item.id : undefined;
  const unchecked = byAddress && accountUnchecked(accounts);
  const steps = useStepText(connect.isPending, [
    t("connectFlow.reaching"),
    t("connectFlow.listing"),
    t("connectFlow.almost"),
  ]);

  const urlError = touched && askUrl && !isServerUrl(url) ? t("connectors.serverUrlInvalid") : undefined;
  const keyError = touched === "key" && apiKey.trim().length < 8 ? t("connectors.apiKeyInvalid") : undefined;

  const done = (next: ConnectedItem, outcome: ConnectOutcome) => {
    // A new account's confirmation says it connected; any other ending is a toast.
    if (outcome === "connected") return onConnected(next, byAddress && again && !next.server?.accountLabel);
    toast.show(outcomeText(t, outcome, next));
    onClose();
  };
  const byAddressResult = (result: Awaited<ReturnType<typeof connect.mutateAsync>>) => {
    if (result.status === "oauth") navigateAway(result.authorizeUrl);
    else if (result.status === "needs_key") {
      setNeedsKey(result);
      // Refused for want of approval, an admin's own app is the way in; anyone else gets the key.
      if (result.reason === "not_approved" && ownOffered) setOwnOpen(true);
      else setKeyOpen(true);
      // "Check their values": the headers it sent are in sight.
      if (sendsHeaders) setHeadersOpen(true);
      setTouched(null);
    } else done(fromServer(result.server, catalog.data?.connectors ?? []), result.outcome ?? "connected");
  };
  const failed = (error: unknown) => {
    const refusal = headerRefused(headerRows, headers, error);
    if (!refusal) return toast.show(errorText(t, error, i18n.language), "error");
    setHeadersOpen(true);
    // Its words stand where the saved names were said to stay. Nothing is removed for the person: connecting again
    // is refused again until they type the headers or choose Remover.
    // With no saved names in this form (its list is older than the account's headers) they have no line to stand in:
    // they show under the rows, as any refusal does.
    if (savedHeadersUnreadable(error) && savedHeaders.length > 0) setUnreadable(refusal);
    else setRefused(refusal);
  };
  // The service's name: the server names another account after it ("Stripe 2"). A catalog entry's goes in English,
  // so each viewer reads a name nobody changed in their own language.
  const name = (def ? def.label : fixed ? (accounts[0]?.label ?? item?.label) : label.trim()) || undefined;
  const back = returnTo ? oauthReturnPath(returnTo) : returnPath(org.id);

  const githubOrgs = mode === "reconnect" && def?.id === "github" && !viaComposio && !item?.viaGithubApp;
  const access = useGithubAccess(org.id, githubOrgs);
  const startOAuth = () => {
    setTouched("oauth");
    if (askUrl && !isServerUrl(url)) return;
    if (githubOrgs && access.data?.orgs) keepGithubOrgs(access.data.orgs);
    if (byAddress) {
      setRefused(null);
      connect.mutate(
        { serverUrl, label: name, returnTo: back, connectionId, headers, ...mine },
        { onSuccess: byAddressResult, onError: failed },
      );
    } else if (def) {
      oauth.mutate({ connector: def.id, returnTo: back, ...mine }, { onSuccess: (to) => navigateAway(to) });
    }
  };
  const startApp = () => installApp.mutate(back, { onSuccess: (to) => navigateAway(to) });
  const typedAddress = def?.address ? address.trim() : "";
  const addressError =
    def?.address && (typedAddress ? !isHttpsUrl(typedAddress) : def.address === "required")
      ? t("connectors.serverUrlInvalid")
      : undefined;
  const submitKey = () => {
    setTouched("key");
    if ((askUrl && !isServerUrl(url)) || apiKey.trim().length < 8 || addressError) return;
    if (byAddress) {
      setRefused(null);
      connect.mutate(
        { serverUrl, label: name, apiKey: apiKey.trim(), returnTo: back, connectionId, headers, ...mine },
        { onSuccess: byAddressResult, onError: failed },
      );
    } else if (def) {
      withKey.mutate(
        { connector: def.id, apiKey: apiKey.trim(), ...(typedAddress ? { serverUrl: typedAddress } : {}), ...mine },
        {
          onSuccess: (c) =>
            done(fromConnection(c, catalog.data?.connectors ?? []), again ? "reconnected" : "connected"),
        },
      );
    }
  };

  // A Telegram bot connects with the token @BotFather gives, not an API key.
  const telegram = def?.id === "telegram";
  // A git host (GitLab, Bitbucket, a git server) connects with an access token, and may run at its own address.
  const gitHost = def?.id === "gitlab" || def?.id === "bitbucket" || def?.id === "git" ? def.id : null;
  const keyLabel = telegram
    ? t("connectFlow.telegram.token")
    : gitHost
      ? t("connectFlow.git.token")
      : t("connectors.apiKey");
  const keyHelp = telegram
    ? t("connectFlow.telegram.steps")
    : gitHost
      ? t(`connectFlow.git.tokenHelp.${gitHost}`)
      : t("connectors.apiKeyHelp");
  const notApproved = needsKey?.reason === "not_approved";
  const needsKeyAlert = needsKey && (
    <Alert tone="neutral">
      {notApproved ? (
        <>
          {t(ownOffered ? "connectFlow.ownClient.notApproved" : "connectFlow.notApproved", {
            name: name ?? new URL(serverUrl).hostname,
          })}
          {!ownOffered && <span className="cflow__said">{t("connectFlow.ownClient.askAdmin")}</span>}
          {needsKey.detail && (
            <span className="cflow__said small muted">{t("connectFlow.serverSaid", { detail: needsKey.detail })}</span>
          )}
        </>
      ) : (
        t(sendsHeaders ? "connectFlow.headers.refused" : "connectFlow.needsKey")
      )}
    </Alert>
  );
  // A one-click server whose vendor's steps we know (Meta Ads, where this server has no Meta app of its own).
  const preset = catalog.data?.connectors.find((c) => c.kind === "remote_mcp" && sameServer(c.serverUrl, serverUrl));
  const guide = preset?.id === "meta-ads" ? t("connectFlow.ownClient.guide.metaAds") : null;
  const keyGuide = keyGuideOf(preset?.id);
  const keyForm = (
    <form
      className="cflow__key"
      onSubmit={(e) => {
        e.preventDefault();
        if (keyed) submitKey();
        else startOAuth();
      }}
    >
      {!(notApproved && ownOffered) && needsKeyAlert}
      {keyGuide && preset && <KeyGuide id={keyGuide} name={preset.label} />}
      {def?.address && gitHost && (
        <Field
          label={t("connectFlow.git.address")}
          id="cflow-address"
          hint={{
            name: t("common.about", { label: t("connectFlow.git.address") }),
            text: t(`connectFlow.git.addressHelp.${gitHost === "git" ? "git" : "gitlab"}`),
          }}
          error={touched === "key" ? addressError : undefined}
        >
          <Input
            type="url"
            autoComplete="off"
            placeholder={def.address === "optional" ? "https://gitlab.com" : "https://"}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </Field>
      )}
      <Field
        label={keyLabel}
        id="cflow-key"
        hint={{ name: t("common.about", { label: keyLabel }), text: keyHelp }}
        error={keyError}
      >
        <Input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
      </Field>
    </form>
  );

  return (
    <>
      <Locked when={busy}>
        <DialogBody className="cflow__body">
          {def && viaComposio ? (
            <p className="muted cflow__text">
              {connectorDescription(t, def)} {composioConnectText(t, def)}
            </p>
          ) : def && appOffered ? (
            <p className="muted cflow__text">{connectorDescription(t, def)}</p>
          ) : def ? (
            <p className="muted cflow__text">
              {connectorDescription(t, def)} {canOAuth && t("connectFlow.oauthHelp", { name: connectorBrand(def) })}
              {/* X wants the account owner's express consent before agents post for them: connecting after this is it. */}
              {def.id === "x" && <span className="cflow__said">{t("connectFlow.x.consent")}</span>}
            </p>
          ) : viaComposio ? null : fixed ? (
            <p className="muted cflow__text">{fixed}</p>
          ) : (
            <p className="muted cflow__text">{t("connectFlow.customText")}</p>
          )}
          {askUrl && (
            <Field label={t("connectors.serverUrl")} id="cflow-url" example={t("connectFlow.urlHelp")} error={urlError}>
              <Input
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setNeedsKey(null);
                }}
                placeholder="https://"
                inputMode="url"
              />
            </Field>
          )}
          {def === null && fixed === null && (
            <Field label={t("connectFlow.name")} id="cflow-name">
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t("connectFlow.namePlaceholder")}
              />
            </Field>
          )}
          {forWhom && (
            <ForWhom
              label={t("connectors.personal.forWhom")}
              value={personal ? "personal" : "team"}
              locked={!admin}
              note={t("connectors.personal.teamLocked")}
              onValueChange={setScope}
            />
          )}
          {githubOrgs && <GithubOrgs />}
          {appOffered && (
            <OptionList
              aria-label={t("connectFlow.github.how")}
              value={how}
              onValueChange={setHow}
              options={[
                {
                  value: "app",
                  title: t("connectFlow.github.app"),
                  tag: t("connectFlow.github.recommended"),
                  description: t("connectFlow.github.appText"),
                },
                {
                  value: "account",
                  title: t("connectFlow.github.account"),
                  description: t("connectFlow.github.accountText"),
                },
              ]}
            />
          )}
          {!viaApp && canOAuth && canKey && (
            <Disclosure
              summary={t("connectFlow.withKey")}
              className="cflow__more"
              open={keyOpen}
              onOpenChange={(opened) => {
                setKeyOpen(opened);
                // One way in at a time: the dialog's main button is that way's.
                if (opened) setOwnOpen(false);
              }}
            >
              {keyForm}
            </Disclosure>
          )}
          {!viaApp && !canOAuth && canKey && keyForm}
          {!viaApp && canHeaders && (
            <Disclosure
              summary={t("connectFlow.headers.title")}
              className="cflow__more"
              open={headersOpen}
              onOpenChange={setHeadersOpen}
            >
              <HeaderRows
                rows={headerRows}
                saved={savedHeaders}
                dropSaved={dropSaved}
                refused={refused}
                unreadable={unreadable}
                onChange={(rows, drop) => {
                  setHeaderRows(rows);
                  setDropSaved(drop);
                  setRefused(null);
                }}
              />
            </Disclosure>
          )}
          {!viaApp && ownOffered && (
            <Disclosure
              summary={t("connectFlow.ownClient.title")}
              className="cflow__more"
              open={ownOpen}
              onOpenChange={(opened) => {
                setOwnOpen(opened);
                if (opened) setKeyOpen(false);
                if (opened && !ownReady) document.getElementById("cflow-url")?.focus();
              }}
            >
              {ownOpen && !ownReady && (
                <div className="cflow__key">
                  <p className="small muted">{t("connectFlow.ownClient.addressFirst")}</p>
                </div>
              )}
              {ownOpen && ownReady && (
                <OwnClient
                  own={own}
                  guide={guide}
                  alert={notApproved ? needsKeyAlert : null}
                  disabled={busy}
                  onSaved={startOAuth}
                />
              )}
            </Disclosure>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter
        bar
        busyNote={connect.isPending ? steps : undefined}
        note={
          viaApp
            ? t("connectFlow.github.appNote")
            : replacing
              ? t(unchecked ? "connectFlow.replaceUnchecked" : "connectFlow.replace")
              : again && unchecked
                ? t("connectFlow.newAccountUnchecked")
                : personal
                  ? t(isGitHostConnector(def?.id) ? "connectors.personal.githubDone" : "connectors.personal.done")
                  : t("connectFlow.allCanUse")
        }
      >
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        {viaApp ? (
          <Button variant="primary" disabled={busy} loading={installApp.isPending} onClick={startApp}>
            {t("githubApp.install")}
          </Button>
        ) : ownForm ? (
          <Button
            variant="primary"
            type="submit"
            form="cflow-own"
            disabled={busy}
            loading={own.save.isPending || (connect.isPending && touched === "oauth")}
          >
            {t("connectFlow.ownClient.save")}
          </Button>
        ) : keyed ? (
          <Button
            variant="primary"
            disabled={busy}
            loading={(withKey.isPending || connect.isPending) && touched === "key"}
            onClick={submitKey}
          >
            {t("connectors.saveKey")}
          </Button>
        ) : (
          canOAuth && (
            <Button
              variant="primary"
              disabled={busy}
              loading={(connect.isPending || oauth.isPending) && touched === "oauth"}
              onClick={startOAuth}
            >
              {viaComposio
                ? t("connectFlow.continueInComposio")
                : def
                  ? t("connectFlow.continueIn", { name: connectorBrand(def) })
                  : t("connectors.connect")}
            </Button>
          )
        )}
      </DialogFooter>
    </>
  );
}

/**
 * The workspace's own OAuth app for a server that lets in only apps it approved (who manages connectors): the redirect
 * URI to register there, its client ID, secret and scopes. Saved, every sign-in to that server here uses it. The
 * dialog's main button ("Salvar e continuar") submits it and goes on to the sign-in at once.
 */
function OwnClient({
  own,
  guide,
  alert,
  disabled,
  onSaved,
}: {
  own: ReturnType<typeof useOwnOAuthClient>;
  /** The vendor's own steps, when we know them. */
  guide: string | null;
  /** Why the sign-in was refused, when it was. */
  alert: ReactNode;
  disabled: boolean;
  onSaved: () => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const saved = own.current.data?.client ?? null;
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [scopes, setScopes] = useState("");
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!saved) return;
    setClientId(saved.clientId);
    setScopes(saved.scopes ?? "");
  }, [saved]);
  if (own.current.isPending || own.current.error) {
    return (
      <div className="cflow__key">
        {alert}
        {own.current.error ? (
          <Alert tone="neutral">{errorText(t, own.current.error, i18n.language)}</Alert>
        ) : (
          <Skeleton height={120} />
        )}
      </div>
    );
  }
  const redirectUri = own.current.data?.redirectUri ?? "";
  const idError = touched && clientId.trim() === "" ? t("connectFlow.ownClient.clientIdMissing") : undefined;
  const save = () => {
    setTouched(true);
    if (clientId.trim() === "") return;
    own.save.mutate(
      { clientId: clientId.trim(), ...(secret.trim() ? { clientSecret: secret.trim() } : {}), scopes: scopes.trim() },
      {
        onSuccess: () => {
          setSecret("");
          onSaved();
        },
        onError: (error) => toast.show(errorText(t, error, i18n.language), "error"),
      },
    );
  };
  const issuer = own.current.data?.issuer ?? "";
  return (
    <form
      id="cflow-own"
      className="cflow__key"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {alert}
      <p className="small muted">{guide ?? t("connectFlow.ownClient.help")}</p>
      {/* A value to copy, not a field to fill: labelled like one, as tall as its words. A long address wraps whole. */}
      <div className="cflow__hgroup">
        <span className="ac-field__label">{t("connectFlow.ownClient.redirectUri")}</span>
        <CommandBlock command={redirectUri} labelled />
      </div>
      <Field label={t("connectFlow.ownClient.clientId")} id="cflow-client-id" error={idError}>
        <Input
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </Field>
      <Field
        label={t("connectFlow.ownClient.clientSecret")}
        id="cflow-client-secret"
        hint={{
          name: t("common.about", { label: t("connectFlow.ownClient.clientSecret") }),
          text: t("connectFlow.ownClient.clientSecretHelp"),
        }}
        example={saved?.hasSecret && saved.clientId === clientId.trim() ? t("connectFlow.ownClient.secretSaved") : null}
      >
        <Input
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field
        label={t("connectFlow.ownClient.scopes")}
        id="cflow-client-scopes"
        hint={{
          name: t("common.about", { label: t("connectFlow.ownClient.scopes") }),
          text: t("connectFlow.ownClient.scopesHelp"),
        }}
      >
        <Input
          value={scopes}
          onChange={(e) => setScopes(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </Field>
      {saved && (
        <div className="ac-acts">
          <Button
            variant="ghost"
            disabled={disabled || own.remove.isPending}
            onClick={() =>
              own.remove.mutate(issuer, {
                onSuccess: () => {
                  setClientId("");
                  setScopes("");
                  toast.show(t("connectFlow.ownClient.removed"));
                },
                onError: (error) => toast.show(errorText(t, error, i18n.language), "error"),
              })
            }
          >
            {t("connectFlow.ownClient.remove")}
          </Button>
        </div>
      )}
    </form>
  );
}

/**
 * Header names as a person says a list ("X-API-Key e X-Tenant"), each one as code: a name is one word of up to 64
 * characters, which breaks wherever its line ends.
 */
export function HeaderNames({ names }: { names: string[] }) {
  const { i18n } = useTranslation();
  return new Intl.ListFormat(i18n.language).formatToParts(names).map((part, i) =>
    part.type === "element" ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes while it shows
      <code key={i}>{part.value}</code>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: separators have no identity of their own
      <Fragment key={i}>{part.value}</Fragment>
    ),
  );
}

/**
 * The request headers of a server by address: a name and a value per row, the value typed as a secret. On Reconectar
 * the saved ones come first, by name: "Remover" sends none of them any more, and typing a row replaces them all, which
 * their line then says. Saved ones that couldn't be read (`unreadable`) are no longer said to stay: that refusal takes
 * the line, with "Remover" at its end.
 */
function HeaderRows({
  rows,
  saved,
  dropSaved,
  refused,
  unreadable,
  onChange,
}: {
  rows: HeaderRow[];
  saved: string[];
  dropSaved: boolean;
  refused: HeaderRefused | null;
  unreadable: HeaderRefused | null;
  onChange: (rows: HeaderRow[], dropSaved: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const nextId = useRef(1);
  const addButton = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  // A removed row takes the focus with it: it goes to the button that adds one, once that button is on again.
  useEffect(() => {
    if (!removed.current) return;
    removed.current = false;
    addButton.current?.focus();
  });
  const box = useRef<HTMLDivElement>(null);
  // With many rows a refusal lands below what the dialog shows.
  useEffect(() => {
    if (refused || unreadable) box.current?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
  }, [refused, unreadable]);
  const full = rows.length >= MAX_REQUEST_HEADERS;
  const line = savedHeadersLine(rows, dropSaved, unreadable !== null);
  const set = (id: number, patch: Partial<RequestHeader>) =>
    onChange(
      rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
      dropSaved,
    );
  return (
    <div ref={box} className="cflow__headers">
      <p className="small muted">{t("connectFlow.headers.help")}</p>
      {saved.length > 0 && (
        <p className="small">
          {line.says === "unreadable" && unreadable ? (
            // The alert is the refusal alone: the link ends its line, outside what a screen reader announces.
            <span className="ac-field__error" role="alert">
              {errorText(t, unreadable.error, i18n.language)}
            </span>
          ) : (
            <Trans
              i18nKey={line.says === "saved" ? "connectFlow.headers.saved" : "connectFlow.headers.dropping"}
              count={saved.length}
              components={{ names: <HeaderNames names={saved} /> }}
            />
          )}
          {line.action && (
            <>
              {" "}
              <Button variant="link" onClick={() => onChange(rows, line.action === "drop")}>
                {t(line.action === "drop" ? "connectFlow.headers.drop" : "connectFlow.headers.undo")}
              </Button>
            </>
          )}
        </p>
      )}
      {rows.length > 0 && (
        <div className="cflow__hgroup">
          <div className="cflow__hrow" aria-hidden="true">
            <span className="ac-field__label">{t("connectFlow.name")}</span>
            <span className="ac-field__label">{t("connectFlow.headers.value")}</span>
          </div>
          <ul className="cflow__hrows">
            {rows.map((row, i) => {
              const wrong = refused?.row === row.id ? refused : null;
              const errorId = `cflow-header-${row.id}-error`;
              return (
                <li key={row.id} className="cflow__hrow">
                  <Input
                    value={row.name}
                    placeholder={HEADER_NAME_EXAMPLE}
                    maxLength={MAX_HEADER_NAME}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-label={t("connectFlow.headers.nameOf", { n: i + 1 })}
                    aria-describedby={wrong ? errorId : undefined}
                    invalid={wrong?.field === "name"}
                    onChange={(e) => set(row.id, { name: e.target.value })}
                  />
                  <Input
                    type="password"
                    value={row.value}
                    autoComplete="off"
                    aria-label={t("connectFlow.headers.valueOf", { n: i + 1 })}
                    aria-describedby={wrong ? errorId : undefined}
                    invalid={wrong?.field === "value"}
                    onChange={(e) => set(row.id, { value: e.target.value })}
                  />
                  <CloseButton
                    label={t("connectFlow.headers.remove", { n: i + 1 })}
                    onClick={() => {
                      removed.current = true;
                      onChange(
                        rows.filter((other) => other.id !== row.id),
                        dropSaved,
                      );
                    }}
                  />
                  {wrong && (
                    <span id={errorId} className="ac-field__error" role="alert">
                      {errorText(t, wrong.error, i18n.language)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {refused && refused.row === null && (
        <span className="ac-field__error" role="alert">
          {errorText(t, refused.error, i18n.language)}
        </span>
      )}
      <div className="cflow__hadd">
        <Button
          ref={addButton}
          size="sm"
          icon="plus"
          disabled={full}
          aria-describedby={full ? "cflow-headers-full" : undefined}
          onClick={() => onChange([...rows, { id: nextId.current++, name: "", value: "" }], dropSaved)}
        >
          {t("connectFlow.headers.add")}
        </Button>
        {full && (
          <span id="cflow-headers-full" className="small muted">
            {t("errors.connector.headersTooMany", { max: MAX_REQUEST_HEADERS })}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The organizations GitHub lets us reach, on Reconectar: GitHub's sign-in asks about them only the first time, so it
 * comes straight back and more of them are granted on its own page. Coming back from either, this says what changed.
 */
function GithubOrgs() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const access = useGithubAccess(org.id);
  const [kept] = useState(readGithubOrgs);
  useEffect(forgetGithubOrgs, []);
  const orgs = access.data?.orgs ?? null;
  const manageUrl = access.data?.manageUrl;
  const [opened, setOpened] = useState<readonly string[] | null>(null);
  const before = kept ?? opened;
  const change = before && orgs && !access.isFetching ? orgAccessChange(t, before, orgs) : null;
  return (
    <section className="cflow__orgs" aria-label={t("connectFlow.githubOrgs.title")}>
      <h3 className="cflow__orgs-title">{t("connectFlow.githubOrgs.title")}</h3>
      {access.isPending ? (
        <Skeleton height={24} />
      ) : orgs === null ? (
        <>
          <p className="small muted">{t("connectFlow.githubOrgs.failed")}</p>
          <Button size="sm" loading={access.isFetching} onClick={() => void access.refetch()}>
            {t("common.retry")}
          </Button>
        </>
      ) : orgs.length > 0 ? (
        <ul className="cflow__orgs-list">
          {orgs.map((o) => (
            <li key={o}>
              <Chip>{o}</Chip>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">{t("connectFlow.githubOrgs.none")}</p>
      )}
      {change && (
        <p className="small" aria-live="polite">
          {change}
        </p>
      )}
      {manageUrl && (
        <>
          <p className="small muted">
            <HintLine
              name={t("common.about", { label: t("connectFlow.githubOrgs.title") })}
              hint={t("connectFlow.githubOrgs.lead")}
            >
              {t("connectFlow.githubOrgs.short")}
            </HintLine>
          </p>
          <Button
            asChild
            size="sm"
            // In a dialog, the desktop app's link routing (lib/desktop.ts) takes the click before React's `onClick`.
            onClickCapture={() => {
              if (orgs) setOpened(orgs);
            }}
          >
            <a href={manageUrl} target="_blank" rel="noreferrer">
              {t("connectFlow.githubOrgs.open")}
            </a>
          </Button>
        </>
      )}
    </section>
  );
}

/**
 * The end of connecting: who can use it and how many actions ask, in a sentence, with "Pronto". A server's tools
 * already work at the levels they came in with (ADR 0016 addendum of 2026-12-09). Tools that couldn't be read are
 * said too, as their step under Adjust says them. An app that brings a routine (ADR 0242) shows it on under that,
 * and Done makes it.
 */
function DoneStep({ item, onAdjust, onClose }: { item: ConnectedItem; onAdjust: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const agents = useAgents(org.id);
  // Every agent uses a catalog app once it is connected.
  const offer = useRoutineOffer(item.def?.id, agents.data, agents.isPending);
  const startRoutine = useStartRoutine();
  return (
    <ConnectedDone
      text={item.ownerUserId ? t("connectors.personal.done") : connectedSummary(t, item)}
      onAdjust={onAdjust}
      onClose={() => {
        if (offerTaken(offer)) startRoutine(offer);
        onClose();
      }}
      primary={
        // Done waits for the routine's line to load: pressed now, it would make nothing.
        offer.loading ? (
          <Button variant="primary" loading>
            {t("connectFlow.done.ok")}
          </Button>
        ) : undefined
      }
    >
      {item.toolsError && <Alert>{t("toolReview.unreadable", { reason: item.toolsError })}</Alert>}
      <RoutineOfferRow offer={offer} />
    </ConnectedDone>
  );
}

/**
 * How connecting anything ends, inside its dialog: one sentence on who can use it, then "Ajustar" (the detail) and
 * "Pronto", or `primary` in its place.
 */
export function ConnectedDone({
  text,
  children,
  busy,
  primary,
  onAdjust,
  onClose,
}: {
  text: string;
  children?: ReactNode;
  busy?: boolean;
  primary?: ReactNode;
  onAdjust: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <DialogBody className="cflow__body">
        <p className="cflow__text">{text}</p>
        {children}
      </DialogBody>
      <DialogFooter bar>
        <Button disabled={busy} onClick={onAdjust}>
          {t("connectFlow.done.adjust")}
        </Button>
        {primary || (
          <Button variant="primary" onClick={onClose}>
            {t("connectFlow.done.ok")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

/** A catalog connector's tools for the read-only review (classified by our scopes). */
function catalogReviewTools(t: TFunction, item: ConnectedItem): ReviewTool[] {
  const prefix = item.def ? item.def.id : null;
  return (item.def?.tools ?? []).map((tool) => {
    const parts = partsOf(tool.name, prefix);
    const level = catalogToolClass(tool);
    return {
      name: tool.name,
      label: toolName(t, parts, tool.name),
      description: "",
      subject: parts.subject,
      level,
      suggested: level,
      reason: null,
      sensitive: tool.sensitive,
      pending: false,
      savedLabel: humanize(tool.name),
    };
  });
}

/**
 * A server by address's own instructions (MCP's `instructions`, ADR 0016 addendum of 2026-11-22): a setting whose
 * switch says whether agents get them, saved with the step's Continuar, then the text as agents read it, as written
 * (outside words: nothing in them made a link or a chip), in a well, folded as a long text on a page is (`FoldedBody`).
 * A server that sends none says so, with no switch.
 */
function ServerInstructions({
  server,
  on,
  onChange,
}: {
  server: CustomServer;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const view = instructionsView(t, i18n.language, server, on);
  if (view.kind === "hidden") return null;
  if (view.kind === "none") return <SettingRow title={view.title} status={view.status} />;
  return (
    <section className="cflow-notes" aria-label={view.title} data-off={view.faded ? true : undefined}>
      <SettingRow
        title={view.title}
        hint={{ name: t("common.about", { label: view.title }), text: view.hint }}
        status={view.status}
        htmlFor="cflow-notes-use"
      >
        <Switch id="cflow-notes-use" checked={on} onCheckedChange={onChange} />
      </SettingRow>
      <FoldedBody body={view.text} plain />
    </section>
  );
}

/**
 * Step 2: "Revise o que o agente pode fazer sozinho".
 * Servers by address: every tool comes in working at its level (a guess asks
 * for approval and says "Nova"); the person changes what they want. Ours:
 * read-only, by scope.
 */
function ToolsStep({
  item,
  naming,
  onNext,
  onClose,
}: {
  item: ConnectedItem;
  /** A new account the provider didn't name: its name, editable, above its tools. */
  naming: boolean;
  onNext: (item: ConnectedItem) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const catalog = useCatalog();
  const { save, refresh } = useCustomServerAction(org.id);
  const rename = useRenameConnection(org.id);
  const [server, setServer] = useState(item.server);
  const [label, setLabel] = useState(item.label);
  const [labelError, setLabelError] = useState<string | null>(null);
  const tools = server ? reviewToolsOf(t, server) : [];
  const [state, setState] = useState<ToolReviewState>({ levels: {}, decided: new Set() });
  // Saved with Continuar, beside the tools' levels. An older server leaves it out: on.
  // Kept from when the step opened: fresher data must not move it under the draft.
  const [startedOn] = useState(item.server?.useInstructions ?? true);
  const [useInstructions, setUseInstructions] = useState(startedOn);
  const next = (saved?: CustomServer) => onNext(saved ? fromServer(saved, catalog.data?.connectors ?? []) : item);
  const name = itemName(t, item);

  if (!server) {
    const list = catalogReviewTools(t, item);
    return (
      <>
        <DialogBody className="cflow__body">
          <p className="muted cflow__text">{t("toolReview.catalogLead", { name })}</p>
          {list.length === 0 ? <p className="muted">{t("toolReview.noTools")}</p> : <ToolLevelsView tools={list} />}
        </DialogBody>
        <DialogFooter bar>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => next()}>
            {t("connectFlow.next")}
          </Button>
        </DialogFooter>
      </>
    );
  }

  const saveAll = async () => {
    const wanted = label.trim();
    let named = server.label;
    if (naming && wanted && wanted !== server.label) {
      try {
        named = (await rename.mutateAsync({ id: server.id, label: wanted })).label;
      } catch (error) {
        setLabelError(errorText(t, error, i18n.language));
        return;
      }
    }
    save.mutate(
      {
        id: server.id,
        label: named,
        tools: reviewDecisions(tools, state.levels, state.decided),
        ...instructionsSave(server, useInstructions, startedOn),
      },
      { onSuccess: (saved) => next(saved) },
    );
  };

  return (
    <>
      <Locked when={save.isPending || rename.isPending}>
        <DialogBody className="cflow__body tr-body">
          {naming && (
            <Field
              label={t("connectFlow.accountName")}
              id="cflow-account"
              hint={{
                name: t("common.about", { label: t("connectFlow.accountName") }),
                text: t("connectFlow.accountNameHelp"),
              }}
              error={labelError ?? undefined}
            >
              <Input
                value={label}
                maxLength={80}
                onChange={(e) => {
                  setLabel(e.target.value);
                  setLabelError(null);
                }}
              />
            </Field>
          )}
          <div className="cflow__lead">
            {server.toolsError ? (
              <Alert>{t("toolReview.unreadable", { reason: server.toolsError })}</Alert>
            ) : (
              <p className="muted cflow__text">{t("toolReview.lead", { count: tools.length, name })}</p>
            )}
            <Button
              size="sm"
              variant="ghost"
              icon="repeat"
              disabled={refresh.isPending}
              loading={refresh.isPending}
              onClick={() => refresh.mutate(server.id, { onSuccess: (fresh) => setServer(fresh) })}
            >
              {server.toolsError ? t("common.retry") : t("toolReview.refresh")}
            </Button>
          </div>
          {tools.length === 0 ? (
            server.toolsError ? null : (
              <p className="muted">{t("toolReview.noTools")}</p>
            )
          ) : (
            <ToolReview name={name} tools={tools} state={state} onChange={setState} />
          )}
          <ServerInstructions server={server} on={useInstructions} onChange={setUseInstructions} />
        </DialogBody>
      </Locked>
      <DialogFooter bar note={t("toolReview.later")}>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={save.isPending || rename.isPending}
          loading={save.isPending || rename.isPending}
          onClick={() => void saveAll()}
        >
          {t("connectFlow.next")}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Step 3: "Todos os agentes" on top (the main choice: it sets every agent), then one level per agent; "Liberar"
 * merges them into each agent's grants.
 */
function WhoStep({ item, onBack, onClose }: { item: ConnectedItem; onBack: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const myRoleIds = useMyRoleIds();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const agents = useAgents(org.id);
  // A personal connection goes on for the agents its person may change (their own, and the ones they manage); a team
  // one for the agents the person manages (ADR 0085 addendum of 2026-11-17): the server refuses the rest.
  const list = (agents.data ?? []).filter((a) =>
    item.ownerUserId ? canEditAudience(org, a, me.user.id, myRoleIds) : managesAgent(a),
  );
  const access = useAgentsAccess(list);
  const resourceId = `connector:${item.id}`;
  const current = (agentId: string) => levelIn(access.byAgent.get(agentId), resourceId);
  const [who, setWho] = useState<Record<string, LevelState> | null>(null);
  const loaded = agents.isSuccess && !access.loading && !access.fetching;
  // Starts once from each agent's level, read fresh: a connection made a moment ago is already every agent's.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the fresh trees arrive
  useEffect(() => {
    if (loaded && who === null) setWho(Object.fromEntries(list.map((a) => [a.id, current(a.id)])));
  }, [loaded]);
  const ready = who !== null;
  const picked = (agentId: string) => who?.[agentId] ?? "none";
  const levelLabel = (l: LevelState) => t(`access.level.${l}`);
  // The connection's own levels (no "Ler" when none of its tools only reads), from any agent's fresh tree.
  const tree = list.map((a) => access.byAgent.get(a.id)).find((x) => x !== undefined);
  const levels = (tree && resourcesOf(tree).find((r) => r.id === resourceId)?.levels) ?? LEVELS;
  const options = (agentId: string) => [
    ...levels.map((l) => ({ value: l as LevelState, label: levelLabel(l) })),
    // Granted tool by tool before: shown as is until a level is picked.
    ...(current(agentId) === "custom" ? [{ value: "custom" as LevelState, label: levelLabel("custom") }] : []),
  ];
  const asks = asksCount(t, item);

  const grant = useMutation({
    mutationFn: async () => {
      const changed = list.filter((a) => {
        const level = picked(a.id);
        return level !== "custom" && level !== current(a.id);
      });
      for (const a of changed) {
        const saved = await saveLevels(api, org.id, a.id, { [resourceId]: picked(a.id) as Level });
        qc.setQueryData(keys.agentAccess(org.id, a.id), saved);
      }
      return changed.length;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.access(org.id) });
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "org" && q.queryKey[4] === "scopes" });
      const count = list.filter((a) => picked(a.id) !== "none").length;
      toast.show(t("connectFlow.saved", { count, name: itemName(t, item) }));
      onClose();
    },
  });

  return (
    <>
      <Locked when={grant.isPending}>
        <DialogBody className="cflow__body">
          {!ready ? (
            <LoadingList count={3} />
          ) : list.length === 0 ? (
            <p className="muted">{t("connectFlow.noAgents")}</p>
          ) : (
            <>
              {list.length > 1 && (
                <div className="cflow-agent cflow-agent--all">
                  <span className="cflow-agent__all-icon" aria-hidden="true">
                    <Icon name="members" size={16} />
                  </span>
                  <span className="cflow-agent__name">
                    <span>{t("connectFlow.everyone")}</span>
                    <span className="small muted">{t("connectFlow.everyoneCount", { count: list.length })}</span>
                  </span>
                  <Segmented<LevelState | "">
                    size="sm"
                    label={t("connectFlow.everyoneLevel")}
                    value={sharedLevel(list.map((a) => picked(a.id))) ?? ""}
                    onValueChange={(l) => {
                      if (l) setWho(Object.fromEntries(list.map((a) => [a.id, l])));
                    }}
                    options={levels.map((l) => ({ value: l, label: levelLabel(l) }))}
                  />
                </div>
              )}
              <ul className="cflow-agents">
                {list.map((a) => (
                  <li key={a.id} className="cflow-agent">
                    <AgentAvatar agentId={a.id} name={a.name} size="sm" />
                    <span className="cflow-agent__name">
                      <span>{a.name}</span>
                      {a.role && <span className="small muted">{a.role}</span>}
                    </span>
                    <Segmented
                      size="sm"
                      label={t("connectFlow.levelOf", { name: a.name })}
                      value={picked(a.id)}
                      onValueChange={(l) => setWho((w) => ({ ...w, [a.id]: l }))}
                      options={options(a.id)}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="small muted cflow__asks ac-iconline">
            <Icon name="lock" />
            {asks > 0 ? t("connectFlow.asksCount", { count: asks }) : t("connectFlow.asksDefault")}
          </p>
        </DialogBody>
      </Locked>
      <DialogFooter bar>
        <Button disabled={grant.isPending} onClick={onBack}>
          {t("connectFlow.back")}
        </Button>
        <Button
          variant="primary"
          disabled={!ready || grant.isPending}
          loading={grant.isPending}
          onClick={() => grant.mutate()}
        >
          {t("connectFlow.grant")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** How to make the key at the vendor, step by step, and a link to where the steps start. */
function KeyGuide({ id, name }: { id: KeyGuideId; name: string }) {
  const { t } = useTranslation();
  return (
    <div className="mail-howto">
      <b>{t("connectFlow.keyGuide.title")}</b>
      <ol className="mail-howto__steps small">
        {(["1", "2", "3", "4"] as const).map((n) => (
          <li key={n}>{codeAndBold(t(`connectFlow.keyGuide.${id}.${n}`))}</li>
        ))}
      </ol>
      <a className="ac-link small mail-howto__link" href={KEY_GUIDES[id]} target="_blank" rel="noreferrer noopener">
        <Icon name="external" size={14} />
        {t("connectFlow.keyGuide.open", { name })}
      </a>
    </div>
  );
}
