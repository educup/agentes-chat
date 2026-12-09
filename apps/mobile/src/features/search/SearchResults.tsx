import { useChannels, useDms, useSearch } from "@agenteschat/client";
import { startsDm } from "@agenteschat/client/lib/audience";
import { hitText } from "@agenteschat/client/lib/media";
import { previewBody } from "@agenteschat/client/lib/message-body";
import { makesAgents } from "@agenteschat/client/lib/permissions";
import { searchAuthorName, searchTerms } from "@agenteschat/client/lib/search-filters";
import { memo, type ReactNode, useDeferredValue, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { EmptyState, SCREEN_X, SectionHeader, SkeletonList } from "@/ui";
import { router } from "@/ui/navigation";
import { useOpenFile } from "../files/open";
import { chatHref } from "../links/logic";
import { useWarm } from "../links/warm";
import { useOpenDm } from "../new/useOpenDm";
import { PATH_SEPARATOR, useFoundSettings, useOpenSetting } from "../settings/SettingsSearchScreen";
import { AgentFace, Face } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useDirectory, useMeId, useOrgId, useWhen } from "../shared/hooks";
import { previewOf } from "../shared/logic";
import { type ActionItem, ActionList, ChannelTile, Tile } from "../shared/parts";
import { hitHref, hitResults, isEmpty, localResults, SEARCH_KINDS, type SearchAction } from "./logic";
import { RESULT_LEAD } from "./SearchFilters";

const ACTION_ICON = { newConversation: "compose", newTask: "target", newAgent: "agent" } as const;

const runAction = (a: SearchAction) => {
  if (a === "newConversation") router.push("/new-chat");
  else if (a === "newAgent") router.push("/new-agent");
  else router.navigate("/agents");
};

/** A hit's conversation's name, when it is a channel the list knows. */
const nameIn = (names: ReadonlyMap<string, string>, id: string | undefined) => (id ? names.get(id) : undefined);

/**
 * Busca, under the field of the search tab (the phone's ⌘K): the actions with no words, then the results grouped
 * (Pessoas, Agentes, Configurações, Conversas, Ações do time, Mensagens, Arquivos), each group's count on its header
 * and the words looked for lit in the lines. A person opens our DM and an agent what its row in the Agents list
 * opens (its DM where I write to it, else its page); a DM with one of them listed there isn't listed again.
 * Configurações are the settings Você's search finds, each with where it lives. A message opens its conversation at
 * that message; a file opens in the app's own viewer. While the results come, rows of their shape stand in. They
 * follow the field a beat behind: a keystroke draws the field first, and words typed quickly are asked of the server
 * once they settle.
 */
export function SearchResults({ q }: { q: string }) {
  const settled = useDeferredValue(q);
  return <Results q={settled} />;
}

/** The results for `q`, drawn again only when the words or what they found change; each group's rows kept apart. */
const Results = memo(function Results({ q }: { q: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const meId = useMeId();
  const { org } = useOrg();
  const createsAgents = makesAgents(org);
  const openDm = useOpenDm();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const hits = useSearch(orgId, q, SEARCH_KINDS);
  const labels = useMemo<Record<SearchAction, string>>(
    () => ({
      newConversation: t("mobile.find.action.newConversation"),
      newTask: t("mobile.find.action.newTask"),
      newAgent: t("mobile.find.action.newAgent"),
    }),
    [t],
  );
  // What the phone finds and what the server's hits fill, apart: hits coming in leave the conversations' rows alone.
  const local = useMemo(
    () =>
      localResults(q, {
        actionLabels: labels,
        people: dir.memberById.values(),
        meId,
        agents: dir.agents,
        opensDm: (a) => startsDm(org, a),
        channels: (channels.data ?? []).filter((x) => x.isMember),
        dms: dms.data ?? [],
      }),
    [q, labels, dir.memberById, meId, dir.agents, org, channels.data, dms.data],
  );
  const found = useMemo(() => hitResults(q, hits.data ?? []), [q, hits.data]);
  // "Novo agente" only for who may create one (ADR 0085).
  const actions = useMemo(
    () => (createsAgents ? local.actions : local.actions.filter((a) => a !== "newAgent")),
    [createsAgents, local.actions],
  );
  const r = { ...local, ...found, actions };
  // The channels by id, once: every hit names its conversation.
  const channelNames = useMemo(() => new Map((channels.data ?? []).map((x) => [x.id, x.name])), [channels.data]);
  // The app's own viewer (a document, an image), never the browser: a picture's name opens it straight in the pictures.
  const openFileNow = useOpenFile();
  // A result's conversation or page is asked for as the finger lands on it.
  const warm = useWarm();
  const words = Boolean(q.trim());
  const terms = useMemo(() => searchTerms(q), [q]);
  // The server's results didn't come: said so with a retry, never as "nothing found".
  const failed = words && hits.isError && !hits.data;

  const actionItems = useMemo<ActionItem[]>(
    () => actions.map((a) => ({ key: a, icon: ACTION_ICON[a], label: labels[a], onPress: () => runAction(a) })),
    [actions, labels],
  );
  // The settings the words name, the person's and the workspace's, as Você's search finds them: where each lives under
  // its name, a tap opening it as its row does.
  const settings = useFoundSettings(q);
  const openSetting = useOpenSetting();
  const settingItems = useMemo<ActionItem[]>(
    () =>
      settings.map((f) => ({
        key: `s:${f.entry.id}`,
        leading: <Tile icon={f.entry.icon} size={RESULT_LEAD} />,
        avatar: true,
        label: f.name,
        marks: terms,
        oneLine: true,
        hint: f.where.join(PATH_SEPARATOR),
        onPress: () => openSetting(f.entry),
      })),
    [settings, terms, openSetting],
  );
  // Our DM with a person, for the last thing said there under their name (as its row in Conversas showed it).
  const dmWithPerson = useMemo(
    () => new Map((dms.data ?? []).filter((d) => d.with.type === "person").map((d) => [d.with.id, d])),
    [dms.data],
  );
  // A person opens our DM, as in "New" and the members list (made on the tap when there is none yet).
  const peopleItems = useMemo<ActionItem[]>(
    () =>
      local.people.map((m) => {
        const last = dmWithPerson.get(m.userId)?.lastMessage;
        return {
          key: `p:${m.userId}`,
          leading: <Face who={{ type: "person", id: m.userId }} size={RESULT_LEAD} live={false} />,
          avatar: true,
          label: m.name,
          marks: terms,
          oneLine: true,
          ...(last ? { hint: previewBody(t, previewOf(last.body), last.meta ?? null, last.mediaKind) } : {}),
          onPress: () => void openDm({ userId: m.userId }, { push: true }),
        };
      }),
    [local.people, dmWithPerson, terms, t, openDm],
  );
  // An agent opens what its row in the Agents list opens: its DM where I write to it (`startsDm`, ADR 0085), else its
  // page, whose reads start as the finger lands (its DM warms as it opens).
  const agentItems = useMemo<ActionItem[]>(
    () =>
      local.agents.map((a) => ({
        key: `a:${a.id}`,
        leading: <AgentFace agentId={a.id} size={RESULT_LEAD} live={false} />,
        avatar: true,
        label: a.name,
        marks: terms,
        oneLine: true,
        ...(a.role ? { hint: a.role } : {}),
        ...(startsDm(org, a)
          ? { onPress: () => void openDm({ agentId: a.id }, { push: true }) }
          : { onPress: () => router.push(`/agent/${a.id}`), onWarm: () => warm(`/agent/${a.id}`) }),
      })),
    [local.agents, org, terms, openDm, warm],
  );
  const chatItems = useMemo<ActionItem[]>(
    () => [
      ...local.dms.map((d) => ({
        key: `d:${d.channelId}`,
        leading: <Face who={{ type: d.with.type, id: d.with.id }} size={RESULT_LEAD} live={false} />,
        avatar: true,
        label: d.with.name,
        marks: terms,
        oneLine: true,
        ...(d.lastMessage
          ? {
              hint: previewBody(t, previewOf(d.lastMessage.body), d.lastMessage.meta ?? null, d.lastMessage.mediaKind),
            }
          : {}),
        onPress: () => router.push(chatHref(d.channelId)),
        onWarm: () => warm(chatHref(d.channelId)),
      })),
      ...local.channels.map((ch) => ({
        key: `c:${ch.id}`,
        leading: <ChannelTile channelId={ch.id} size={RESULT_LEAD} />,
        avatar: true,
        label: `#${ch.name}`,
        marks: terms,
        oneLine: true,
        ...(ch.topic ? { hint: ch.topic } : {}),
        onPress: () => router.push(chatHref(ch.id)),
        onWarm: () => warm(chatHref(ch.id)),
      })),
    ],
    [local.dms, local.channels, terms, t, warm],
  );
  const teamItems = useMemo<ActionItem[]>(
    () =>
      found.team.map((h) => {
        const channelId = h.channelIds[0] ?? "";
        const where = nameIn(channelNames, channelId);
        return {
          key: h.sourceId,
          leading: h.author ? (
            <AgentFace agentId={h.author.id} size={RESULT_LEAD} live={false} />
          ) : (
            <Tile icon="reply" size={RESULT_LEAD} />
          ),
          avatar: true,
          label: previewOf(h.snippet || h.title),
          marks: terms,
          hint: [
            searchAuthorName(h.author, dir.agentName),
            where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null,
            when.short(h.createdAt),
          ]
            .filter(Boolean)
            .join(" · "),
          onPress: () => router.push(chatHref(channelId)),
          onWarm: () => warm(chatHref(channelId)),
        };
      }),
    [found.team, channelNames, terms, t, when, warm, dir.agentName],
  );
  const messageItems = useMemo<ActionItem[]>(
    () =>
      found.messages.map((h) => {
        const where = nameIn(channelNames, h.channelIds[0]);
        // Who said it leads the line; where and when follow on one meta line.
        return {
          key: h.sourceId,
          leading: h.author ? (
            <Face who={h.author} size={RESULT_LEAD} live={false} />
          ) : (
            <Tile icon="chat" size={RESULT_LEAD} />
          ),
          avatar: true,
          label: previewOf(hitText(t, h) || h.title),
          marks: terms,
          hint: [
            searchAuthorName(h.author, dir.agentName),
            where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null,
            when.short(h.createdAt),
          ]
            .filter(Boolean)
            .join(" · "),
          // The conversation opens at the message itself (a reply in its thread), not at its end.
          onPress: () => router.push(hitHref(h)),
          onWarm: () => warm(hitHref(h)),
        };
      }),
    [found.messages, channelNames, terms, t, when, warm, dir.agentName],
  );
  const fileItems = useMemo<ActionItem[]>(
    () =>
      found.files.map((h) => {
        const where = nameIn(channelNames, h.channelIds[0]);
        return {
          key: h.sourceId,
          leading: <Tile icon="doc" size={RESULT_LEAD} />,
          avatar: true,
          label: h.title || t("mobile.chat.file"),
          marks: terms,
          hint: [where ? t("mobile.chats.waitIn", { where: `#${where}` }) : null, when.short(h.createdAt)]
            .filter(Boolean)
            .join(" · "),
          onPress: () => void openFileNow({ id: h.sourceId, title: h.title }),
        };
      }),
    [found.files, channelNames, terms, t, when, openFileNow],
  );

  return (
    <View>
      <View style={styles.res}>
        {r.actions.length > 0 ? (
          <Group title={t("mobile.find.actions")}>
            <ActionList items={actionItems} />
          </Group>
        ) : null}
        {words && r.people.length > 0 ? (
          <Group title={t("mobile.find.people")} count={r.people.length}>
            <ActionList items={peopleItems} />
          </Group>
        ) : null}
        {words && r.agents.length > 0 ? (
          <Group title={t("mobile.find.agents")} count={r.agents.length}>
            <ActionList items={agentItems} />
          </Group>
        ) : null}
        {words && settingItems.length > 0 ? (
          <Group title={t("settings.title")} count={settingItems.length}>
            <ActionList items={settingItems} />
          </Group>
        ) : null}
        {words && r.channels.length + r.dms.length > 0 ? (
          <Group title={t("mobile.find.conversations")} count={r.channels.length + r.dms.length}>
            <ActionList items={chatItems} />
          </Group>
        ) : null}
        {r.team.length > 0 ? (
          <Group title={t("searchPage.kinds.action")} count={r.team.length}>
            <ActionList items={teamItems} />
          </Group>
        ) : null}
        {r.messages.length > 0 ? (
          <Group title={t("mobile.find.messages")} count={r.messages.length}>
            <ActionList items={messageItems} />
          </Group>
        ) : null}
        {r.files.length > 0 ? (
          <Group title={t("mobile.find.files")} count={r.files.length}>
            <ActionList items={fileItems} />
          </Group>
        ) : null}
        {words && hits.isLoading ? <SkeletonList rows={3} /> : null}
        {failed ? <LoadFailed onRetry={() => void hits.refetch()} /> : null}
        {words && !failed && isEmpty(r) && settingItems.length === 0 && !hits.isFetching ? (
          <EmptyState size="inline" title={t("mobile.find.nothing", { q: q.trim() })} />
        ) : null}
      </View>
    </View>
  );
});

/** A group of results under the app's section header, with how many it holds, said once; the list at the 16 margin. */
function Group({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <View>
      <SectionHeader title={title} {...(count !== undefined ? { count } : {})} />
      <View style={styles.list}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  res: { paddingTop: 2 },
  list: { paddingHorizontal: SCREEN_X },
});
