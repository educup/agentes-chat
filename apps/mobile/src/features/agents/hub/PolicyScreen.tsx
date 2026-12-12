import { type Agent, type HubDetail, type HubRule, type HubTool, useApi, useChannels } from "@agenteschat/client";
import { settingsFrozen } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import {
  Button,
  EmptyState,
  Filters,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  SearchField,
  SkeletonList,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { CommandBlock, confirmAction, SettingsPage, useUnsavedGuard } from "../../settings/parts";
import { LoadFailed } from "../../shared/FirstUse";
import { useDirectory, useMeId, useOrgId } from "../../shared/hooks";
import { ErrorLine } from "../HandleInput";
import { Choice, Field } from "./Fields";
import {
  changeRules,
  copyRole,
  type Draft,
  differences,
  httpsAddress,
  managesConnection,
  policy,
  ruleKey,
} from "./logic";

export function openPolicy(id: string, roleId?: string) {
  router.push({ pathname: "/agent-policy", params: { id, ...(roleId ? { roleId } : {}) } });
}

export function useHub(id: string, enabled: boolean) {
  const api = useApi(),
    orgId = useOrgId(),
    me = useMeId();
  return useQuery({
    queryKey: ["org", orgId, "agent-hub", me, id],
    queryFn: () => api.agentHub.get(orgId, id),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function PolicyScreen() {
  const { id, roleId } = useLocalSearchParams<{ id?: string; roleId?: string }>();
  const { t } = useTranslation(),
    { org, orgId } = useOrg(),
    me = useMeId(),
    dir = useDirectory();
  const eligible = [...new Map([...dir.ownAgents, ...dir.agents].map((a) => [a.id, a])).values()].filter(
    (a) => (!roleId || a.scope !== "personal") && managesConnection(a, me, can(org, "manage_agents")),
  );
  const agent = eligible.find((a) => a.id === id);
  const hub = useHub(agent?.id ?? "", !!agent);
  const title = t("mobile.agentHubMobile.tools");
  if (!id)
    return (
      <SettingsPage title={title}>
        {dir.loading ? (
          <SkeletonList rows={3} />
        ) : eligible.length ? (
          <GroupedList>
            {eligible.map((a) => (
              <GroupedRow key={a.id} label={a.name} chevron onPress={() => openPolicy(a.id, roleId)} />
            ))}
          </GroupedList>
        ) : (
          <EmptyState icon="agent" title={t("mobile.agentHubMobile.noAgents")} />
        )}
      </SettingsPage>
    );
  if (!agent || !hub.data || hub.isError)
    return (
      <SettingsPage title={title}>
        {!dir.loading && !agent ? (
          <EmptyState icon="agent" title={t("agent.notFound")} />
        ) : hub.isError ? (
          <LoadFailed onRetry={() => void hub.refetch()} />
        ) : (
          <SkeletonList rows={4} />
        )}
      </SettingsPage>
    );
  return <Editor key={JSON.stringify([orgId, me, id, roleId])} agent={agent} initial={hub.data} roleId={roleId} />;
}

function Editor({ agent, initial, roleId }: { agent: Agent; initial: HubDetail; roleId?: string }) {
  const { t } = useTranslation(),
    { orgId, org } = useOrg(),
    api = useApi().agentHub,
    qc = useQueryClient(),
    me = useMeId(),
    toast = useToast();
  const id = agent.id;
  const [data, setData] = useState(initial);
  const [draft, setDraft] = useState(() => policy(initial));
  const [role, setRole] = useState(() => roleId ?? data.roles[0]?.id ?? "");
  const [target, setTarget] = useState(""),
    [source, setSource] = useState("all"),
    [effect, setEffect] = useState("all"),
    [search, setSearch] = useState("");
  const [context, setContext] = useState<HubRule["context"]>("any"),
    [channel, setChannel] = useState("");
  const [review, setReview] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const [url, setUrl] = useState(""),
    [secret, setSecret] = useState("");
  const channels = useChannels(orgId).data ?? [];
  const diff = differences(policy(data), draft);
  useUnsavedGuard(diff.dirty || !!secret);
  const apply = async (request: () => Promise<HubDetail & { webhookSecret?: string }>) => {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const { webhookSecret, ...next } = await request();
      if (webhookSecret) setSecret(webhookSecret);
      setData(next);
      setDraft(policy(next));
      setReview(false);
      setTarget("");
      qc.setQueryData(["org", orgId, "agent-hub", me, id], next);
      toast({ title: t("mobile.agentHubMobile.updated"), icon: "check" });
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setPending(false);
    }
  };
  const visible = data.tools.filter(
    (x) =>
      (source === "all" || x.source === source) &&
      (effect === "all" || x.effect === effect) &&
      [x.name, x.title, x.description].join(" ").toLowerCase().includes(search.trim().toLowerCase()),
  );
  const tool = data.tools.find((x) => x.bindingId === target);
  const roleName = (id: string) => data.roles.find((x) => x.id === id)?.name ?? id;
  const title = (id: string) => data.tools.find((x) => x.bindingId === id)?.title ?? id;
  const chosen = data.roles.some((x) => x.id === role);
  const scope = { roleId: role, context, channelId: context === "channel" ? channel || null : null };
  const rules = new Map(draft.rules.map((r) => [ruleKey(r), r.decision]));
  const decisions = ["none", "allow", "approve", "deny"] as const;
  const label = (value: string) => t(`mobile.agentHubMobile.${value}`);
  const showReview = (next: Draft) => {
    setDraft(next);
    setReview(true);
    setError("");
  };
  const targets = (tool ? [tool] : visible).map((x) => ({ ...scope, bindingId: x.bindingId }));
  const edit = (decision: (typeof decisions)[number]) => setDraft(changeRules(draft, targets, decision));
  const toggle = (id: string) =>
    setDraft({
      ...draft,
      activeBindingIds: draft.activeBindingIds.includes(id)
        ? draft.activeBindingIds.filter((x) => x !== id)
        : [...draft.activeBindingIds, id],
    });
  const reset = () => {
    setDraft(policy(data));
    setReview(false);
    setError("");
  };
  return (
    <SettingsPage
      title={label("tools")}
      subtitle={agent.name}
      frozen={settingsFrozen(org, "connectors")}
      locked={pending}
      busy={pending}
    >
      {error && (
        <>
          <ErrorLine text={error} />
          <Button
            variant="secondary"
            label={label("reload")}
            onPress={() =>
              confirmAction({
                title: label("reload"),
                text: t("mobile.agentEdit.discardText"),
                action: label("reload"),
                cancel: t("common.cancel"),
                onConfirm: () => void apply(() => api.get(orgId, id)),
              })
            }
          />
        </>
      )}
      {secret ? (
        <>
          <GroupedHeader>{t("externalAgents.secretTitle", { name: agent.name })}</GroupedHeader>
          <CommandBlock command={secret} copiedTitle={t("apps.tokens.copied")} sensitive />
          <GroupedFooter>{t("apps.tokens.once")}</GroupedFooter>
          <Button variant="primary" label={t("apps.tokens.done")} onPress={() => setSecret("")} />
        </>
      ) : review ? (
        <>
          <GroupedHeader>{label("review")}</GroupedHeader>
          {diff.dirty ? (
            <GroupedList>
              {diff.bindings.map((id) => (
                <GroupedRow
                  key={id}
                  label={title(id)}
                  sub={label(draft.activeBindingIds.includes(id) ? "active" : "inactive")}
                />
              ))}
              {diff.rules.map(({ key, rule, from, to }) => (
                <GroupedRow
                  key={key}
                  label={title(rule.bindingId)}
                  belowText={[
                    roleName(rule.roleId),
                    label(rule.context),
                    channels.find((x) => x.id === rule.channelId)?.name ?? rule.channelId,
                    label(from) + " → " + label(to),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
            </GroupedList>
          ) : (
            <GroupedFooter>{label("unchanged")}</GroupedFooter>
          )}
          <Button
            variant="primary"
            label={t("externalAgents.save")}
            loading={pending}
            disabled={!diff.dirty}
            onPress={() => void apply(() => api.save(orgId, id, { policyVersion: data.policyVersion, ...draft }))}
          />
          <Button variant="secondary" label={t("mobile.agentEdit.keepEditing")} onPress={() => setReview(false)} />
          <Button variant="text" label={t("mobile.agentEdit.discard")} onPress={reset} />
        </>
      ) : (
        <>
          {diff.dirty && <Button variant="primary" label={label("review")} onPress={() => showReview(draft)} />}
          {!tool && (
            <>
              <GroupedFooter>{label("enrollHint")}</GroupedFooter>
              <GroupedList>
                <GroupedRow
                  label={label(data.enabled ? "disable" : "enable")}
                  disabled={diff.dirty}
                  onPress={() =>
                    confirmAction({
                      title: label(data.enabled ? "disable" : "enable"),
                      text: label("enrollHint"),
                      action: label(data.enabled ? "disable" : "enable"),
                      cancel: t("common.cancel"),
                      onConfirm: () => void apply(() => api.enroll(orgId, id, !data.enabled)),
                    })
                  }
                />
                {data.enabled && (
                  <GroupedRow
                    label={label("sync")}
                    disabled={diff.dirty}
                    onPress={() => void apply(() => api.sync(orgId, id))}
                  />
                )}
              </GroupedList>
              {agent.external && data.enabled && (
                <>
                  <Field label={label("url")} value={url} set={setUrl} />
                  <Button
                    variant="secondary"
                    label={label("discover")}
                    disabled={diff.dirty || !httpsAddress(url)}
                    onPress={() => void apply(() => api.discover(orgId, id, url.trim()))}
                  />
                  {data.delivery === "pending_verification" && data.proposedUrl && (
                    <>
                      <GroupedFooter>{data.proposedUrl}</GroupedFooter>
                      <Button
                        variant="secondary"
                        label={label("verify")}
                        disabled={diff.dirty}
                        onPress={() =>
                          confirmAction({
                            title: label("verify"),
                            text: data.proposedUrl ?? "",
                            action: label("verify"),
                            cancel: t("common.cancel"),
                            onConfirm: () => void apply(() => api.verify(orgId, id, data.revision)),
                          })
                        }
                      />
                    </>
                  )}
                </>
              )}
            </>
          )}
          {data.enabled && data.tools.length > 0 ? (
            <>
              <Choice label={label("role")} items={data.roles} value={role} set={setRole} />
              {chosen && (
                <>
                  <Choice
                    label={label("scope")}
                    items={["any", "dm", "channel", "case"].map((id) => ({ id, name: label(id) }))}
                    value={context}
                    set={(v) => setContext(v as HubRule["context"])}
                  />
                  {context === "channel" && (
                    <Choice
                      label={label("channel")}
                      items={[{ id: "", name: label("all") }, ...channels]}
                      value={channel}
                      set={setChannel}
                    />
                  )}
                </>
              )}
              {tool ? (
                <>
                  <Button variant="text" label={label("allTools")} onPress={() => setTarget("")} />
                  <GroupedHeader>{tool.title}</GroupedHeader>
                  <GroupedFooter>
                    {[
                      tool.name,
                      tool.description,
                      label(tool.source),
                      label(tool.effect),
                      new Date(tool.syncedAt).toLocaleString(),
                      label(tool.source === "agent" ? "providerLimit" : "workspaceLimit"),
                    ].join(" · ")}
                  </GroupedFooter>
                  <GroupedList>
                    <GroupedRow
                      label={label("active")}
                      checked={draft.activeBindingIds.includes(tool.bindingId)}
                      onPress={() => toggle(tool.bindingId)}
                    />
                  </GroupedList>
                  <GroupedFooter>{label("global")}</GroupedFooter>
                  {chosen && (
                    <GroupedList>
                      {decisions.map((d) => (
                        <GroupedRow
                          key={d}
                          label={label(d)}
                          checked={(rules.get(ruleKey({ ...scope, bindingId: tool.bindingId })) ?? "none") === d}
                          onPress={() => edit(d)}
                        />
                      ))}
                    </GroupedList>
                  )}
                  <Simulator
                    key={tool.bindingId + ":" + data.policyVersion}
                    agentId={id}
                    tool={tool}
                    channels={channels}
                    roles={data.roles}
                  />
                </>
              ) : (
                <>
                  {chosen && data.roles.length > 1 && (
                    <Choice
                      label={label("copy")}
                      value=""
                      items={data.roles.filter((x) => x.id !== role)}
                      set={(from) => showReview(copyRole(draft, from, role))}
                    />
                  )}
                  <GroupedFooter>{label("policyHint")}</GroupedFooter>
                  <SearchField
                    placeholder={label("search")}
                    accessibilityLabel={label("search")}
                    value={search}
                    onChangeText={setSearch}
                  />
                  <Filters
                    items={["all", "agent", "workspace"].map((key) => ({ key, label: label(key) }))}
                    value={source}
                    onChange={setSource}
                  />
                  <Filters
                    items={["all", "read", "write", "destructive"].map((key) => ({ key, label: label(key) }))}
                    value={effect}
                    onChange={setEffect}
                  />
                  {visible.length ? (
                    <>
                      {chosen && (
                        <Choice
                          label={t("mobile.agentHubMobile.batch", { total: visible.length })}
                          items={decisions.map((id) => ({ id, name: label(id) }))}
                          value=""
                          set={(v) => showReview(changeRules(draft, targets, v as (typeof decisions)[number]))}
                        />
                      )}
                      <GroupedList>
                        {visible.map((x) => (
                          <GroupedRow
                            key={x.bindingId}
                            label={x.title}
                            sub={[
                              label(x.source),
                              label(x.effect),
                              label(draft.activeBindingIds.includes(x.bindingId) ? "active" : "inactive"),
                              chosen && label(rules.get(ruleKey({ ...scope, bindingId: x.bindingId })) ?? "none"),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            subLines={3}
                            chevron
                            onPress={() => setTarget(x.bindingId)}
                          />
                        ))}
                      </GroupedList>
                    </>
                  ) : (
                    <EmptyState icon="agent" title={label("noMatch")} />
                  )}
                </>
              )}
            </>
          ) : (
            <GroupedFooter>{label("externalTools")}</GroupedFooter>
          )}
        </>
      )}
    </SettingsPage>
  );
}

function Simulator({
  agentId,
  tool,
  channels,
  roles,
}: {
  agentId: string;
  tool: HubTool;
  channels: { id: string; name: string }[];
  roles: HubDetail["roles"];
}) {
  const api = useApi().agentHub,
    orgId = useOrgId(),
    dir = useDirectory(),
    { t } = useTranslation();
  const [user, setUser] = useState(""),
    [channel, setChannel] = useState(""),
    [message, setMessage] = useState("");
  const [result, setResult] = useState(""),
    [busy, setBusy] = useState(false);
  const label = (v: string) => t(`mobile.agentHubMobile.${v}`);
  async function simulate() {
    setBusy(true);
    setResult("");
    try {
      const r = await api.simulate(orgId, agentId, {
        bindingId: tool.bindingId,
        userId: user,
        channelId: channel.trim(),
        ...(message.trim() ? { messageId: message.trim() } : {}),
      });
      setResult(
        [label(r.decision), r.reason, ...r.roleIds.map((id) => roles.find((x) => x.id === id)?.name ?? id)].join(" · "),
      );
    } catch (e) {
      setResult(errorText(t, e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <GroupedHeader>{label("simulate")}</GroupedHeader>
      <GroupedFooter>{label("simulateHint")}</GroupedFooter>
      <Choice
        label={label("user")}
        items={[...dir.memberById].map(([id, m]) => ({ id, name: m.name }))}
        value={user}
        set={(v) => {
          setUser(v);
          setResult("");
        }}
      />
      <Choice
        label={label("channel")}
        items={channels}
        value={channel}
        set={(v) => {
          setChannel(v);
          setResult("");
        }}
      />
      <Field
        label={label("channelId")}
        value={channel}
        set={(v) => {
          setChannel(v);
          setResult("");
        }}
      />
      <Field
        label={label("message")}
        value={message}
        set={(v) => {
          setMessage(v);
          setResult("");
        }}
      />
      <Button
        variant="secondary"
        label={label("simulate")}
        loading={busy}
        disabled={!user || !channel.trim() || busy}
        onPress={() => void simulate()}
      />
      {result && <GroupedFooter>{result}</GroupedFooter>}
    </>
  );
}
