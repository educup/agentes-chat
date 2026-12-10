import { type AgentOwnMcp, type AgentOwnMcpServer, useAgentComputerRead, useSetAgentOwnMcp } from "@agenteschat/client";
import { managesAgent, seesDetails } from "@agenteschat/client/lib/audience";
import {
  ownMcpAddable,
  ownMcpKeyChoices,
  ownMcpLocked,
  ownMcpNote,
  ownMcpPicks,
  ownMcpPlanNote,
  ownMcpServerStatus,
  ownMcpToolsLine,
} from "@agenteschat/client/lib/computer";
import { errorText } from "@agenteschat/client/lib/errors";
import { useTranslation } from "react-i18next";
import { EmptyState, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SkeletonList, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { Gap, SettingsPage } from "../settings/parts";
import { useDirectory, useMeId, useOrgId, useOwnsAgent } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { errorHaptic } from "../shared/parts";
import { vaultHref } from "../vault/logic";
import { personalProfileParts, profileReads } from "./logic";

type Change = { on?: boolean; keys?: string[]; hidden?: string[] };

/** Opens an agent's tool servers, or one of them (`server`), from its profile's "Can use". */
export const openAgentTools = (agentId: string, server?: string) =>
  router.push({ pathname: "/agent-tools/[id]", params: { id: agentId, ...(server ? { server } : {}) } });

/**
 * The web's "Tool servers on <computer>" (Tools and access) on the phone, saved at once: the servers the agent uses,
 * each with its status line and a screen of its own (`server`) for its tools and, under Advanced, its Vault keys; a
 * row to add another. On an older program there, every server or none.
 */
export function AgentToolServersScreen({ agentId, server }: { agentId: string; server?: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const orgId = useOrgId();
  const dir = useDirectory();
  const agent = dir.agentById.get(agentId);
  const owns = useOwnsAgent();
  // The profile's guard (`profileReads`): reached by its address too, someone else's personal agent's computer is never
  // asked for, nor one whose details or decisions aren't the reader's.
  const reads = profileReads(personalProfileParts(agent, useMeId()), seesDetails(agent), {
    decides: owns(agent) || managesAgent(agent),
  });
  const pc = useAgentComputerRead(orgId, agentId, reads);
  const set = useSetAgentOwnMcp(orgId, agentId);
  const value = pc.data?.ownMcp;
  const target = pc.data?.target;
  if (!agent || !value || target?.kind !== "machine") {
    return (
      <SettingsPage title={t("agentPage.toolServers.add")}>
        {pc.isLoading || (reads.computer && dir.loading) ? (
          <SkeletonList rows={3} />
        ) : (
          <EmptyState icon="plug" title={t("mobile.agentEdit.missing")} />
        )}
      </SettingsPage>
    );
  }
  const machine = target.name;
  const title = t("agentPage.toolServers.title", { machine });
  const failed = (err: unknown) => {
    errorHaptic();
    toast({ title: errorText(t, err), icon: "x" });
  };
  if (!value.servers) {
    return (
      <SettingsPage title={title}>
        <Gap />
        <GroupedList>
          <GroupedRow
            icon="plug"
            label={t("agentPage.computer.ownMcp.title")}
            labelLines={2}
            hint={{
              name: t("common.about", { label: t("agentPage.computer.ownMcp.title") }),
              text: t("agentPage.computer.ownMcp.hint", { machine, name: agent.name }),
            }}
            {...(value.blocked
              ? { status: t(`agentPage.computer.ownMcp.blocked.${value.blocked}`, { machine }), subLines: 3 }
              : {})}
            toggle={value.on}
            disabled={set.isPending || ownMcpLocked(value)}
            onPress={() => set.mutate(!value.on, { onError: failed })}
          />
        </GroupedList>
      </SettingsPage>
    );
  }
  const servers = value.servers;
  const save = (name: string, change: Change) =>
    set.mutate({ servers: ownMcpPicks(servers, name, change) }, { onError: failed });
  const one = server ? servers.find((s) => s.name === server && s.on) : undefined;
  if (server) {
    return (
      <SettingsPage title={server} subtitle={title}>
        {one ? (
          <ServerDetail
            agentName={agent.name}
            machine={machine}
            value={value}
            server={one}
            pending={set.isPending}
            onChange={(change) => save(one.name, change)}
          />
        ) : (
          <EmptyState icon="plug" title={t("agentPage.toolServers.none", { name: agent.name })} />
        )}
      </SettingsPage>
    );
  }
  const used = servers.filter((s) => s.on);
  const addable = ownMcpAddable(value);
  const note = ownMcpNote(t, value, machine);
  const hint = [t("agentPage.toolServers.hint", { machine, name: agent.name }), ownMcpPlanNote(t, value)]
    .filter(Boolean)
    .join(" ");
  return (
    <SettingsPage title={title}>
      <Gap />
      <GroupedHeader hint={{ name: t("common.about", { label: title }), text: hint }}>{machine}</GroupedHeader>
      <GroupedList>
        {used.map((s) => (
          <GroupedRow
            key={s.name}
            icon="plug"
            label={s.name}
            sub={ownMcpServerStatus(t, s, machine)}
            subLines={3}
            chevron
            onPress={() => openAgentTools(agentId, s.name)}
            {...(set.isPending
              ? {}
              : {
                  remove: {
                    label: t("agentPage.toolServers.remove", { server: s.name }),
                    onPress: () => save(s.name, { on: false }),
                  },
                })}
          />
        ))}
        {used.length === 0 ? (
          <GroupedRow faint label={t("agentPage.toolServers.none", { name: agent.name })} labelLines={2} />
        ) : null}
        {addable.length > 0 ? (
          <GroupedRow
            icon="plus"
            accent
            label={t("agentPage.toolServers.add")}
            disabled={set.isPending}
            onPress={() =>
              void pickOne({
                title: t("agentPage.toolServers.add"),
                options: addable.map((s) => ({ key: s.name, label: s.name })),
              }).then((name) => name && save(name, { on: true }))
            }
          />
        ) : null}
      </GroupedList>
      {note ? <GroupedFooter>{note}</GroupedFooter> : null}
    </SettingsPage>
  );
}

/** One server: its status, its tools to choose from, and its Vault keys under Advanced (a program on the computer). */
function ServerDetail({
  agentName,
  machine,
  value,
  server,
  pending,
  onChange,
}: {
  agentName: string;
  machine: string;
  value: AgentOwnMcp;
  server: AgentOwnMcpServer;
  pending: boolean;
  onChange: (change: Change) => void;
}) {
  const { t } = useTranslation();
  const hidden = server.hidden ?? [];
  const tools = server.tools ?? [];
  const missing = server.missing ?? [];
  const auto = server.auto ?? [];
  const choices = ownMcpKeyChoices(value, server);
  const keysTitle = t("agentPage.computer.ownMcp.keys.title");
  return (
    <>
      <Gap />
      <GroupedList>
        <GroupedRow icon="plug" label={ownMcpServerStatus(t, server, machine)} labelLines={3} />
        {missing.length > 0 ? (
          value.vaultKeys === null ? (
            <GroupedRow faint label={t("agentPage.computer.ownMcp.keys.vaultOff")} labelLines={3} />
          ) : (
            <GroupedRow
              icon="lock"
              accent
              label={t("agentPage.toolServers.openVault")}
              onPress={() => router.push(vaultHref.list as never)}
            />
          )
        ) : null}
      </GroupedList>
      <GroupedHeader
        hint={{
          name: t("common.about", { label: t("agentPage.toolServers.chooseTools") }),
          text: t("agentPage.toolServers.toolsHint", { name: agentName }),
        }}
      >
        {[t("agentPage.toolServers.chooseTools"), ownMcpToolsLine(t, server)].filter(Boolean).join(" · ")}
      </GroupedHeader>
      <GroupedList>
        {tools.length === 0 ? (
          <GroupedRow faint label={t("agentPage.toolServers.toolsUnknown", { name: agentName })} labelLines={3} />
        ) : (
          tools.map((tool) => {
            const on = !hidden.includes(tool);
            return (
              <GroupedRow
                key={tool}
                label={tool}
                labelLines={2}
                toggle={on}
                // Hiding is open to whoever manages the agent; showing one again only to the computer's owner.
                disabled={pending || (!on && !value.canAdd)}
                onPress={() => onChange({ hidden: on ? [...hidden, tool] : hidden.filter((h) => h !== tool) })}
              />
            );
          })
        )}
      </GroupedList>
      {server.type === "stdio" ? (
        <>
          <GroupedHeader
            hint={{ name: t("common.about", { label: keysTitle }), text: t("agentPage.computer.ownMcp.keys.hint") }}
          >
            {t("agentPage.toolServers.advanced")}
          </GroupedHeader>
          <GroupedList>
            {auto.length > 0 ? (
              <GroupedRow
                icon="lock"
                label={t("agentPage.toolServers.linked", { names: auto.join(", ") })}
                labelLines={3}
              />
            ) : null}
            {server.keys.map((k) => (
              <GroupedRow
                key={k}
                icon="lock"
                label={k}
                sub={keysTitle}
                disabled={pending}
                remove={{
                  label: t("agentPage.computer.ownMcp.keys.remove", { name: k }),
                  onPress: () => onChange({ keys: server.keys.filter((x) => x !== k) }),
                }}
              />
            ))}
            {choices.length > 0 ? (
              <GroupedRow
                icon="plus"
                accent
                label={t("agentPage.computer.ownMcp.keys.add")}
                disabled={pending}
                onPress={() =>
                  void pickOne({ title: keysTitle, options: choices.map((k) => ({ key: k, label: k })) }).then(
                    (k) => k && onChange({ keys: [...server.keys, k] }),
                  )
                }
              />
            ) : value.canAdd && value.vaultKeys === null ? (
              <GroupedRow faint label={t("agentPage.computer.ownMcp.keys.vaultOff")} labelLines={3} />
            ) : value.canAdd && value.vaultKeys?.length === 0 && server.keys.length === 0 && auto.length === 0 ? (
              <GroupedRow faint label={t("agentPage.computer.ownMcp.keys.none", { name: agentName })} labelLines={3} />
            ) : null}
          </GroupedList>
        </>
      ) : null}
    </>
  );
}
