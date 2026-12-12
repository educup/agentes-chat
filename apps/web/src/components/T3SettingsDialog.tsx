import { type ExternalAgent, type T3Action, type T3Settings, useChannels, useMembers } from "@agenteschat/client";
import { can } from "@agenteschat/client/lib/permissions";
import { Button, Checkbox, Dialog, DialogBody, DialogFooter, Field, Input, OptionList, Select } from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "./org-context";

export function T3SettingsDialog({
  agent,
  onMade,
  onClose,
}: {
  agent: ExternalAgent["agent"] | null;
  onMade: (x: ExternalAgent) => void;
  onClose: () => void;
}) {
  const { org, me } = useOrg();
  const api = useApi().externalAgents;
  const { t } = useTranslation();
  const [scope, setScope] = useState<"personal" | "workspace">("personal");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [url, setUrl] = useState("");
  const [authorize, setAuthorize] = useState("");
  const [options, setOptions] = useState<T3Settings>({});
  const [thread, setThread] = useState("");
  const [search, setSearch] = useState("");
  const [users, setUsers] = useState<string[]>([]);
  const [channels, setChannels] = useState<string[]>([]);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const status = useQuery({
    queryKey: ["t3", org.id, me.user.id, agent?.id],
    enabled: !!agent,
    queryFn: () => api.t3(org.id, agent?.id ?? "", { action: "status" }),
    gcTime: 0,
  });
  const data = status.data;
  const shared = agent ? agent.scope !== "personal" : scope === "workspace";
  const action = async (input?: T3Action) => {
    setBusy(true);
    setError(false);
    try {
      if (!agent) {
        onMade(await api.createT3(org.id, { name, handle, scope }));
        return;
      }
      if (input) {
        const result = await api.t3(org.id, agent.id, input);
        if (input.action === "list") {
          setOptions(result);
          setThread("");
          setAccepted(false);
          return;
        }
        setAuthorize(result.authorize ?? "");
        if (input.action === "disconnect") {
          onClose();
          return;
        }
      } else {
        setAuthorize("");
      }
      await status.refetch();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  const choices = (items: { value: string; label: string }[], selected: string[], update: (values: string[]) => void) =>
    items.map(({ value, label }) => (
      <label htmlFor={`t3-${value}`} key={value} className="apps-field">
        <Checkbox
          id={`t3-${value}`}
          checked={selected.includes(value)}
          onCheckedChange={(checked) => update(checked ? [...selected, value] : selected.filter((x) => x !== value))}
        />
        {label}
      </label>
    ));
  return (
    <Dialog
      open
      title={agent ? t("externalAgents.t3.title", { name: agent.name }) : t("externalAgents.t3.add")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogBody className="apps-token">
        <p>{t("externalAgents.t3.help")}</p>
        {shared && <p>{t("externalAgents.t3.warning")}</p>}
        {!agent ? (
          <>
            <Field label={t("externalAgents.name")} id="t3-name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </Field>
            <Field label={t("externalAgents.handle")} id="t3-handle">
              <Input value={handle} onChange={(e) => setHandle(e.target.value)} maxLength={32} />
            </Field>
            {can(org, "manage_agents") && (
              <OptionList
                aria-label={t("externalAgents.add")}
                value={scope}
                onValueChange={setScope}
                options={[
                  { value: "personal" as const, title: t("externalAgents.forMe") },
                  { value: "workspace" as const, title: t("externalAgents.forWorkspace") },
                ]}
              />
            )}
            <Button disabled={busy || !name.trim() || !handle.trim()} onClick={() => void action()}>
              {t("externalAgents.create")}
            </Button>
          </>
        ) : (
          <>
            {status.isLoading && <p>{t("externalAgents.t3.loading")}</p>}
            {data && (
              <p>
                {t("externalAgents.t3.status", { state: data.state })} {data.environmentId} {data.threadId}{" "}
                {data.expires && new Date(data.expires).toLocaleString()}
              </p>
            )}
            {data?.threadId && shared && <BoundAccess data={data} />}
            {data?.state === "waiting" && <p>{t("externalAgents.t3.waiting")}</p>}
            {(data?.state === "uncertain" || data?.state === "unresolved") && <p>{t("externalAgents.t3.uncertain")}</p>}
            {confirm && <p>{t("externalAgents.t3.revoke")}</p>}
            {data && data.state !== "managed" && (
              <>
                {!data.url && (
                  <Field label={t("externalAgents.t3.url")} id="t3-url">
                    <Input value={url} onChange={(e) => setUrl(e.target.value)} />
                  </Field>
                )}
                {authorize ? (
                  <a className="ac-link" href={authorize} target="_blank" rel="noreferrer">
                    {t("externalAgents.t3.approve")}
                  </a>
                ) : (
                  <Button
                    disabled={busy || !(data.url || url)}
                    onClick={() => void action({ action: "connect", url: data.url || url })}
                  >
                    {t("externalAgents.t3.connect")}
                  </Button>
                )}
                {data.state === "connected" && (
                  <>
                    <Field label={t("externalAgents.t3.search")} id="t3-search">
                      <Input value={search} maxLength={256} onChange={(e) => setSearch(e.target.value)} />
                    </Field>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void action({ action: "list", environmentId: options.environmentId ?? undefined, search })
                      }
                    >
                      {t("externalAgents.t3.list")}
                    </Button>
                    {options.environments && (
                      <Field label={t("externalAgents.t3.env")} id="t3-env">
                        <Select
                          value={options.environmentId ?? ""}
                          options={options.environments}
                          onValueChange={(environmentId) => void action({ action: "list", environmentId, search })}
                        />
                      </Field>
                    )}
                    {options.threads?.length === 0 && <p>{t("externalAgents.t3.empty")}</p>}
                    {!!options.threads?.length && (
                      <Field label={t("externalAgents.t3.thread")} id="t3-thread">
                        <Select
                          value={thread}
                          options={options.threads}
                          onValueChange={(value) => {
                            setThread(value);
                            setAccepted(false);
                          }}
                        />
                      </Field>
                    )}
                    {thread && shared && (
                      <Access
                        choices={choices}
                        users={users}
                        channels={channels}
                        setUsers={setUsers}
                        setChannels={setChannels}
                      />
                    )}
                    {thread && (
                      <>
                        <p>
                          {t("agentHubWeb.t3Warning")} {options.environmentId} · {thread}
                        </p>
                        <label htmlFor="t3-consent">
                          <Checkbox id="t3-consent" checked={accepted} onCheckedChange={setAccepted} />
                          {t("externalAgents.t3.accept")}
                        </label>
                        <Button
                          variant="primary"
                          disabled={busy || !accepted || (shared && !users.length)}
                          onClick={() =>
                            void action({
                              action: "bind",
                              environmentId: options.environmentId ?? "",
                              threadId: thread,
                              users,
                              channels,
                              acknowledged: true,
                            })
                          }
                        >
                          {t("externalAgents.save")}
                        </Button>
                      </>
                    )}
                  </>
                )}
              </>
            )}
            {data && data.state !== "disconnected" && (
              <Button
                disabled={busy}
                onClick={() => (confirm ? void action({ action: "disconnect" }) : setConfirm(true))}
              >
                {confirm ? t("externalAgents.t3.confirm") : t("externalAgents.t3.disconnect")}
              </Button>
            )}
          </>
        )}
        {(error || status.isError) && <p role="alert">{t("externalAgents.t3.error")}</p>}
      </DialogBody>
      <DialogFooter>
        {agent && (
          <Button disabled={busy} onClick={() => void action()}>
            {t("externalAgents.t3.refresh")}
          </Button>
        )}
        <Button onClick={onClose}>{t("common.close")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
function Access({
  choices,
  users,
  channels,
  setUsers,
  setChannels,
}: {
  choices: (
    items: { value: string; label: string }[],
    selected: string[],
    update: (values: string[]) => void,
  ) => React.ReactNode;
  users: string[];
  channels: string[];
  setUsers: (v: string[]) => void;
  setChannels: (v: string[]) => void;
}) {
  const { org } = useOrg();
  const people = useMembers(org.id);
  const rooms = useChannels(org.id);
  const { t } = useTranslation();
  return (
    <>
      <p>{t("externalAgents.t3.people")}</p>
      {choices(
        (people.data ?? []).map((p) => ({ value: p.userId, label: p.name || p.email })),
        users,
        setUsers,
      )}
      <p>{t("externalAgents.t3.channels")}</p>
      {choices(
        (rooms.data ?? []).map((c) => ({ value: c.id, label: c.name })),
        channels,
        setChannels,
      )}
    </>
  );
}

function BoundAccess({ data }: { data: T3Settings }) {
  const { org } = useOrg();
  const people = useMembers(org.id);
  const rooms = useChannels(org.id);
  const { t } = useTranslation();
  return (
    <>
      <p>{t("externalAgents.t3.people")}</p>
      <p>
        {people.data
          ?.filter((p) => data.users?.includes(p.userId))
          .map((p) => p.name || p.email)
          .join(", ")}
      </p>
      <p>{t("externalAgents.t3.channels")}</p>
      <p>
        {rooms.data
          ?.filter((c) => data.channels?.includes(c.id))
          .map((c) => c.name)
          .join(", ")}
      </p>
    </>
  );
}
