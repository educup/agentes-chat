import type { ExternalAgent, ExternalAgentWithToken } from "@agenteschat/client";
import { useExternalAgentActions, useExternalAgents } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  EXTERNAL_WEBHOOK_KEY_MAX,
  EXTERNAL_WEBHOOK_URL_MAX,
  externalAgentFacts,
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
  Input,
  List,
  Locked,
  MenuItem,
  MoreMenu,
  OptionList,
  SettingNote,
} from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { HelpLink } from "@/components/HelpLink";
import { ErrorState, LoadingList } from "@/components/Loading";
import { CommandBlock } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { useToast } from "@/lib/toast";
import "./ai-apps.css";

type Confirm =
  | { kind: "newToken"; x: ExternalAgent }
  | { kind: "revoke"; x: ExternalAgent }
  | { kind: "disconnect"; x: ExternalAgent; grantId: string; app: string };
type Shown = { name: string; token: string };

/** A handle from a name, as the agents' own form makes one: lower case, letters, digits, `-` and `_`. */
const handleOf = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

/**
 * Settings › Connectors › External agents (ADR 0281): agents whose brain lives outside (a ChatGPT dot, a Grok Bot,
 * any MCP client). Each connects to `/mcp` as itself, with its own token or by signing in "as this agent"; its wakes go
 * to its MCP event subscriptions and its outgoing webhook. Its token shows once; a webhook's key never comes back.
 * Every member sees it: their own personal external agents (ADR 0283 §10) are theirs to make and manage here, and who
 * manages agents also sees the workspace's.
 */
export function ExternalAgentsSection() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const list = useExternalAgents(org.id);
  const look = useRightHandLook();
  const [creating, setCreating] = useState(false);
  const [webhookOf, setWebhookOf] = useState<ExternalAgent | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const agents = list.data?.externalAgents ?? [];
  const show = (out: ExternalAgentWithToken) => setShown({ name: out.externalAgent.agent.name, token: out.token });
  return (
    <>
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
        {agents.length > 0 && (
          <Button className="apps-server__connect" variant="primary" icon="plus" onClick={() => setCreating(true)}>
            {t("externalAgents.add")}
          </Button>
        )}
      </Card>
      {list.isLoading ? (
        <LoadingList count={2} trailing />
      ) : list.isError && !list.data ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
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
                <RowMenu x={x} onWebhook={() => setWebhookOf(x)} onConfirm={setConfirm} />
              </span>
              <span className="ac-mediarow__body small muted">{externalAgentFacts(t, i18n.language, x)}</span>
            </div>
          ))}
        </List>
      )}
      <p className="page__note">
        <HelpLink slug="external-agents">{t("externalAgents.help")}</HelpLink>
      </p>
      {creating && (
        <CreateDialog
          onClose={() => setCreating(false)}
          onMade={(out) => {
            setCreating(false);
            show(out);
          }}
        />
      )}
      {webhookOf && <WebhookDialog x={webhookOf} onClose={() => setWebhookOf(null)} />}
      <ConfirmDialog confirm={confirm} onClose={() => setConfirm(null)} onShown={show} />
      {shown && <ShownOnce shown={shown} onClose={() => setShown(null)} />}
    </>
  );
}

function RowMenu({
  x,
  onWebhook,
  onConfirm,
}: {
  x: ExternalAgent;
  onWebhook: () => void;
  onConfirm: (c: Confirm) => void;
}) {
  const { t } = useTranslation();
  return (
    <span className="ac-captail ac-captop">
      <MoreMenu label={t("externalAgents.actions", { name: x.agent.name })}>
        <MenuItem icon="link" onSelect={onWebhook}>
          {t("externalAgents.webhook")}
        </MenuItem>
        <MenuItem icon="key" onSelect={() => onConfirm({ kind: "newToken", x })}>
          {t("externalAgents.newToken")}
        </MenuItem>
        {x.tokenHint && (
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

/** A new external agent: its name, its handle and, optionally, its outgoing webhook with the key it is called with. */
function CreateDialog({ onClose, onMade }: { onClose: () => void; onMade: (out: ExternalAgentWithToken) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { create } = useExternalAgentActions(org.id);
  // Who manages agents picks whose it is; everyone else makes their own (ADR 0283 §10).
  const picks = can(org, "manage_agents");
  const [scope, setScope] = useState<"personal" | "workspace">(picks ? "workspace" : "personal");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim();
  const at = handle ?? handleOf(clean);
  const pending = create.isPending;
  const submit = () => {
    if (!clean || at.length < 2 || pending) return;
    setError(null);
    create.mutate(
      {
        name: clean,
        handle: at,
        ...(scope === "personal" ? { scope } : {}),
        ...(url.trim() ? { webhookUrl: url.trim(), webhookKey: key.trim() || null } : {}),
      },
      { onSuccess: onMade, onError: (err: unknown) => setError(errorText(t, err)) },
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={t("externalAgents.add")} closeLabel={t("common.close")}>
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
                <span className="newag__label" id="external-for">
                  {t("externalAgents.forLabel")}
                </span>
                <OptionList
                  aria-labelledby="external-for"
                  value={scope}
                  onValueChange={setScope}
                  options={[
                    {
                      value: "workspace" as const,
                      title: t("externalAgents.forWorkspace"),
                      description: t("externalAgents.forWorkspaceHelp"),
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
            <Field label={t("externalAgents.name")} id="external-name">
              <Input
                value={name}
                maxLength={60}
                autoComplete="off"
                autoFocus
                onChange={(e) => setName(e.target.value)}
              />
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
            <WebhookFields url={url} setUrl={setUrl} setKey={setKey} keyValue={key} keyHint={null} />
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

function WebhookFields({
  url,
  setUrl,
  keyValue,
  setKey,
  keyHint,
}: {
  url: string;
  setUrl: (v: string) => void;
  keyValue: string;
  setKey: (v: string) => void;
  keyHint: string | null;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Field
        label={t("externalAgents.webhookUrl")}
        id="external-webhook-url"
        hint={{ name: t("externalAgents.webhookUrl"), text: t("externalAgents.webhookUrlHelp") }}
      >
        <Input
          type="url"
          value={url}
          placeholder="https://bot.example.com/webhook"
          maxLength={EXTERNAL_WEBHOOK_URL_MAX}
          onChange={(e) => setUrl(e.target.value)}
        />
      </Field>
      <Field
        label={t("externalAgents.webhookKey")}
        id="external-webhook-key"
        hint={{ name: t("externalAgents.webhookKey"), text: t("externalAgents.webhookKeyHelp") }}
        example={keyHint ? t("externalAgents.keyKept", { hint: keyHint }) : undefined}
      >
        <Input
          type="password"
          autoComplete="off"
          value={keyValue}
          maxLength={EXTERNAL_WEBHOOK_KEY_MAX}
          onChange={(e) => setKey(e.target.value)}
        />
      </Field>
    </>
  );
}

/** Its outgoing webhook: the address and the key; a key left empty keeps the one stored. */
function WebhookDialog({ x, onClose }: { x: ExternalAgent; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { setWebhook } = useExternalAgentActions(org.id);
  const [url, setUrl] = useState(x.webhook?.url ?? "");
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pending = setWebhook.isPending;
  const save = (webhookUrl: string | null) => {
    setError(null);
    setWebhook.mutate(
      { agentId: x.agent.id, webhookUrl, webhookKey: webhookUrl ? key.trim() || null : null },
      {
        onSuccess: () => {
          onClose();
          toast.show(webhookUrl ? t("externalAgents.webhookSaved") : t("externalAgents.webhookRemoved"));
        },
        onError: (err: unknown) => setError(errorText(t, err)),
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("externalAgents.webhookOf", { name: x.agent.name })}
      closeLabel={t("common.close")}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim() && !pending) save(url.trim());
        }}
      >
        <Locked when={pending}>
          <DialogBody className="apps-token">
            <SettingNote icon="info" quiet>
              {t("externalAgents.webhookText")}
            </SettingNote>
            <WebhookFields
              url={url}
              setUrl={setUrl}
              keyValue={key}
              setKey={setKey}
              keyHint={x.webhook?.keyHint ?? null}
            />
            {error && <Alert>{error}</Alert>}
          </DialogBody>
        </Locked>
        <DialogFooter>
          {x.webhook && (
            <Button type="button" variant="danger" onClick={() => save(null)} disabled={pending}>
              {t("externalAgents.webhookRemove")}
            </Button>
          )}
          <Button type="button" onClick={onClose} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={pending} disabled={!url.trim() || pending}>
            {t("externalAgents.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** New token, Revoke token, Disconnect an app: each says what stops at once. */
function ConfirmDialog({
  confirm,
  onClose,
  onShown,
}: {
  confirm: Confirm | null;
  onClose: () => void;
  onShown: (out: ExternalAgentWithToken) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useExternalAgentActions(org.id);
  const kind = confirm?.kind ?? "newToken";
  const name = confirm?.x.agent.name ?? "";
  const app = confirm?.kind === "disconnect" ? confirm.app : "";
  const pending = actions.newToken.isPending || actions.revokeToken.isPending || actions.disconnect.isPending;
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
      onOpenChange={(o) => !o && onClose()}
      title={t(`externalAgents.confirm.${kind}Title`, { name, app })}
      description={t(`externalAgents.confirm.${kind}Text`)}
      closeLabel={t("common.close")}
      size="sm"
    >
      <DialogFooter>
        <Button onClick={onClose} disabled={pending}>
          {t("common.cancel")}
        </Button>
        <Button variant={kind === "newToken" ? "primary" : "danger"} loading={pending} disabled={pending} onClick={go}>
          {kind === "newToken"
            ? t("externalAgents.newToken")
            : kind === "revoke"
              ? t("externalAgents.revoke")
              : t("externalAgents.disconnectAction")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Its `/mcp` token, shown once: closed only after copying it, or after a second "leave without it". */
function ShownOnce({ shown, onClose }: { shown: Shown; onClose: () => void }) {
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
      title={t("externalAgents.tokenTitle", { name: shown.name })}
      closeLabel={t("common.close")}
    >
      <DialogBody className="apps-token">
        <Alert tone="neutral">{t("apps.tokens.once")}</Alert>
        <CommandBlock
          command={shown.token}
          copied={t("apps.tokens.copied")}
          copyLabel={t("apps.tokens.copy")}
          onCopied={() => setCopied(true)}
        />
        <SettingNote icon="info">{t("externalAgents.tokenUse")}</SettingNote>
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
