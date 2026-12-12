import type { Agent, HubDetail, HubRule } from "@agenteschat/client";
import { useChannels, useDms } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Alert,
  Button,
  Card,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Disclosure,
  Field,
  Input,
  Locked,
  SearchSelect,
  Select,
  SettingNote,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { ShownOnce } from "../ExternalAgents";
import { Catalog } from "./Catalog";
import { changes, copyRules, defaultScope, manifestUrl, matches } from "./policy";
import "./hub.css";

export function Hub({
  agent,
  roleId,
  activity = false,
  initialUrl = "",
  onDirty,
}: {
  agent: Agent;
  roleId?: string;
  activity?: boolean;
  initialUrl?: string;
  onDirty?: (value: boolean) => void;
}) {
  const { org, me } = useOrg();
  const api = useApi().agentHub;
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ["agent-hub", org.id, me.user.id, agent.id];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.get(org.id, agent.id),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <LoadingList count={2} />;
  const data = query.data;
  if (activity)
    return (
      <div className="hub-stack">
        {!data.activity.length && <SettingNote icon="info">{t("agentHubWeb.emptyLog")}</SettingNote>}
        {data.activity.map((event) => (
          <Card key={JSON.stringify(event)}>
            <strong>{event.action}</strong> {event.decision}{" "}
            <div className="small muted">
              {new Date(event.at).toLocaleString()} ·{" "}
              {data.tools.find((x) => x.bindingId === event.bindingId)?.title ?? event.bindingId} {event.actorId}
            </div>
          </Card>
        ))}
      </div>
    );
  return (
    <Editor
      key={`${agent.id}-${roleId}`}
      agent={agent}
      data={data}
      initialRole={roleId}
      onDirty={onDirty}
      initialUrl={initialUrl}
      refresh={(next) => qc.setQueryData(key, next)}
    />
  );
}

function Editor({
  agent,
  data,
  initialRole,
  onDirty,
  initialUrl,
  refresh,
}: {
  agent: Agent;
  data: HubDetail;
  initialRole?: string;
  onDirty?: (value: boolean) => void;
  initialUrl: string;
  refresh: (d: HubDetail) => void;
}) {
  const { org } = useOrg();
  const api = useApi().agentHub;
  const { t } = useTranslation();
  const [base, setBase] = useState(data);
  const [rules, setRules] = useState(base.rules);
  const [active, setActive] = useState(() => new Set(base.tools.filter((x) => x.active).map((x) => x.bindingId)));
  const [url, setUrl] = useState(initialUrl);
  const [secret, setSecret] = useState("");
  const [beforeCopy, setBeforeCopy] = useState<HubRule[]>();
  const closeReview = () => {
    if (beforeCopy) setRules(beforeCopy);
    setBeforeCopy(undefined);
    setReview(false);
  };
  const [review, setReview] = useState(false);
  const [scope, setScope] = useState(() => defaultScope(base.rules, initialRole ?? base.roles[0]?.id ?? ""));
  const { roleId, context, channelId } = scope;
  const [compare, setCompare] = useState("");
  const channels = useChannels(org.id);
  const channelName = (id: string) => channels.data?.find((c) => c.id === id)?.name ?? id;
  const alternateScopes = [
    ...new Map(
      rules
        .filter((r) => r.roleId === roleId && !matches(r, scope))
        .map((r) => [
          JSON.stringify([r.context, r.channelId ?? null]),
          { context: r.context, roleId, channelId: r.channelId ?? null },
        ]),
    ).entries(),
  ];
  const delta = changes(base, rules, active);
  const dirty = !!(delta.tools.length || delta.rules.length);
  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [dirty, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const reset = (next: HubDetail) => {
    setBase(next);
    setRules(next.rules);
    setActive(new Set(next.tools.filter((x) => x.active).map((x) => x.bindingId)));
    setBeforeCopy(undefined);
    setReview(false);
  };
  const update = useMutation({
    mutationFn: async (action: "save" | "toggle" | "discover" | "verify" | "sync") => {
      const args = [org.id, agent.id] as const;
      switch (action) {
        case "toggle":
          return api.enroll(...args, !base.enabled);
        case "discover":
          return api.discover(...args, manifestUrl(url) ?? "");
        case "verify": {
          const { webhookSecret, ...next } = await api.verify(...args, base.revision);
          if (webhookSecret) setSecret(webhookSecret);
          return next;
        }
        case "sync":
          return api.sync(...args);
        case "save":
          return api.save(...args, { policyVersion: base.policyVersion, rules, activeBindingIds: [...active] });
      }
    },
    onSuccess: (next) => {
      refresh(next);
      reset(next);
      setUrl("");
    },
  });
  const roles = base.roles.map((r) => ({ value: r.id, label: r.name }));
  const validRole = roles.some((r) => r.value === roleId);
  const changed = new Set([...delta.tools.map((x) => x.bindingId), ...delta.rules.map((x) => x.rule.bindingId)]);
  const toolNames = new Map(
    base.tools.map((x) => [x.bindingId, x.title === x.name ? x.name : [x.title, x.name].join(" · ")]),
  );
  const pending = update.isPending;
  const error = update.isError && <Alert>{errorText(t, update.error)}</Alert>;
  return (
    <div className="hub-stack">
      <Locked when={pending}>
        <div className="hub-stack hub-editor">
          <Card className="hub-stack hub-config">
            <div className="hub-row">
              <strong className="hub-grow">{t("agentHubWeb.catalog")}</strong>
              {base.enabled && (
                <span className="hub-meta">
                  {t("agentHubWeb.enabledTools", { enabled: active.size, total: base.tools.length })}
                </span>
              )}
              <Chip>{t(base.enabled ? "agentHubWeb.on" : "agentHubWeb.off")}</Chip>
            </div>
            <Disclosure
              summary={t("agentHubWeb.catalogSettings")}
              defaultOpen={
                !base.enabled || !base.tools.length || !!initialUrl || base.delivery === "pending_verification"
              }
            >
              <div className="hub-stack">
                <SettingNote icon="info">
                  {t(agent.external ? "agentHubWeb.boundary" : "agentHubWeb.local")}
                </SettingNote>
                <div className="hub-row">
                  <Button disabled={dirty} onClick={() => update.mutate("toggle")}>
                    {t(base.enabled ? "agentHubWeb.disable" : "agentHubWeb.enable")}
                  </Button>
                  {base.enabled && (
                    <Button disabled={dirty} onClick={() => update.mutate("sync")}>
                      {t("agentHubWeb.sync")}
                    </Button>
                  )}
                </div>
                {agent.external && base.enabled && (
                  <>
                    <div className="hub-row">
                      <Chip>{t(`agentHubWeb.${base.delivery}`)}</Chip>
                      {t("agentHubWeb.revision", { revision: base.revision })}
                    </div>
                    <Field id="hub-url" label={t("agentHubWeb.url")}>
                      <Input type="url" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} />
                    </Field>
                    <div className="hub-row">
                      <Button disabled={dirty || !manifestUrl(url)} onClick={() => update.mutate("discover")}>
                        {t("agentHubWeb.discover")}
                      </Button>
                      {url && !manifestUrl(url) && <Alert>{t("agentHubWeb.invalid")}</Alert>}
                    </div>
                    {base.proposedUrl && base.delivery === "pending_verification" && (
                      <>
                        <strong>{base.proposedUrl}</strong>
                        <Button disabled={dirty} onClick={() => update.mutate("verify")}>
                          {t("agentHubWeb.verify")}
                        </Button>
                      </>
                    )}
                  </>
                )}
              </div>
            </Disclosure>
          </Card>
          {!review && error}
          {base.enabled && !base.tools.length && (
            <SettingNote icon="info">{t(agent.external ? "agentHubWeb.own" : "agentHubWeb.noTools")}</SettingNote>
          )}
          {base.enabled && base.tools.length > 0 && (
            <>
              <div className="hub-grid">
                <Field label={t("agentHubWeb.role")} id="hub-role">
                  <Select
                    size="sm"
                    value={roleId}
                    disabled={!!initialRole}
                    onValueChange={(v) => {
                      setScope(defaultScope(rules, v));
                      setCompare("");
                    }}
                    options={roles}
                  />
                </Field>
                <Field label={t("agentHubWeb.context")} id="hub-context">
                  <Select
                    size="sm"
                    value={context}
                    onValueChange={(v) => setScope({ roleId, context: v, channelId: null })}
                    options={(["any", "dm", "channel", "case"] as const).map((value) => ({
                      value,
                      label: t(`agentHubWeb.${value}`),
                    }))}
                  />
                </Field>
                {(context === "case" || context === "channel") && (
                  <Field id="hub-channel" label={t("agentHubWeb.channel")}>
                    <Select
                      size="sm"
                      value={channelId ?? ""}
                      onValueChange={(v) => setScope({ ...scope, channelId: v || null })}
                      options={[
                        { value: "", label: t("agentHubWeb.allChannels") },
                        ...(channelId && !channels.data?.some((c) => c.id === channelId)
                          ? [{ value: channelId, label: channelId }]
                          : []),
                        ...(channels.data ?? []).map((c) => ({ value: c.id, label: c.name })),
                      ]}
                    />
                  </Field>
                )}
                {roles.length > 1 && (
                  <Field label={t("agentHubWeb.compare")} id="hub-compare">
                    <Select
                      size="sm"
                      value={compare}
                      onValueChange={setCompare}
                      options={[
                        { value: "", label: t("agentHubWeb.skip") },
                        ...roles.filter((r) => r.value !== roleId),
                      ]}
                    />
                  </Field>
                )}
              </div>
              {!!alternateScopes.length && (
                <div className="hub-row">
                  <span className="hub-meta">{t("agentHubWeb.roleScopes")}</span>
                  {alternateScopes.map(([key, s]) => (
                    <Button key={key} size="sm" onClick={() => setScope(s)}>
                      {t(`agentHubWeb.${s.context}`)} {s.channelId ? channelName(s.channelId) : ""}
                    </Button>
                  ))}
                </div>
              )}
              {compare && validRole && (
                <div className="hub-row">
                  <span className="hub-meta hub-grow">{t("agentHubWeb.roleCopyWarning")}</span>
                  <Button
                    onClick={() => {
                      const copied = copyRules(rules, compare, roleId);
                      if (changes(base, copied, active).rules.length || delta.tools.length) {
                        setBeforeCopy(rules);
                        setRules(copied);
                        setReview(true);
                      } else setRules(copied);
                    }}
                  >
                    {t("agentHubWeb.copy", {
                      from: roles.find((x) => x.value === compare)?.label,
                      to: roles.find((x) => x.value === roleId)?.label,
                    })}
                  </Button>
                </div>
              )}
              <Disclosure summary={t("agentHubWeb.globalAccess")}>
                <SettingNote icon="lock">{t("agentHubWeb.precedence")}</SettingNote>
              </Disclosure>
              {dirty && (
                <div className="hub-row hub-review">
                  <strong className="hub-grow">{t("agentHubWeb.pendingChanges")}</strong>
                  <Button onClick={() => reset(data)}>{t("agentHubWeb.discard")}</Button>
                  <Button variant="primary" onClick={() => setReview(true)}>
                    {t("agentHubWeb.review", { total: delta.tools.length + delta.rules.length })}
                  </Button>
                </div>
              )}
              <Catalog
                base={base}
                scope={scope}
                compare={compare}
                rules={rules}
                active={active}
                setActive={setActive}
                setRules={setRules}
                changed={changed}
              />
              <Disclosure summary={t("agentHubWeb.test")}>
                <Simulator key={base.policyVersion} agentId={agent.id} base={base} />
              </Disclosure>
            </>
          )}
        </div>
      </Locked>
      {review && (
        <Dialog
          open
          title={t("agentHubWeb.review", { total: delta.tools.length + delta.rules.length })}
          closeLabel={t("common.close")}
          onOpenChange={(v) => !v && !pending && closeReview()}
        >
          <DialogBody className="hub-stack">
            {delta.tools.map((x) => (
              <div key={x.bindingId}>
                {toolNames.get(x.bindingId)} · {t("agentHubWeb.active")} ·{" "}
                {t(x.active ? "agentHubWeb.off" : "agentHubWeb.on")}
              </div>
            ))}
            {delta.rules.map(({ key, rule, was, next }) => (
              <div key={key}>
                {toolNames.get(rule.bindingId) ?? rule.bindingId} ·{" "}
                {roles.find((r) => r.value === rule.roleId)?.label ?? rule.roleId} · {t(`agentHubWeb.${rule.context}`)}{" "}
                {rule.channelId
                  ? channelName(rule.channelId)
                  : rule.context === "channel" || rule.context === "case"
                    ? t("agentHubWeb.allChannels")
                    : ""}{" "}
                · {t(`agentHubWeb.${was}`)} → {t(`agentHubWeb.${next}`)}
              </div>
            ))}
            {error}
          </DialogBody>
          <DialogFooter>
            <Button disabled={pending} onClick={closeReview}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" disabled={!dirty} loading={pending} onClick={() => update.mutate("save")}>
              {t("externalAgents.save")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {secret && <ShownOnce shown={{ name: agent.name, value: secret, secret: true }} onClose={() => setSecret("")} />}
    </div>
  );
}

function Simulator({ agentId, base }: { agentId: string; base: HubDetail }) {
  const { org, me } = useOrg();
  const { t } = useTranslation();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id);
  const dms = useDms(org.id);
  const api = useApi().agentHub;
  const [userId, user] = useState(me.user.id);
  const [bindingId, tool] = useState(base.tools[0]?.bindingId ?? "");
  const [channelId, channel] = useState("");
  const [messageId, message] = useState("");
  const test = useMutation({
    mutationFn: () =>
      api.simulate(org.id, agentId, {
        userId,
        bindingId,
        channelId,
        ...(messageId.trim() ? { messageId: messageId.trim() } : {}),
      }),
  });
  const dm = dms.data?.find((d) => d.with.id === agentId);
  return (
    <Card className="hub-stack">
      <span className="small muted">{t("agentHubWeb.safe")}</span>
      <Locked when={test.isPending}>
        <div className="hub-grid">
          <Field id="hub-user" label={t("agentHubWeb.person")}>
            <Select
              size="sm"
              value={userId}
              onValueChange={(v) => {
                user(v);
                test.reset();
              }}
              options={dir.members.map((m) => ({ value: m.userId, label: m.name }))}
            />
          </Field>
          <Field id="hub-tool" label={t("agentHubWeb.tool")}>
            <SearchSelect
              labels={{
                search: t("agentHubWeb.search"),
                list: t("agentHubWeb.tools"),
                searchPlaceholder: t("agentHubWeb.search"),
                noResults: t("agentHubWeb.noMatches"),
              }}
              value={bindingId}
              onValueChange={(v) => {
                tool(v);
                test.reset();
              }}
              options={base.tools.map((x) => ({ value: x.bindingId, label: x.title, description: x.name }))}
            />
          </Field>
          <Field id="hub-room" label={t("agentHubWeb.channel")}>
            <Select
              size="sm"
              value={channelId}
              onValueChange={(v) => {
                channel(v);
                test.reset();
              }}
              options={[
                ...(dm ? [{ value: dm.channelId, label: t("agentHubWeb.dm") }] : []),
                ...(channels.data ?? [])
                  .filter((c) => c.id !== dm?.channelId)
                  .map((c) => ({ value: c.id, label: c.name })),
              ]}
            />
          </Field>
          <Field id="hub-message" label={t("agentHubWeb.message")}>
            <Input
              value={messageId}
              onChange={(e) => {
                message(e.target.value);
                test.reset();
              }}
            />
          </Field>
        </div>
      </Locked>
      <div className="hub-row">
        <Button loading={test.isPending} disabled={!channelId || !bindingId || !userId} onClick={() => test.mutate()}>
          {t("agentHubWeb.test")}
        </Button>
      </div>
      {test.isError && <Alert>{errorText(t, test.error)}</Alert>}
      {test.data && (
        <div role="status">
          <Chip>{t(`agentHubWeb.${test.data.decision}`)}</Chip> {test.data.reason} ·{" "}
          {test.data.roleIds.map((id) => base.roles.find((r) => r.id === id)?.name ?? id).join(", ")}
        </div>
      )}
    </Card>
  );
}
