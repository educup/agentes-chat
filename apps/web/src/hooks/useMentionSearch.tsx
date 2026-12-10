import type { ChannelMember } from "@agenteschat/client";
import { canTalk } from "@agenteschat/client/lib/audience";
import { everyoneSuggestion, isEveryoneWord } from "@agenteschat/client/lib/everyone";
import { mentionReaches } from "@agenteschat/client/lib/right-hand";
import { Avatar, type ComposerSuggestion, Icon } from "@agenteschat/ui";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "./useDirectory";

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

const LIMIT = 8;
/** At most this many of the writer's own personal agents under the shared rows. */
const PERSONAL_LIMIT = 4;

type Row = ComposerSuggestion & { inChannel: boolean; rank: number; hay: string };

/**
 * "@" suggestions: the channel's members first (people and agents), then the
 * rest of the workspace. Agents outside the channel say so (`note`).
 * Without `members` (an issue) or in a DM (no channel to be in), everyone is one list with no note.
 * `kind`: a channel's or a DM's (`mentionReaches`).
 * `everyone`: the person may mention everyone here (`offersEveryone`), so `@todos`, in their language, comes first.
 */
export function useMentionSearch(members?: ChannelMember[], kind: "channel" | "dm" = "channel", everyone = false) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  return useCallback(
    (query: string): ComposerSuggestion[] => {
      const q = fold(query);
      const sections = Boolean(members) && kind === "channel";
      const inChannel = (type: "person" | "agent", id: string) =>
        !members || members.some((m) => m.type === type && m.id === id);
      const rows: Row[] = [
        // Agents that don't answer me aren't offered (the server would skip them anyway); my own personal agents
        // have their own group below.
        ...dir.agents
          .filter((a) => canTalk(a) && a.scope !== "personal")
          .map((a) => {
            const here = inChannel("agent", a.id) || mentionReaches(a, kind);
            return {
              key: `agent:${a.id}`,
              insert: a.handle,
              label: a.name,
              description: [`@${a.handle}`, a.role ? t("issues.agentRole", { role: a.role }) : null]
                .filter(Boolean)
                .join(" · "),
              leading: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
              note: here || !sections ? undefined : t("mentions.notInChannel"),
              inChannel: here,
              rank: fold(a.name).startsWith(q) || fold(a.handle).startsWith(q) ? 0 : 1,
              hay: `${fold(a.name)} ${fold(a.handle)}`,
            };
          }),
        ...dir.members
          .filter((m) => m.userId !== me.user.id)
          .map((m) => {
            const handle = m.handle;
            return {
              key: `person:${m.userId}`,
              insert: handle,
              label: m.name,
              description: `@${handle}`,
              leading: <Avatar kind="person" size="sm" name={m.name} imageUrl={m.image} />,
              inChannel: inChannel("person", m.userId),
              rank: fold(m.name).startsWith(q) || fold(handle).startsWith(q) ? 0 : 1,
              hay: `${fold(m.name)} ${fold(handle)} ${fold(m.email)}`,
            };
          }),
      ];
      const all = rows.filter((s) => !q || s.hay.includes(q));
      const here = t("mentions.inChannel");
      const rest = t("mentions.inWorkspace");
      const exactAlias = isEveryoneWord(q);
      const exact = (row: Row) => Number(exactAlias && row.insert === q);
      const sorted = all.sort(
        (a, b) =>
          exact(b) - exact(a) ||
          Number(b.inChannel) - Number(a.inChannel) ||
          a.rank - b.rank ||
          a.label.localeCompare(b.label),
      );
      const listed = sorted.slice(0, LIMIT).map(({ inChannel: on, rank: _r, hay: _h, ...s }) => ({
        ...s,
        group: sections ? (on ? here : rest) : undefined,
      }));
      // "Seus agentes" (ADR 0283 §4): the writer's own personal agents, under the shared ones, in any conversation
      // they read (no "not in channel"); never anyone else's.
      const yours = dir.ownAgents
        .filter((a) => !q || `${fold(a.name)} ${fold(a.handle)}`.includes(q))
        .slice(0, PERSONAL_LIMIT)
        .map(
          (a): ComposerSuggestion => ({
            key: `agent:${a.id}`,
            insert: a.handle,
            label: a.name,
            description: `@${a.handle}`,
            leading: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
            group: t("personalAgents.yours"),
          }),
        );
      const isHeld = (handle: string) => dir.memberByHandle.has(handle) || dir.agentByHandle.has(handle);
      const word = everyone ? everyoneSuggestion(query, i18n.language, isHeld) : null;
      if (!word) return [...listed, ...yours];
      const everyoneRow: ComposerSuggestion = {
        key: "everyone",
        insert: word,
        label: `@${word}`,
        description: t("mentions.everyone"),
        leading: <Icon name="members" size={16} />,
        group: sections ? here : undefined,
      };
      return [everyoneRow, ...listed, ...yours];
    },
    [dir, members, kind, me.user.id, t, everyone, i18n.language],
  );
}
