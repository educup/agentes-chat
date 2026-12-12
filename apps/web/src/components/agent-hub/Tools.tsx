import type { Agent, HubDetail, HubRule } from "@agenteschat/client";
import { useChannels, useDms } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Disclosure,
  Field,
  Input,
  Locked,
  Select,
  SettingNote,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { ShownOnce } from "../ExternalAgents";
import { assign, type Choice, changes, copyRules, manifestUrl, matches } from "./policy";
import "./hub.css";

export function Hub({
  agent,
  roleId,
  activity = false,
  initialUrl = "",
}: {
  agent: Agent;
  roleId?: string;
  activity?: boolean;
  initialUrl?: string;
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
      initialUrl={initialUrl}
      refresh={(next) => qc.setQueryData(key, next)}
    />
  );
}

function Editor({
  agent,
  data,
  initialRole,
  initialUrl,
  refresh,
}: {
  agent: Agent;
  data: HubDetail;
  initialRole?: string;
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
  const [review, setReview] = useState(false);
  const [roleId, setRole] = useState(initialRole ?? base.roles[0]?.id ?? "");
  const [compare, setCompare] = useState("");
  const [context, setContext] = useState<HubRule["context"]>("any");
  const [channel, setChannel] = useState("");
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("all");
  const [effect, setEffect] = useState("all");
  const [batch, setBatch] = useState<Choice>("none");
  const channels = useChannels(org.id);
  const scope = { roleId, context, channelId: context === "channel" && channel ? channel : null };
  const delta = changes(base, rules, active);
  const dirty = !!(delta.tools.length || delta.rules.length);
  const reset = (next: HubDetail) => {
    setBase(next);
    setRules(next.rules);
    setActive(new Set(next.tools.filter((x) => x.active).map((x) => x.bindingId)));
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
  const options = (
    values: readonly (Choice | HubRule["context"] | "all" | "agent" | "workspace" | "read" | "write" | "destructive")[],
  ) => values.map((value) => ({ value, label: t(`agentHubWeb.${value}`) }));
  const roles = base.roles.map((r) => ({ value: r.id, label: r.name }));
  const choices = options(["none", "allow", "approve", "deny"]);
  const validRole = roles.some((r) => r.value === roleId);
  const selected = rules.filter((r) => matches(r, scope));
  const comparison = rules.filter((r) => matches(r, { ...scope, roleId: compare }));
  const shown = base.tools.filter(
    (x) =>
      (source === "all" || source === x.source) &&
      (effect === "all" || effect === x.effect) &&
      `${x.title} ${x.name} ${x.description}`.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const pending = update.isPending;
  const error = update.isError && <Alert>{errorText(t, update.error)}</Alert>;
  return (
    <div className="hub-stack">
      <Locked when={pending}>
        <div className="hub-stack">
          <Card className="hub-stack">
            <div className="hub-row">
              <strong className="hub-grow">{t("agentHubWeb.catalog")}</strong>
              <Chip>{t(base.enabled ? "agentHubWeb.on" : "agentHubWeb.off")}</Chip>
            </div>
            <SettingNote icon="info">{t(agent.external ? "agentHubWeb.boundary" : "agentHubWeb.local")}</SettingNote>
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
          </Card>
          {!review && error}
          {base.enabled && !base.tools.length && (
            <SettingNote icon="info">{t(agent.external ? "agentHubWeb.own" : "agentHubWeb.noTools")}</SettingNote>
          )}
          {base.enabled && base.tools.length > 0 && (
            <>
              <SettingNote icon="lock">{t("agentHubWeb.precedence")}</SettingNote>
              <div className="hub-grid">
                <Field label={t("agentHubWeb.role")} id="hub-role">
                  <Select
                    value={roleId}
                    onValueChange={(v) => {
                      setRole(v);
                      setCompare("");
                    }}
                    options={roles}
                  />
                </Field>
                <Field label={t("agentHubWeb.compare")} id="hub-compare">
                  <Select
                    value={compare}
                    onValueChange={setCompare}
                    options={[{ value: "", label: t("agentHubWeb.skip") }, ...roles.filter((r) => r.value !== roleId)]}
                  />
                </Field>
                <Field label={t("agentHubWeb.context")} id="hub-context">
                  <Select
                    value={context}
                    onValueChange={(v) => setContext(v as HubRule["context"])}
                    options={options(["any", "dm", "channel", "case"])}
                  />
                </Field>
                {context === "channel" && (
                  <Field id="hub-channel" label={t("agentHubWeb.channel")}>
                    <Select
                      value={channel}
                      onValueChange={setChannel}
                      options={[
                        { value: "", label: t("agentHubWeb.all") },
                        ...(channels.data ?? []).map((c) => ({ value: c.id, label: c.name })),
                      ]}
                    />
                  </Field>
                )}
              </div>
              {compare && validRole && (
                <Button
                  onClick={() => {
                    setRules(copyRules(rules, compare, roleId));
                    setReview(true);
                  }}
                >
                  {t("agentHubWeb.copy", {
                    from: roles.find((x) => x.value === compare)?.label,
                    to: roles.find((x) => x.value === roleId)?.label,
                  })}
                </Button>
              )}
              <div className="hub-grid">
                <Input
                  aria-label={t("agentHubWeb.search")}
                  placeholder={t("agentHubWeb.search")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <Select
                  aria-label={t("agentHubWeb.source")}
                  value={source}
                  options={options(["all", "agent", "workspace"])}
                  onValueChange={setSource}
                />
                <Select
                  aria-label={t("agentHubWeb.risk")}
                  value={effect}
                  options={options(["all", "read", "write", "destructive"])}
                  onValueChange={setEffect}
                />
              </div>
              {shown.length > 1 && validRole && (
                <div className="hub-row">
                  <Select
                    aria-label={t("agentHubWeb.batch")}
                    value={batch}
                    onValueChange={(v) => setBatch(v as Choice)}
                    options={choices}
                  />
                  <Button
                    onClick={() =>
                      setRules(
                        assign(
                          rules,
                          scope,
                          shown.map((x) => x.bindingId),
                          batch,
                        ),
                      )
                    }
                  >
                    {t("agentHubWeb.apply", { total: shown.length })}
                  </Button>
                </div>
              )}
              {!shown.length && <SettingNote icon="info">{t("agentHubWeb.noTools")}</SettingNote>}
              {shown.map((x) => (
                <Card key={x.bindingId} className="hub-stack">
                  <div className="hub-row">
                    <strong className="hub-grow">{x.title}</strong>
                    <Chip>{t(`agentHubWeb.${x.source}`)}</Chip>
                    <Chip>{t(`agentHubWeb.${x.effect}`)}</Chip>
                  </div>
                  <span>{x.description}</span>
                  <span className="small muted">
                    {x.name} · {t("agentHubWeb.revision", { revision: x.revision })} ·{" "}
                    {new Date(x.syncedAt).toLocaleString()}
                  </span>
                  <Disclosure summary={t("agentHubWeb.schema")}>
                    <pre>{JSON.stringify(x.inputSchema, null, 2)}</pre>
                  </Disclosure>
                  <div className="hub-row">
                    <label className="hub-row hub-grow" htmlFor={`active-${x.bindingId}`}>
                      <Checkbox
                        id={`active-${x.bindingId}`}
                        checked={active.has(x.bindingId)}
                        onCheckedChange={(on) => {
                          const next = new Set(active);
                          if (on) next.add(x.bindingId);
                          else next.delete(x.bindingId);
                          setActive(next);
                        }}
                      />
                      {t("agentHubWeb.active")}
                    </label>
                    {compare && (
                      <span>
                        {roles.find((r) => r.value === compare)?.label} ·{" "}
                        {t(`agentHubWeb.${comparison.find((r) => r.bindingId === x.bindingId)?.decision ?? "none"}`)}
                      </span>
                    )}
                    <Select
                      disabled={!validRole}
                      aria-label={x.title}
                      value={selected.find((r) => r.bindingId === x.bindingId)?.decision ?? "none"}
                      onValueChange={(v) => setRules(assign(rules, scope, [x.bindingId], v as Choice))}
                      options={choices}
                    />
                  </div>
                </Card>
              ))}
              {dirty && (
                <div className="hub-row">
                  <Button onClick={() => reset(data)}>{t("agentHubWeb.discard")}</Button>
                  <Button variant="primary" onClick={() => setReview(true)}>
                    {t("agentHubWeb.review", { total: delta.tools.length + delta.rules.length })}
                  </Button>
                </div>
              )}
              <Simulator key={base.policyVersion} agentId={agent.id} base={base} />
            </>
          )}
        </div>
      </Locked>
      {review && (
        <Dialog
          open
          title={t("agentHubWeb.review", { total: delta.tools.length + delta.rules.length })}
          closeLabel={t("common.close")}
          onOpenChange={(v) => !v && !pending && setReview(false)}
        >
          <DialogBody className="hub-stack">
            {delta.tools.map((x) => (
              <div key={x.bindingId}>
                {x.title} · {t(x.active ? "agentHubWeb.off" : "agentHubWeb.on")}
              </div>
            ))}
            {delta.rules.map(({ key, rule, was, next }) => (
              <div key={key}>
                {base.tools.find((x) => x.bindingId === rule.bindingId)?.title ?? rule.bindingId} ·{" "}
                {roles.find((r) => r.value === rule.roleId)?.label ?? rule.roleId} · {t(`agentHubWeb.${rule.context}`)}{" "}
                {channels.data?.find((c) => c.id === rule.channelId)?.name ?? rule.channelId} ·{" "}
                {t(`agentHubWeb.${was}`)} → {t(`agentHubWeb.${next}`)}
              </div>
            ))}
            {error}
          </DialogBody>
          <DialogFooter>
            <Button disabled={pending} onClick={() => setReview(false)}>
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
      <strong>{t("agentHubWeb.test")}</strong>
      <span className="small muted">{t("agentHubWeb.safe")}</span>
      <Locked when={test.isPending}>
        <div className="hub-grid">
          <Field id="hub-user" label={t("agentHubWeb.person")}>
            <Select
              value={userId}
              onValueChange={(v) => {
                user(v);
                test.reset();
              }}
              options={dir.members.map((m) => ({ value: m.userId, label: m.name }))}
            />
          </Field>
          <Field id="hub-tool" label={t("agentHubWeb.tool")}>
            <Select
              value={bindingId}
              onValueChange={(v) => {
                tool(v);
                test.reset();
              }}
              options={base.tools.map((x) => ({ value: x.bindingId, label: x.title }))}
            />
          </Field>
          <Field id="hub-room" label={t("agentHubWeb.channel")}>
            <Select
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
