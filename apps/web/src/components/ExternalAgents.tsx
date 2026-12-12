import type {
  ExternalAgent,
  ExternalAgentsList,
  ExternalAgentTemplate,
  ExternalAgentWithToken,
  ExternalTestWakeResult,
  ExternalWebhookAuth,
} from "@agenteschat/client";
import { keys, useExternalAgentActions, useExternalAgents } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  EXTERNAL_HEADER_NAME_MAX,
  EXTERNAL_WAKE_BODY_MAX,
  EXTERNAL_WAKE_PLACEHOLDERS,
  EXTERNAL_WEBHOOK_AUTHS,
  EXTERNAL_WEBHOOK_KEY_MAX,
  EXTERNAL_WEBHOOK_URL_MAX,
  externalAgentActions,
  externalAgentFacts,
  testWakeLine,
  webhookAuthOf,
} from "@agenteschat/client/lib/external-agents";
import { can } from "@agenteschat/client/lib/permissions";
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  Icon,
  type IconName,
  Input,
  iconNames,
  List,
  Locked,
  MenuItem,
  MoreMenu,
  OptionList,
  Select,
  SettingNote,
  Textarea,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { HelpLink } from "@/components/HelpLink";
import { ErrorState, LoadingList } from "@/components/Loading";
import { CommandBlock } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { useToast } from "@/lib/toast";
import { manifestUrl } from "./agent-hub/policy";
import { T3SettingsDialog } from "./T3SettingsDialog";
import "./ai-apps.css";

type Confirm =
  | { kind: "newToken"; x: ExternalAgent }
  | { kind: "revoke"; x: ExternalAgent }
  | { kind: "rotate"; x: ExternalAgent }
  | { kind: "disconnect"; x: ExternalAgent; grantId: string; app: string };
/** What shows once: its `/mcp` token, or its webhook's `whsec_` signing secret. */
type Shown = { name: string; value: string; secret?: boolean };
type Tested = { name: string; results: ExternalTestWakeResult[] };
/** The one guided setup chosen, or the manual one (ADR 0281 §5). */
const MANUAL = "manual";
/** A header name as receivers name theirs: an example, the same in every language. */
const HEADER_EXAMPLE = "X-Api-Key";

/** A handle from a name, as the agents' own form makes one: lower case, letters, digits, `-` and `_`. */
const handleOf = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

const iconOf = (name: string): IconName => ((iconNames as string[]).includes(name) ? (name as IconName) : "agent");

/**
 * Settings › Connectors › External agents (ADR 0281): agents whose brain lives outside (a ChatGPT dot, a Grok Bot,
 * any MCP client). Each connects to `/mcp` as itself, with its own token or by signing in "as this agent"; its wakes go
 * to its MCP event subscriptions and its outgoing webhook. Set up from a template or by hand, with a test wake to check
 * it (ADR 0281 §5). Its token and a signed webhook's secret show once; a webhook's key never comes back.
 * Every member sees it: their own personal external agents (ADR 0283 §10) are theirs to make and manage here, and who
 * manages agents also sees the workspace's.
 */
export function ExternalAgentsSection({
  start = false,
  onDone,
  agentId,
}: {
  start?: boolean;
  onDone?: () => void;
  agentId?: string;
} = {}) {
  const [made, setMade] = useState<{ id: string; url: string } | null>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const list = useExternalAgents(org.id);
  const { testWake } = useExternalAgentActions(org.id);
  const look = useRightHandLook();
  const [t3, setT3] = useState<ExternalAgent | "new" | null>(null);
  const [creating, setCreating] = useState(start);
  const [webhookOf, setWebhookOf] = useState<ExternalAgent | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [shown, setShown] = useState<Shown[]>([]);
  const [tested, setTested] = useState<Tested | null>(null);
  const agents = (list.data?.externalAgents ?? []).filter((x) => !agentId || x.agent.id === agentId);
  const show = (out: ExternalAgentWithToken) => {
    const name = out.externalAgent.agent.name;
    setShown([
      { name, value: out.token },
      ...(out.webhookSecret ? [{ name, value: out.webhookSecret, secret: true }] : []),
    ]);
  };
  const sendTest = (x: ExternalAgent) =>
    testWake.mutate(x.agent.id, {
      onSuccess: (out) => setTested({ name: x.agent.name, results: out.results }),
      onError: (err: unknown) => toast.show(errorText(t, err)),
    });
  return (
    <>
      {start && !list.data && (
        <Dialog
          open
          title={t("agentHubWeb.connect")}
          closeLabel={t("common.close")}
          onOpenChange={(o) => !o && onDone?.()}
        >
          <DialogBody>
            {list.isError ? (
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            ) : (
              <LoadingList count={2} />
            )}
          </DialogBody>
        </Dialog>
      )}
      {!start && (
        <>
          {!agentId && (
            <Card aria-labelledby="external-mcp" className="apps-server">
              <span className="list-col apps-server__text">
                <h2 id="external-mcp" className="ac-card__title">
                  {t("externalAgents.server")}
                </h2>
                <span className="small muted">{t("externalAgents.serverHelp")}</span>
              </span>
              {list.data && (
                <div className="apps-server__address">
                  <CommandBlock command={list.data.mcpUrl} copied={t("externalAgents.serverCopied")} />
                </div>
              )}
              <Button icon="plus" onClick={() => setT3("new")}>
                {t("externalAgents.t3.add")}
              </Button>
              {agents.length > 0 && (
                <Button
                  className="apps-server__connect"
                  variant="primary"
                  icon="plus"
                  onClick={() => setCreating(true)}
                >
                  {t("externalAgents.add")}
                </Button>
              )}
            </Card>
          )}
          {list.isLoading ? (
            <LoadingList count={2} trailing />
          ) : list.isError && !list.data ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : agentId && !agents.length ? (
            <SettingNote icon="info">{t("agentHubWeb.external")}</SettingNote>
          ) : agents.length === 0 ? (
            <EmptyState
              size="panel"
              agent={look}
              title={t("externalAgents.emptyTitle")}
              actions={
                <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                  {t("externalAgents.add")}
                </Button>
              }
            >
              {t("externalAgents.empty")}
            </EmptyState>
          ) : (
            <List aria-label={t("settings.section.external")}>
              {agents.map((x) => (
                <div key={x.agent.id} className="ac-list__row app-row ac-mediarow ac-mediarow--row">
                  <span className="ac-mediarow__face">
                    <AgentAvatar agentId={x.agent.id} name={x.agent.name} size="sm" />
                  </span>
                  <span className="ac-mediarow__head">
                    <span className="list-title">
                      <span className="app-row__name">{x.agent.name}</span>
                      <span className="small muted">@{x.agent.handle}</span>
                      {x.agent.scope === "personal" && <Chip>{t("externalAgents.personal")}</Chip>}
                    </span>
                  </span>
                  <span className="ac-mediarow__end">
                    <T3Destination x={x} open={() => setT3(x)} />
                    <RowMenu
                      x={x}
                      onWebhook={() => setWebhookOf(x)}
                      onConfirm={setConfirm}
                      onTest={() => sendTest(x)}
                    />
                  </span>
                  <span className="ac-mediarow__body small muted">{externalAgentFacts(t, i18n.language, x)}</span>
                </div>
              ))}
            </List>
          )}
          <p className="page__note">
            <HelpLink slug="external-agents">{t("externalAgents.help")}</HelpLink>
          </p>
        </>
      )}
      {made && !shown.length && (
        <FinishConnection
          made={made}
          onClose={() => {
            setMade(null);
            onDone?.();
          }}
          onOpen={() => {
            setMade(null);
            onDone?.();
            void navigate({
              to: "/org/$orgId/agents/$agentId",
              params: { orgId: org.id, agentId: made.id },
              search: { tab: "tools" },
            });
          }}
        />
      )}
      {t3 && (
        <T3SettingsDialog
          agent={t3 === "new" ? null : t3.agent}
          onMade={(x) => {
            setT3(x);
            void qc.invalidateQueries({ queryKey: keys.agents(org.id) });
            void list.refetch();
          }}
          onClose={() => {
            setT3(null);
            onDone?.();
          }}
        />
      )}
      {creating && list.data && (
        <CreateDialog
          setup={list.data}
          start={start}
          onT3={() => {
            setCreating(false);
            setT3("new");
          }}
          onClose={() => {
            setCreating(false);
            onDone?.();
          }}
          onMade={(out, url) => {
            if (start || url) setMade({ id: out.externalAgent.agent.id, url });
            setCreating(false);
            show(out);
          }}
        />
      )}
      {webhookOf && list.data && (
        <WebhookDialog
          x={webhookOf}
          setup={list.data}
          onClose={() => setWebhookOf(null)}
          onSecret={(value) => setShown([{ name: webhookOf.agent.name, value, secret: true }])}
        />
      )}
      <ConfirmDialog
        confirm={confirm}
        onClose={() => setConfirm(null)}
        onShown={show}
        onSecret={(name, value) => setShown([{ name, value, secret: true }])}
      />
      {shown[0] && <ShownOnce key={shown[0].value} shown={shown[0]} onClose={() => setShown(shown.slice(1))} />}
      {tested && <TestedDialog tested={tested} onClose={() => setTested(null)} />}
    </>
  );
}

function RowMenu({
  x,
  onWebhook,
  onConfirm,
  onTest,
}: {
  x: ExternalAgent;
  onWebhook: () => void;
  onConfirm: (c: Confirm) => void;
  onTest: () => void;
}) {
  const { t } = useTranslation();
  const can = externalAgentActions(x);
  return (
    <span className="ac-captail ac-captop">
      <MoreMenu label={t("externalAgents.actions", { name: x.agent.name })}>
        <MenuItem icon="link" onSelect={onWebhook}>
          {t("externalAgents.webhook")}
        </MenuItem>
        {can.includes("testWake") && (
          <MenuItem icon="send" onSelect={onTest}>
            {t("externalAgents.test.action")}
          </MenuItem>
        )}
        {can.includes("rotateSecret") && (
          <MenuItem icon="key" onSelect={() => onConfirm({ kind: "rotate", x })}>
            {t("externalAgents.rotate")}
          </MenuItem>
        )}
        <MenuItem icon="key" onSelect={() => onConfirm({ kind: "newToken", x })}>
          {t("externalAgents.newToken")}
        </MenuItem>
        {can.includes("revoke") && (
          <MenuItem icon="block" danger onSelect={() => onConfirm({ kind: "revoke", x })}>
            {t("externalAgents.revoke")}
          </MenuItem>
        )}
        {x.connections.map((c) => (
          <MenuItem
            key={c.id}
            icon="block"
            danger
            onSelect={() => onConfirm({ kind: "disconnect", x, grantId: c.id, app: c.name })}
          >
            {t("externalAgents.disconnect", { app: c.name })}
          </MenuItem>
        ))}
      </MoreMenu>
    </span>
  );
}

/** A template's guided steps, in order (keys of `externalAgents.steps`). */
function Steps({ template }: { template: ExternalAgentTemplate }) {
  const { t } = useTranslation();
  return (
    <ol className="mail-howto__steps small" aria-label={t("externalAgents.stepsTitle")}>
      {template.steps.map((key) => (
        <li key={key}>{t(`externalAgents.steps.${key}` as never)}</li>
      ))}
    </ol>
  );
}

/** "Manual / generic": the raw pieces, the MCP address, how it signs in and the wake's schema. */
function ManualPieces({ setup }: { setup: ExternalAgentsList }) {
  const { t } = useTranslation();
  return (
    <div className="apps-token">
      <span className="small muted">{t("externalAgents.signIn")}</span>
      <CommandBlock command={setup.mcpUrl} copied={t("externalAgents.serverCopied")} />
      {setup.schemaUrl && (
        <span className="small">
          <a className="ac-link" href={setup.schemaUrl} target="_blank" rel="noopener noreferrer">
            {t("externalAgents.schema")}
          </a>
          <span className="muted"> · {t("externalAgents.schemaHelp")}</span>
        </span>
      )}
    </div>
  );
}

/** A new external agent: a template's guided setup or the manual one, its name and handle, and its webhook. */
function CreateDialog({
  start,
  onT3,
  setup,
  onClose,
  onMade,
}: {
  start: boolean;
  onT3: () => void;
  setup: ExternalAgentsList;
  onClose: () => void;
  onMade: (out: ExternalAgentWithToken, url: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { create } = useExternalAgentActions(org.id);
  // Who manages agents picks whose it is; everyone else makes their own (ADR 0283 §10).
  const picks = can(org, "manage_agents");
  const [scope, setScope] = useState<"personal" | "workspace">(picks && !start ? "workspace" : "personal");
  const [url, setUrl] = useState("");
  const templates = setup.templates ?? [];
  const [choice, setChoice] = useState<string>(templates[0]?.id ?? MANUAL);
  const template = templates.find((x) => x.id === choice) ?? null;
  const [name, setName] = useState(template?.suggested.name ?? "");
  const [handle, setHandle] = useState<string | null>(null);
  const [hook, setHook] = useState<HookState>(() => hookOf(template));
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim();
  const at = handle ?? handleOf(clean);
  const pending = create.isPending;
  const manual = choice === MANUAL;
  const withWebhook = manual || template?.wake === "webhook";
  const pick = (id: string) => {
    const next = templates.find((x) => x.id === id) ?? null;
    // A name still the last template's suggestion follows the new choice; one typed stays.
    const suggested = templates.find((x) => x.id === choice)?.suggested.name ?? "";
    if (!clean || clean === suggested) {
      setName(next?.suggested.name ?? "");
      setHandle(null);
    }
    setHook(hookOf(next));
    setUrl("");
    setChoice(id);
  };
  const submit = () => {
    if (!clean || at.length < 2 || pending || (url && !manifestUrl(url))) return;
    setError(null);
    create.mutate(
      {
        name: clean,
        handle: at,
        ...(scope === "personal" ? { scope } : {}),
        ...(template ? { template: template.id } : {}),
        ...(withWebhook && !url && hook.url.trim() ? webhookInput(hook, manual) : {}),
      },
      {
        onSuccess: (out) => onMade(out, manifestUrl(url) ?? ""),
        onError: (err: unknown) => setError(errorText(t, err)),
      },
    );
  };
  return (
    // Not dismissed while it is being made: closed then, the token it answers with would never show.
    <Dialog
      open
      onOpenChange={(o) => !o && !pending && onClose()}
      title={t(start ? "agentHubWeb.connect" : "externalAgents.add")}
      closeLabel={t("common.close")}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Locked when={pending}>
          <DialogBody className="apps-token">
            {picks ? (
              <div className="apps-field" style={{ gap: 6 }}>
                <OptionList
                  aria-label={t("externalAgents.add")}
                  value={scope}
                  onValueChange={setScope}
                  options={[
                    {
                      value: "workspace" as const,
                      title: t("externalAgents.forWorkspace"),
                    },
                    {
                      value: "personal" as const,
                      title: t("externalAgents.forMe"),
                      description: t("externalAgents.forMeHelp"),
                    },
                  ]}
                />
              </div>
            ) : (
              <SettingNote icon="info" quiet>
                {t("externalAgents.forMeHelp")}
              </SettingNote>
            )}
            <OptionList
              leadingOnTitle
              aria-label={t("externalAgents.choose")}
              value={choice}
              onValueChange={(id) => (id === "t3" ? onT3() : pick(id))}
              options={[
                ...templates.map((x) => ({
                  value: x.id,
                  title: x.id === "chatgpt" ? t("agentHubWeb.dot") : x.name,
                  tag: t("externalAgents.templateBy", { maker: x.maker }),
                  description: t(`externalAgents.via.${x.wake}`),
                  leading: <Icon name={iconOf(x.icon)} />,
                  children: <Steps template={x} />,
                })),
                {
                  value: "t3",
                  title: t("externalAgents.t3.name"),
                  description: t("agentHubWeb.t3"),
                  leading: <Icon name="code" />,
                },
                {
                  value: MANUAL,
                  title: t(start ? "agentHubWeb.other" : "externalAgents.manual"),
                  description: t("agentHubWeb.otherHelp"),
                  leading: <Icon name="settings" />,
                  children: <ManualPieces setup={setup} />,
                },
              ]}
            />
            {manual && (
              <Field label={t("agentHubWeb.optionalUrl")} id="external-manifest">
                <Input type="url" value={url} autoComplete="off" onChange={(e) => setUrl(e.target.value)} />
              </Field>
            )}
            {url && !manifestUrl(url) && <Alert>{t("agentHubWeb.invalid")}</Alert>}
            <Field label={t("externalAgents.name")} id="external-name">
              <Input value={name} maxLength={60} autoComplete="off" onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field
              label={t("externalAgents.handle")}
              id="external-handle"
              hint={{ name: t("externalAgents.handle"), text: t("externalAgents.handleHelp") }}
            >
              <Input
                value={at}
                maxLength={32}
                autoComplete="off"
                onChange={(e) => setHandle(e.target.value.toLowerCase())}
              />
            </Field>
            {withWebhook && !url && (
              <WebhookFields
                hook={hook}
                setHook={setHook}
                keyHint={null}
                manual={manual}
                placeholders={setup.placeholders}
              />
            )}
            {error && <Alert>{error}</Alert>}
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={pending} disabled={!clean || at.length < 2 || pending}>
            {t("externalAgents.create")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A webhook's form: its address, how it authenticates, its key or header, and (by hand) its body. */
interface HookState {
  url: string;
  auth: ExternalWebhookAuth;
  key: string;
  header: string;
  body: string;
}

const hookOf = (template: ExternalAgentTemplate | null, x?: ExternalAgent): HookState => ({
  url: x?.webhook?.url ?? "",
  auth: x ? webhookAuthOf(x) : (template?.webhookAuth ?? "bearer"),
  key: "",
  header: x?.webhook?.headerName ?? template?.webhookHeader ?? "",
  body: x?.webhook?.body ?? template?.body ?? "",
});

/** What a webhook's form sends: a key only when one was typed (empty keeps the stored one), the body by hand only. */
const webhookInput = (hook: HookState, withBody: boolean) => ({
  webhookUrl: hook.url.trim(),
  webhookAuth: hook.auth,
  ...(hook.auth !== "hmac" && hook.key.trim() ? { webhookKey: hook.key.trim() } : {}),
  ...(hook.auth === "header" ? { webhookHeaderName: hook.header.trim() } : {}),
  ...(withBody ? { webhookBody: hook.body.trim() || null } : {}),
});

function WebhookFields({
  hook,
  setHook,
  keyHint,
  manual,
  placeholders,
}: {
  hook: HookState;
  setHook: (h: HookState) => void;
  keyHint: string | null;
  /** By hand: every mode and the body; a template's webhook keeps its mode. */
  manual: boolean;
  placeholders?: string[];
}) {
  const { t } = useTranslation();
  const set = (part: Partial<HookState>) => setHook({ ...hook, ...part });
  return (
    <>
      <Field
        label={t("externalAgents.webhookUrl")}
        id="external-webhook-url"
        hint={{ name: t("externalAgents.webhookUrl"), text: t("externalAgents.webhookUrlHelp") }}
      >
        <Input
          type="url"
          value={hook.url}
          placeholder="https://bot.example.com/webhook"
          maxLength={EXTERNAL_WEBHOOK_URL_MAX}
          onChange={(e) => set({ url: e.target.value })}
        />
      </Field>
      {manual && (
        <Field
          label={t("externalAgents.auth")}
          id="external-webhook-auth"
          hint={{ name: t("externalAgents.auth"), text: t("externalAgents.authHelp") }}
        >
          <Select<ExternalWebhookAuth>
            value={hook.auth}
            onValueChange={(auth) => set({ auth })}
            options={EXTERNAL_WEBHOOK_AUTHS.map((value) => ({ value, label: t(`externalAgents.authMode.${value}`) }))}
          />
        </Field>
      )}
      {hook.auth === "header" && (
        <Field label={t("externalAgents.headerName")} id="external-webhook-header">
          <Input
            value={hook.header}
            placeholder={HEADER_EXAMPLE}
            autoComplete="off"
            maxLength={EXTERNAL_HEADER_NAME_MAX}
            onChange={(e) => set({ header: e.target.value })}
          />
        </Field>
      )}
      {hook.auth === "hmac" ? (
        <SettingNote icon="info" quiet>
          {t("externalAgents.hmacNote")}
        </SettingNote>
      ) : (
        <Field
          label={hook.auth === "header" ? t("externalAgents.headerValue") : t("externalAgents.webhookKey")}
          id="external-webhook-key"
          hint={
            hook.auth === "header"
              ? undefined
              : { name: t("externalAgents.webhookKey"), text: t("externalAgents.webhookKeyHelp") }
          }
          example={keyHint ? t("externalAgents.keyKept", { hint: keyHint }) : undefined}
        >
          <Input
            type="password"
            autoComplete="off"
            value={hook.key}
            maxLength={EXTERNAL_WEBHOOK_KEY_MAX}
            onChange={(e) => set({ key: e.target.value })}
          />
        </Field>
      )}
      {manual && (
        <Field
          label={t("externalAgents.body")}
          id="external-webhook-body"
          example={`${t("externalAgents.bodyHelp")} ${(placeholders ?? EXTERNAL_WAKE_PLACEHOLDERS).map((p) => `{{${p}}}`).join(", ")}`}
        >
          <Textarea
            value={hook.body}
            rows={3}
            maxLength={EXTERNAL_WAKE_BODY_MAX}
            placeholder='{"text": "{{snippet}}"}'
            onChange={(e) => set({ body: e.target.value })}
          />
        </Field>
      )}
    </>
  );
}

/**
 * Its outgoing webhook: the address, how it authenticates and the key; a key left empty keeps the one stored, unless
 * the origin, mode or header changed (ADR 0281 §5). A signed webhook's new secret shows once.
 */
function WebhookDialog({
  x,
  setup,
  onClose,
  onSecret,
}: {
  x: ExternalAgent;
  setup: ExternalAgentsList;
  onClose: () => void;
  onSecret: (secret: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { setWebhook } = useExternalAgentActions(org.id);
  const [hook, setHook] = useState<HookState>(() => hookOf(null, x));
  const [error, setError] = useState<string | null>(null);
  const pending = setWebhook.isPending;
  const rotating = x.webhook?.previousUntil;
  const save = (removing: boolean) => {
    setError(null);
    setWebhook.mutate(
      removing ? { agentId: x.agent.id, webhookUrl: null } : { agentId: x.agent.id, ...webhookInput(hook, true) },
      {
        onSuccess: (out) => {
          onClose();
          toast.show(removing ? t("externalAgents.webhookRemoved") : t("externalAgents.webhookSaved"));
          if (out.webhookSecret) onSecret(out.webhookSecret);
        },
        onError: (err: unknown) => setError(errorText(t, err)),
      },
    );
  };
  return (
    // Not dismissed while saving: a signed webhook's new secret shows once, from what the save answers.
    <Dialog
      open
      onOpenChange={(o) => !o && !pending && onClose()}
      title={t("externalAgents.webhookOf", { name: x.agent.name })}
      closeLabel={t("common.close")}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (hook.url.trim() && !pending) save(false);
        }}
      >
        <Locked when={pending}>
          <DialogBody className="apps-token">
            <SettingNote icon="info" quiet>
              {t("externalAgents.webhookText")}
            </SettingNote>
            <WebhookFields
              hook={hook}
              setHook={setHook}
              keyHint={hook.auth === webhookAuthOf(x) ? (x.webhook?.keyHint ?? null) : null}
              manual
              placeholders={setup.placeholders}
            />
            {rotating && (
              <span className="small muted">
                {t("externalAgents.rotating", {
                  when: new Date(rotating).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short" }),
                })}
              </span>
            )}
            {error && <Alert>{error}</Alert>}
          </DialogBody>
        </Locked>
        <DialogFooter>
          {x.webhook && (
            <Button type="button" variant="danger" onClick={() => save(true)} disabled={pending}>
              {t("externalAgents.webhookRemove")}
            </Button>
          )}
          <Button type="button" onClick={onClose} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={pending} disabled={!hook.url.trim() || pending}>
            {t("externalAgents.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** New token, Revoke token, New signing secret, Disconnect an app: each says what changes at once. */
function ConfirmDialog({
  confirm,
  onClose,
  onShown,
  onSecret,
}: {
  confirm: Confirm | null;
  onClose: () => void;
  onShown: (out: ExternalAgentWithToken) => void;
  onSecret: (name: string, secret: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useExternalAgentActions(org.id);
  const kind = confirm?.kind ?? "newToken";
  const name = confirm?.x.agent.name ?? "";
  const app = confirm?.kind === "disconnect" ? confirm.app : "";
  const pending =
    actions.newToken.isPending ||
    actions.revokeToken.isPending ||
    actions.disconnect.isPending ||
    actions.rotateSecret.isPending;
  const failed = (err: unknown) => toast.show(errorText(t, err));
  const go = () => {
    if (!confirm) return;
    const agentId = confirm.x.agent.id;
    if (confirm.kind === "newToken")
      actions.newToken.mutate(agentId, {
        onSuccess: (out) => {
          onClose();
          onShown(out);
        },
        onError: failed,
      });
    else if (confirm.kind === "rotate")
      actions.rotateSecret.mutate(agentId, {
        onSuccess: (out) => {
          onClose();
          onSecret(name, out.webhookSecret);
        },
        onError: failed,
      });
    else if (confirm.kind === "revoke")
      actions.revokeToken.mutate(agentId, {
        onSuccess: () => {
          onClose();
          toast.show(t("externalAgents.revoked"));
        },
        onError: failed,
      });
    else
      actions.disconnect.mutate(
        { agentId, grantId: confirm.grantId },
        {
          onSuccess: () => {
            onClose();
            toast.show(t("externalAgents.disconnected", { app }));
          },
          onError: failed,
        },
      );
  };
  return (
    <Dialog
      open={confirm !== null}
      onOpenChange={(o) => !o && !pending && onClose()}
      title={t(`externalAgents.confirm.${kind}Title`, { name, app })}
      description={t(`externalAgents.confirm.${kind}Text`)}
      closeLabel={t("common.close")}
      size="sm"
    >
      <DialogFooter>
        <Button onClick={onClose} disabled={pending}>
          {t("common.cancel")}
        </Button>
        <Button
          variant={kind === "newToken" || kind === "rotate" ? "primary" : "danger"}
          loading={pending}
          disabled={pending}
          onClick={go}
        >
          {kind === "newToken"
            ? t("externalAgents.newToken")
            : kind === "rotate"
              ? t("externalAgents.rotate")
              : kind === "revoke"
                ? t("externalAgents.revoke")
                : t("externalAgents.disconnectAction")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * Its `/mcp` token or its webhook's signing secret, shown once: closed only after copying it, or after a second "leave
 * without it".
 */
export function ShownOnce({ shown, onClose }: { shown: Shown; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [leaving, setLeaving] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (o) return;
        if (copied) onClose();
        else setLeaving(true);
      }}
      title={
        shown.secret
          ? t("externalAgents.secretTitle", { name: shown.name })
          : t("externalAgents.tokenTitle", { name: shown.name })
      }
      closeLabel={t("common.close")}
    >
      <DialogBody className="apps-token">
        <Alert tone="neutral">{t("apps.tokens.once")}</Alert>
        <CommandBlock
          command={shown.value}
          copied={t("apps.tokens.copied")}
          copyLabel={t("apps.tokens.copy")}
          onCopied={() => setCopied(true)}
        />
        <SettingNote icon="info">
          {shown.secret ? t("externalAgents.secretUse") : t("externalAgents.tokenUse")}
        </SettingNote>
        {leaving && !copied && <Alert>{t("apps.tokens.leaveText")}</Alert>}
      </DialogBody>
      <DialogFooter>
        {leaving && !copied && (
          <Button variant="danger" onClick={onClose}>
            {t("apps.tokens.leave")}
          </Button>
        )}
        <Button variant="primary" disabled={!copied} onClick={onClose}>
          {t("apps.tokens.done")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** A test wake's outcome: each transport and how it took it (its status or a category), never the answer. */
function TestedDialog({ tested, onClose }: { tested: Tested; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("externalAgents.test.title", { name: tested.name })}
      description={t("externalAgents.test.text")}
      closeLabel={t("common.close")}
      size="sm"
    >
      <DialogBody className="apps-token">
        <ul className="external-agent-test-results small">
          {tested.results.map((r) => (
            <li key={`${r.via}:${r.host}`} className="ac-iconline">
              <Icon name={r.error ? "alert" : "check"} size={14} />
              <span>{testWakeLine(t, r)}</span>
            </li>
          ))}
        </ul>
      </DialogBody>
      <DialogFooter>
        <Button variant="primary" onClick={onClose}>
          {t("common.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function T3Destination({ x, open }: { x: ExternalAgent; open: () => void }) {
  const { org, me } = useOrg();
  const api = useApi();
  const { t } = useTranslation();
  const status = useQuery({
    queryKey: ["t3", org.id, me.user.id, x.agent.id],
    queryFn: () => api.externalAgents.t3(org.id, x.agent.id, { action: "status" }),
    enabled: !x.template,
    retry: false,
    gcTime: 0,
  });
  const data = status.data;
  if (!data?.state || data.state === "disconnected") return null;
  return (
    <div className="hub-stack">
      <Button variant="ghost" onClick={open}>
        {t("externalAgents.t3.name")}
      </Button>
      <span className="small muted">
        {data.environmentId} {data.threadId} · {data.state}
      </span>
    </div>
  );
}

function FinishConnection({
  made,
  onClose,
  onOpen,
}: {
  made: { id: string; url: string };
  onClose: () => void;
  onOpen: () => void;
}) {
  const { org } = useOrg();
  const api = useApi();
  const { t } = useTranslation();
  const enroll = useMutation({
    mutationFn: async () => {
      await api.agentHub.enroll(org.id, made.id, true);
      await api.agentHub.discover(org.id, made.id, made.url);
    },
    onSuccess: onOpen,
  });
  return (
    <Dialog
      open
      title={t("agentHubWeb.next")}
      closeLabel={t("common.close")}
      onOpenChange={(v) => !v && !enroll.isPending && onClose()}
    >
      <DialogBody className="hub-stack">
        {made.url ? (
          <>
            <span>{t("agentHubWeb.importHelp")}</span>
            <strong>{made.url}</strong>
          </>
        ) : (
          t("agentHubWeb.nextHelp")
        )}
        {enroll.isError && <Alert>{errorText(t, enroll.error)}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button disabled={enroll.isPending} onClick={onClose}>
          {t("common.close")}
        </Button>
        <Button variant="primary" loading={enroll.isPending} onClick={() => (made.url ? enroll.mutate() : onOpen())}>
          {t(made.url ? "agentHubWeb.import" : "agentHubWeb.tools")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
