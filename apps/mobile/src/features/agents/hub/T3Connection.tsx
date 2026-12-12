import { type T3Action, type T3Settings, useApi } from "@agenteschat/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, Locked, SkeletonList } from "@/ui";
import { openPage } from "../../ai/parts";
import { confirmAction } from "../../settings/parts";
import { LoadFailed } from "../../shared/FirstUse";
import { useMeId, useOrgId } from "../../shared/hooks";
import { Field } from "./Fields";
import { httpsAddress } from "./logic";

export function useT3Status(id: string, enabled = true) {
  const api = useApi(),
    orgId = useOrgId(),
    me = useMeId();
  return useQuery({
    queryKey: ["t3", orgId, me, id],
    enabled,
    queryFn: () => api.externalAgents.t3(orgId, id, { action: "status" }),
    gcTime: 0,
    retry: false,
  });
}

export function T3Connection({ id, shared = false }: { id: string; shared?: boolean }) {
  const { t } = useTranslation();
  const api = useApi(),
    orgId = useOrgId();
  const status = useT3Status(id);
  const [url, setUrl] = useState(""),
    [authorize, setAuthorize] = useState("");
  const [options, setOptions] = useState<T3Settings>({}),
    [search, setSearch] = useState(""),
    [thread, setThread] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [accepted, setAccepted] = useState(false);
  const data = status.data;
  const act = async (input: T3Action) => {
    setBusy(true);
    setError(false);
    setAccepted(false);
    setThread("");
    setOptions({});
    setAuthorize("");
    try {
      if (input.action !== "status") {
        const result = await api.externalAgents.t3(orgId, id, input);
        if (input.action === "list") {
          setOptions(result);
          return;
        }
        if (result.authorize && httpsAddress(result.authorize)) setAuthorize(result.authorize);
      }
      await status.refetch({ throwOnError: true });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  if (status.isError) return <LoadFailed onRetry={() => void act({ action: "status" })} />;
  if (!data) return <SkeletonList rows={2} />;
  return (
    <Locked when={busy}>
      <GroupedHeader>{t("externalAgents.t3.name")}</GroupedHeader>
      <GroupedFooter>
        {[
          t("externalAgents.t3.status", { state: data.state }),
          data.environmentId,
          data.threadId,
          data.expires && new Date(data.expires).toLocaleString(),
        ]
          .filter(Boolean)
          .join(" · ")}
      </GroupedFooter>
      <GroupedFooter>{t("externalAgents.t3.help")}</GroupedFooter>
      <GroupedFooter>{t("externalAgents.t3.warning")}</GroupedFooter>
      {data.state === "waiting" && <GroupedFooter>{t("externalAgents.t3.waiting")}</GroupedFooter>}
      {(data.state === "uncertain" || data.state === "unresolved") && (
        <GroupedFooter>{t("externalAgents.t3.uncertain")}</GroupedFooter>
      )}
      {!shared && data.state !== "managed" && (
        <>
          {!data.url && <Field label={t("externalAgents.t3.url")} value={url} set={setUrl} />}
          {authorize ? (
            <Button variant="primary" label={t("externalAgents.t3.approve")} onPress={() => openPage(authorize)} />
          ) : (
            <Button
              variant="primary"
              label={t("externalAgents.t3.connect")}
              disabled={!httpsAddress(data.url || url)}
              onPress={() => void act({ action: "connect", url: data.url || url.trim() })}
            />
          )}
          {data.state === "connected" && (
            <>
              <Field label={t("externalAgents.t3.search")} value={search} set={setSearch} />
              <Button
                variant="primary"
                label={t("externalAgents.t3.list")}
                onPress={() => void act({ action: "list", search, environmentId: options.environmentId ?? undefined })}
              />
              {options.environments?.length ? (
                <>
                  <GroupedHeader>{t("externalAgents.t3.env")}</GroupedHeader>
                  <GroupedList>
                    {options.environments.map((e) => (
                      <GroupedRow
                        key={e.value}
                        label={e.label}
                        checked={options.environmentId === e.value}
                        onPress={() => void act({ action: "list", environmentId: e.value, search })}
                      />
                    ))}
                  </GroupedList>
                </>
              ) : null}
              {options.threads?.length === 0 && <GroupedFooter>{t("externalAgents.t3.empty")}</GroupedFooter>}
              {options.threads?.length ? (
                <>
                  <GroupedHeader>{t("externalAgents.t3.thread")}</GroupedHeader>
                  <GroupedList>
                    {options.threads.map((x) => (
                      <GroupedRow
                        key={x.value}
                        label={x.label}
                        sub={x.value}
                        checked={thread === x.value}
                        onPress={() => {
                          setThread(x.value);
                          setAccepted(false);
                        }}
                      />
                    ))}
                  </GroupedList>
                </>
              ) : null}
              {thread && (
                <>
                  <GroupedList>
                    <GroupedRow
                      label={t("externalAgents.t3.accept")}
                      labelLines={5}
                      checked={accepted}
                      onPress={() => setAccepted(!accepted)}
                    />
                  </GroupedList>
                  <Button
                    variant="primary"
                    label={t("externalAgents.save")}
                    disabled={!accepted || !options.environmentId}
                    onPress={() =>
                      void act({
                        action: "bind",
                        environmentId: options.environmentId ?? "",
                        threadId: thread,
                        users: [],
                        channels: [],
                        acknowledged: true,
                      })
                    }
                  />
                </>
              )}
            </>
          )}
        </>
      )}
      <GroupedList>
        <GroupedRow label={t("externalAgents.t3.refresh")} onPress={() => void act({ action: "status" })} />
        {data.state !== "disconnected" && data.state !== "managed" && (
          <GroupedRow
            label={t("externalAgents.t3.disconnect")}
            onPress={() =>
              confirmAction({
                title: t("externalAgents.t3.confirm"),
                text: t("externalAgents.t3.revoke"),
                action: t("externalAgents.t3.disconnect"),
                cancel: t("common.cancel"),
                onConfirm: () => void act({ action: "disconnect" }),
              })
            }
          />
        )}
      </GroupedList>
      {error && <GroupedFooter>{t("externalAgents.t3.error")}</GroupedFooter>}
    </Locked>
  );
}
