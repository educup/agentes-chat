import {
  type ExternalAgentsList,
  keys,
  useApi,
  useExternalAgents,
  usePersonalAgentsSupport,
} from "@agenteschat/client";
import { settingsFrozen } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { handleForName, handleProblemText, takenHandles } from "@agenteschat/client/lib/new-agent";
import { can } from "@agenteschat/client/lib/permissions";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SkeletonList } from "@/ui";
import { router } from "@/ui/navigation";
import { CommandBlock, SettingsPage } from "../../settings/parts";
import { LoadFailed } from "../../shared/FirstUse";
import { useDirectory, useMeId } from "../../shared/hooks";
import { ErrorLine, HandleInput } from "../HandleInput";
import { Field } from "./Fields";
import { httpsAddress } from "./logic";
import { T3Connection } from "./T3Connection";

const providers = ["chatgpt", "grok", "t3", "other"] as const;
type Provider = (typeof providers)[number];
export function ConnectScreen() {
  const { t } = useTranslation();
  const { orgId, org } = useOrg();
  const list = useExternalAgents(orgId);
  const support = usePersonalAgentsSupport();
  const [provider, setProvider] = useState<Provider | null>(null);
  const labels = {
    chatgpt: t("mobile.agentHubMobile.dot"),
    grok: t("mobile.agentHubMobile.grok"),
    t3: t("externalAgents.t3.name"),
    other: t("mobile.agentHubMobile.other"),
  };
  const shared = can(org, "manage_agents");
  const personal = support.served;
  const title = t("mobile.agentHubMobile.connect");
  if (!list.data || !support.known)
    return (
      <SettingsPage title={title}>
        {list.isError || support.failed ? (
          <LoadFailed onRetry={() => void list.refetch()} />
        ) : (
          <SkeletonList rows={4} />
        )}
      </SettingsPage>
    );
  if (provider)
    return (
      <Registration
        key={orgId + provider}
        setup={list.data}
        provider={provider}
        title={labels[provider]}
        personal={personal}
        shared={shared && provider !== "t3"}
        back={() => setProvider(null)}
      />
    );
  return (
    <SettingsPage title={title} frozen={settingsFrozen(org, "connectors")}>
      <GroupedList>
        {providers.map((p) => (
          <GroupedRow
            key={p}
            label={labels[p]}
            sub={t(`mobile.agentHubMobile.${p}Hint`)}
            subLines={4}
            chevron
            disabled={
              (!personal && (!shared || p === "t3")) ||
              ((p === "chatgpt" || p === "grok") && !list.data?.templates?.some((x) => x.id === p))
            }
            onPress={() => setProvider(p)}
          />
        ))}
      </GroupedList>
    </SettingsPage>
  );
}

function Registration({
  setup,
  provider,
  title,
  personal,
  shared,
  back,
}: {
  setup: ExternalAgentsList;
  provider: Provider;
  title: string;
  personal: boolean;
  shared: boolean;
  back: () => void;
}) {
  const { orgId, org } = useOrg(),
    me = useMeId(),
    api = useApi(),
    qc = useQueryClient(),
    dir = useDirectory();
  const { t } = useTranslation();
  const template = setup.templates?.find((x) => x.id === provider);
  const [name, setName] = useState(template?.suggested.name ?? (provider === "t3" ? title : ""));
  const [typed, setTyped] = useState<string | null>(null),
    [url, setUrl] = useState(""),
    [key, setKey] = useState("");
  const [scope, setScope] = useState<"personal" | "workspace" | null>(personal ? "personal" : null);
  const [byUrl, setByUrl] = useState(true);
  const [made, setMade] = useState<{ id: string; token?: string } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const handle = typed ?? handleForName(name);
  const problem = handleProblemText(
    t,
    handle,
    takenHandles(dir.agents, [...dir.memberById.values()], undefined, scope === "personal" ? me : null),
  );
  const discover = provider === "other" && byUrl;
  const allowed = scope === "personal" ? personal : scope === "workspace" && shared;
  const ready =
    allowed &&
    name.trim() &&
    name.trim().length <= 60 &&
    !problem &&
    (!discover || httpsAddress(url)) &&
    (provider !== "grok" || (httpsAddress(url) && key.trim()));
  const submit = async () => {
    if (!ready || !scope || busy || made) return;
    setBusy(true);
    setError("");
    try {
      const input = { name: name.trim(), handle, scope };
      if (provider === "t3") {
        const result = await api.externalAgents.createT3(orgId, input);
        setMade({ id: result.agent.id });
      } else {
        const result = await api.externalAgents.create(orgId, {
          ...input,
          ...(template ? { template: template.id } : {}),
          ...(provider === "grok" ? { webhookUrl: url.trim(), webhookKey: key.trim() } : {}),
        });
        setKey("");
        const id = result.externalAgent.agent.id;
        setMade({ id, token: result.token });
        if (discover) {
          try {
            await api.agentHub.enroll(orgId, id, true);
            await api.agentHub.discover(orgId, id, url.trim());
          } catch {
            setError(t("mobile.agentHubMobile.retryDiscovery"));
          }
        }
      }
      void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
      void qc.invalidateQueries({ queryKey: keys.externalAgents(orgId) });
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsPage title={title} busy={busy} locked={busy} frozen={settingsFrozen(org, "connectors")}>
      {error && <ErrorLine text={error} />}
      {made ? (
        <>
          {provider === "t3" ? (
            <T3Connection id={made.id} />
          ) : (
            <>
              <GroupedHeader>{t("externalAgents.server")}</GroupedHeader>
              <CommandBlock command={setup.mcpUrl} copiedTitle={t("externalAgents.serverCopied")} />
              {made.token && (
                <>
                  <GroupedHeader>{t("externalAgents.tokenTitle", { name })}</GroupedHeader>
                  <CommandBlock command={made.token} copiedTitle={t("apps.tokens.copied")} sensitive />
                  <GroupedFooter>{t("apps.tokens.once")}</GroupedFooter>
                </>
              )}
              {template?.steps.map((step) => (
                <GroupedFooter key={step}>{t(`externalAgents.steps.${step}`)}</GroupedFooter>
              ))}
            </>
          )}
          <Button variant="primary" label={t("apps.tokens.done")} onPress={() => router.replace(`/agent/${made.id}`)} />
        </>
      ) : (
        <>
          <GroupedList>
            <GroupedRow label={t("mobile.agentHubMobile.provider")} value={title} onPress={back} chevron />
          </GroupedList>
          <GroupedFooter>{t(`mobile.agentHubMobile.${provider}Hint`)}</GroupedFooter>
          {provider === "other" && (
            <GroupedList>
              {[true, false].map((v) => (
                <GroupedRow
                  key={String(v)}
                  label={t(v ? "mobile.agentHubMobile.url" : "mobile.agentHubMobile.token")}
                  checked={v === byUrl}
                  onPress={() => setByUrl(v)}
                />
              ))}
            </GroupedList>
          )}
          {discover && <Field label={t("mobile.agentHubMobile.url")} value={url} set={setUrl} />}
          {provider === "grok" && (
            <>
              <GroupedFooter>{t("externalAgents.steps.grokRoutine")}</GroupedFooter>
              <Field label={t("externalAgents.webhookUrl")} value={url} set={setUrl} />
              <Field label={t("externalAgents.webhookKey")} value={key} set={setKey} secret />
            </>
          )}
          <Field label={t("externalAgents.name")} value={name} set={setName} />
          <GroupedList>
            <HandleInput value={handle} onChangeText={setTyped} label={t("externalAgents.handle")} ok={!problem} />
          </GroupedList>
          {handle && problem ? <ErrorLine text={problem} /> : null}
          <GroupedHeader>{t("mobile.agentHubMobile.access")}</GroupedHeader>
          <GroupedList>
            {personal && (
              <GroupedRow
                label={t("externalAgents.forMe")}
                sub={t("externalAgents.forMeHelp")}
                checked={scope === "personal"}
                onPress={() => setScope("personal")}
              />
            )}
            {shared && (
              <GroupedRow
                label={t("externalAgents.forWorkspace")}
                sub={t("mobile.agentHubMobile.sharedHint")}
                subLines={5}
                checked={scope === "workspace"}
                onPress={() => setScope("workspace")}
              />
            )}
          </GroupedList>
          {discover && <GroupedFooter>{t("mobile.agentHubMobile.enrollHint")}</GroupedFooter>}
          <Button
            variant="primary"
            label={t("externalAgents.create")}
            loading={busy}
            disabled={!ready}
            onPress={() => void submit()}
          />
        </>
      )}
    </SettingsPage>
  );
}
