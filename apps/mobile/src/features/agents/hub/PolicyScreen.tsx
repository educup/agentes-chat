import { type Agent, type HubDetail, type HubRule, type HubTool, useApi, useChannels } from "@agenteschat/client";
import { settingsFrozen } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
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
import { CommandBlock, chooseAction, confirmAction, SettingsPage, useUnsavedGuard } from "../../settings/parts";
import { LoadFailed } from "../../shared/FirstUse";
import { useDirectory, useMeId, useOrgId } from "../../shared/hooks";
import { PickMark } from "../../shared/parts";
import { ErrorLine } from "../HandleInput";
import { Choice, ChoiceRow, Field } from "./Fields";
import {
  allTools,
  changeRules,
  copyRole,
  type Draft,
  differences,
  filterCatalog,
  httpsAddress,
  managesConnection,
  policy,
  ruleKey,
  setActivity,
} from "./logic";

const PAGE = 24;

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
  const [target, setTarget] = useState("");
  const [filters, setFilters] = useState(allTools);
  const [advanced, setAdvanced] = useState(false);
  const [setup, setSetup] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [reviewLimit, setReviewLimit] = useState(PAGE);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const filter = (patch: Partial<typeof allTools>) => {
    setPicked(null);
    setLimit(PAGE);
    setFilters({ ...filters, ...patch });
  };
  const [context, setContext] = useState<HubRule["context"]>("any"),
    [channel, setChannel] = useState("");
  const [review, setReview] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const [url, setUrl] = useState(""),
    [secret, setSecret] = useState("");
  const channels = useChannels(orgId).data ?? [];
  const diff = useMemo(() => differences(policy(data), draft), [data, draft]);
  const total = diff.rules.length + diff.bindings.length;
  const active = useMemo(() => new Set(draft.activeBindingIds), [draft]);
  const changed = useMemo(() => new Set([...diff.bindings, ...diff.rules.map((x) => x.rule.bindingId)]), [diff]);
  useUnsavedGuard(diff.dirty || !!secret);
  const apply = async (request: () => Promise<HubDetail & { webhookSecret?: string }>) => {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const { webhookSecret, ...next } = await request();
      if (webhookSecret) setSecret(webhookSecret);
      setData(next);
      setPicked(null);
      setSetup(false);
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
  const byId = useMemo(() => new Map(data.tools.map((x) => [x.bindingId, x])), [data]);
  const tool = byId.get(target);
  const roleName = (id: string) => data.roles.find((x) => x.id === id)?.name ?? id;
  const title = (id: string) => byId.get(id)?.title ?? id;
  const chosen = data.roles.some((x) => x.id === role);
  const scope = {
    roleId: role,
    context,
    channelId: context === "channel" || context === "case" ? channel || null : null,
  };
  const rules = useMemo(() => new Map(draft.rules.map((r) => [ruleKey(r), r.decision])), [draft]);
  const decisionFor = (bindingId: string) => rules.get(ruleKey({ ...scope, bindingId })) ?? "none";
  const visible = filterCatalog(data.tools, filters, active, changed, decisionFor);
  const selected = picked ? visible.filter((x) => picked.has(x.bindingId)) : [];
  const moreFilters = [filters.source, filters.effect, filters.decision].filter((x) => x !== "all").length;
  const configuring = setup || data.delivery === "pending_verification" || !data.enabled || !data.tools.length;
  const frozen = settingsFrozen(org, "connectors");
  const decisions = ["none", "allow", "approve", "deny"] as const;
  const label = (value: string) => t(`mobile.agentHubMobile.${value}`);
  const showReview = (next: Draft) => {
    setDraft(next);
    setPicked(null);
    setReviewLimit(PAGE);
    setReview(true);
    setError("");
  };
  const editSelection = () => {
    const ids = selected.map((x) => x.bindingId);
    const targets = ids.map((bindingId) => ({ ...scope, bindingId }));
    chooseAction(
      t("mobile.agentHubMobile.mobileSelected", { total: ids.length }),
      [
        ...(chosen
          ? decisions.map((d) => ({
              label: `${roleName(role)} · ${label(d)}`,
              onPress: () => showReview(changeRules(draft, targets, d)),
            }))
          : []),
        ...[true, false].map((enabled) => ({
          label: `${enabled ? t("mobile.agentHubMobile.mobileGlobalOn") : t("mobile.agentHubMobile.mobileGlobalOff")} · ${label("global")}`,
          onPress: () => showReview(setActivity(draft, ids, enabled)),
        })),
      ],
      t("common.cancel"),
    );
  };
  const showMore = (length: number, shown: number, set: (n: number) => void) =>
    length > shown ? (
      <Button
        variant="secondary"
        label={t("mobile.agentHubMobile.mobileMoreTools", { remaining: length - shown })}
        onPress={() => set(shown + PAGE)}
      />
    ) : null;
  const reset = () => {
    setDraft(policy(data));
    setReview(false);
    setError("");
  };
  return (
    <SettingsPage
      key={secret ? "secret" : review ? "review" : target || "catalog"}
      title={label("tools")}
      subtitle={agent.name}
      frozen={frozen}
      bottom={
        secret ? null : picked ? (
          <Button
            variant="primary"
            disabled={frozen || pending || !selected.length}
            label={t("mobile.agentHubMobile.mobileSelected", { total: selected.length })}
            onPress={editSelection}
          />
        ) : diff.dirty && !review ? (
          <Button
            variant="primary"
            disabled={frozen || pending}
            label={t("agentHubWeb.review", { total })}
            onPress={() => showReview(draft)}
          />
        ) : null
      }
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
          <GroupedHeader>{t("agentHubWeb.review", { total })}</GroupedHeader>
          {diff.dirty ? (
            <GroupedList>
              {diff.bindings.slice(0, reviewLimit).map((id) => (
                <GroupedRow
                  key={id}
                  label={title(id)}
                  sub={[label(active.has(id) ? "active" : "inactive"), label("global")].join(" · ")}
                  subLines={2}
                />
              ))}
              {diff.rules.slice(0, Math.max(0, reviewLimit - diff.bindings.length)).map(({ key, rule, from, to }) => (
                <GroupedRow
                  key={key}
                  label={title(rule.bindingId)}
                  belowText={[
                    roleName(rule.roleId),
                    label(rule.context),
                    channels.find((x) => x.id === rule.channelId)?.name ?? rule.channelId,
                    `${label(from)} → ${label(to)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
            </GroupedList>
          ) : (
            <GroupedFooter>{label("unchanged")}</GroupedFooter>
          )}
          {showMore(total, reviewLimit, setReviewLimit)}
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
          {!tool && data.enabled && data.tools.length > 0 && data.delivery !== "pending_verification" && (
            <GroupedList>
              <GroupedRow
                label={t("mobile.agentHubMobile.mobileCatalogSetup")}
                value={setup ? "−" : "+"}
                onPress={() => setSetup(!setup)}
              />
            </GroupedList>
          )}
          {!tool && configuring && (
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
              <GroupedList>
                <ChoiceRow
                  label={label("role")}
                  items={data.roles}
                  value={role}
                  set={(v) => {
                    setPicked(null);
                    setRole(v);
                  }}
                />
                {chosen && (
                  <ChoiceRow
                    label={label("scope")}
                    items={["any", "dm", "channel", "case"].map((id) => ({ id, name: label(id) }))}
                    value={context}
                    set={(v) => {
                      setContext(v as HubRule["context"]);
                      setPicked(null);
                      setChannel("");
                    }}
                  />
                )}
                {chosen && (context === "channel" || context === "case") && (
                  <ChoiceRow
                    label={label("channel")}
                    items={[{ id: "", name: label("all") }, ...channels]}
                    value={channel}
                    set={(v) => {
                      setPicked(null);
                      setChannel(v);
                    }}
                  />
                )}
                {!tool && chosen && setup && data.roles.length > 1 && (
                  <ChoiceRow
                    label={label("copy")}
                    items={data.roles.filter((x) => x.id !== role)}
                    value=""
                    set={(from) => showReview(copyRole(draft, from, role))}
                  />
                )}
              </GroupedList>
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
                      toggle={active.has(tool.bindingId)}
                      onPress={() => setDraft(setActivity(draft, [tool.bindingId], !active.has(tool.bindingId)))}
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
                          onPress={() => setDraft(changeRules(draft, [{ ...scope, bindingId: tool.bindingId }], d))}
                        />
                      ))}
                    </GroupedList>
                  )}
                  {chosen && <GroupedFooter>{label("policyHint")}</GroupedFooter>}
                  <Simulator
                    key={`${tool.bindingId}:${data.policyVersion}`}
                    agentId={id}
                    tool={tool}
                    channels={channels}
                    roles={data.roles}
                  />
                </>
              ) : (
                <>
                  <GroupedFooter>{t("mobile.agentHubMobile.mobileSetupHint")}</GroupedFooter>
                  <SearchField
                    placeholder={label("search")}
                    accessibilityLabel={label("search")}
                    value={filters.search}
                    onChangeText={(search) => filter({ search })}
                  />
                  <Filters
                    items={[
                      { key: "all", label: label("all"), count: data.tools.length },
                      { key: "active", label: t("mobile.agentHubMobile.mobileEnabledTools"), count: active.size },
                      { key: "inactive", label: label("inactive"), count: data.tools.length - active.size },
                      { key: "changed", label: t("mobile.agentHubMobile.mobileChangedTools"), count: changed.size },
                    ]}
                    value={filters.status}
                    onChange={(status) => filter({ status })}
                  />
                  <GroupedList>
                    <GroupedRow
                      label={t("mobile.agentHubMobile.mobileToolFilters")}
                      value={moreFilters ? String(moreFilters) : advanced ? "−" : "+"}
                      onPress={() => setAdvanced(!advanced)}
                    />
                    {advanced && (
                      <ChoiceRow
                        label={t("mobile.agentHubMobile.mobileToolSource")}
                        items={["all", "agent", "workspace"].map((id) => ({ id, name: label(id) }))}
                        value={filters.source}
                        set={(source) => filter({ source })}
                      />
                    )}
                    {advanced && (
                      <ChoiceRow
                        label={t("mobile.agentHubMobile.mobileToolEffect")}
                        items={["all", "read", "write", "destructive"].map((id) => ({ id, name: label(id) }))}
                        value={filters.effect}
                        set={(effect) => filter({ effect })}
                      />
                    )}
                    {advanced && chosen && (
                      <ChoiceRow
                        label={t("mobile.agentHubMobile.mobileRule")}
                        items={["all", ...decisions].map((id) => ({ id, name: label(id) }))}
                        value={filters.decision}
                        set={(decision) => filter({ decision })}
                      />
                    )}
                  </GroupedList>
                  {moreFilters || filters.status !== "all" || filters.search ? (
                    <Button variant="text" label={t("forum.clear")} onPress={() => filter(allTools)} />
                  ) : null}
                  {visible.length ? (
                    <>
                      <GroupedHeader
                        aside={
                          <Button
                            variant="text"
                            label={picked ? t("common.cancel") : t("team.list.bulk.select")}
                            onPress={() => setPicked(picked ? null : new Set())}
                          />
                        }
                      >
                        {t("mobile.agentHubMobile.mobileMatched", { shown: visible.length, total: data.tools.length })}
                      </GroupedHeader>
                      {picked && (
                        <>
                          <GroupedList>
                            <GroupedRow
                              label={t("mobile.agentHubMobile.mobileSelectFiltered", { total: visible.length })}
                              leading={<PickMark on={selected.length === visible.length} />}
                              selected={selected.length === visible.length}
                              onPress={() =>
                                setPicked(
                                  selected.length === visible.length
                                    ? new Set()
                                    : new Set(visible.map((x) => x.bindingId)),
                                )
                              }
                            />
                          </GroupedList>
                          <GroupedFooter>{t("mobile.agentHubMobile.mobileRoleOnly")}</GroupedFooter>
                        </>
                      )}
                      <GroupedList>
                        {visible.slice(0, limit).map((x) => (
                          <GroupedRow
                            key={x.bindingId}
                            label={x.title}
                            labelLines={2}
                            sub={[
                              label(x.effect),
                              label(active.has(x.bindingId) ? "active" : "inactive"),
                              chosen && label(decisionFor(x.bindingId)),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            subLines={2}
                            {...(picked
                              ? {
                                  leading: <PickMark on={picked.has(x.bindingId)} />,
                                  selected: picked.has(x.bindingId),
                                }
                              : { chevron: true })}
                            onPress={() => {
                              if (!picked) return setTarget(x.bindingId);
                              const next = new Set(picked);
                              if (!next.delete(x.bindingId)) next.add(x.bindingId);
                              setPicked(next);
                            }}
                          />
                        ))}
                      </GroupedList>
                      {showMore(visible.length, limit, setLimit)}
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
