import type { Agent, Member, Message, OrgRole } from "@agenteschat/client";
import { useAllAgents, useFormerAgents, useMe, useMembers, useRoles } from "@agenteschat/client";
import { type AgentOwnerLike, ownerNameOf } from "@agenteschat/client/lib/agent-owner";
import { agentDisplayName } from "@agenteschat/client/lib/audience";
import { agentsByAnyHandle, cededHandles, formerById, mentionAt } from "@agenteschat/client/lib/directory";
import { memberRoleColor } from "@agenteschat/client/lib/member-groups";
import { ownPersonalAgents } from "@agenteschat/client/lib/personal-agents";
import { appAuthor } from "@agenteschat/client/lib/via";
import { type AgentColor, agentGradient } from "@agenteschat/ui";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { lookOf } from "@/lib/look";

/**
 * People and agents of the organization, by id and handle, for names and avatars. `agents` is what lists and pickers
 * offer (`listed`); the lookups also resolve an agent unlisted to me, whose messages and public card still show.
 */
export function useDirectory(orgId: string) {
  const { t } = useTranslation();
  const agents = useAllAgents(orgId);
  const former = useFormerAgents(orgId);
  const members = useMembers(orgId);
  const roles = useRoles(orgId);
  const meId = useMe().data?.user.id ?? null;
  return useMemo(() => {
    const roleList = roles.data?.roles ?? [];
    const roleById = new Map<string, OrgRole>(roleList.map((r) => [r.id, r]));
    /** A role's name, for whom an agent answers ("Suporte"). */
    const roleName = (id: string) => roleById.get(id)?.name;
    const agentById = new Map<string, Agent>((agents.data ?? []).map((a) => [a.id, a]));
    const gone = formerById(former.data);
    /** The team's agent, or one no longer in it (archived or deleted): what it left still names it. */
    const anyAgent = (id: string) => agentById.get(id) ?? gone.get(id);
    const agentByHandle = agentsByAnyHandle(agents.data ?? []);
    // The uploaded photo wins over the sign-in image (`image` is what every avatar reads).
    const people = (members.data ?? []).map((m) => (m.avatarUrl ? { ...m, image: m.avatarUrl } : m));
    const memberById = new Map<string, Member>(people.map((m) => [m.userId, m]));
    /**
     * The roles a member holds (not `everyone`): an agent one of them answers for is theirs too (ADR 0085, addendum of
     * 2026-11-21).
     */
    const rolesOf = (userId: string): readonly string[] => memberById.get(userId)?.roleIds ?? [];
    /** Who answers for an agent, by name: the person's, or the role's ("Engineering"); undefined for nobody. */
    const ownerName = (a: AgentOwnerLike) =>
      ownerNameOf(a, { person: (id) => memberById.get(id)?.name, role: roleName });
    const memberByHandle = new Map<string, Member>(
      (members.data ?? []).filter((m) => m.handle).map((m) => [m.handle.toLowerCase(), m]),
    );
    /**
     * An agent's name where it shows: someone else's personal agent with its owner, "Dot (de Ana)" (ADR 0283 §7); the
     * reader's own and every workspace agent, its name.
     */
    const agentLabel = (a: Partial<Pick<Agent, "scope" | "ownerUserId" | "ownerName">> & { name: string }) => {
      const ownerUserId = a.ownerUserId ?? null;
      const ownerName = a.ownerName ?? (ownerUserId ? memberById.get(ownerUserId)?.name : null) ?? null;
      return agentDisplayName(t, { name: a.name, scope: a.scope, ownerUserId, ownerName }, meId);
    };
    /** An integration app's name (ADR 0251) is in its message's `meta.app`: pass `meta` where one may be an app's. */
    const authorName = (author: Message["author"], meta?: Record<string, unknown>) => {
      if (author.type === "app") return appAuthor(meta)?.name ?? t("integrations.unknownApp");
      if (author.type === "agent") {
        const a = anyAgent(author.id ?? "");
        return a ? agentLabel(a) : t("channel.unknownAgent");
      }
      return memberById.get(author.id ?? "")?.name ?? t("channel.unknownPerson");
    };
    /** An agent's name by id, as `agentLabel` shows it (a former one's too); undefined for none known. */
    const agentName = (id: string) => {
      const a = anyAgent(id);
      return a ? agentLabel(a) : undefined;
    };
    /** The same for an agent still in the team (archived and deleted ones are undefined), as `agentById` reads it. */
    const liveAgentName = (id: string) => {
      const a = agentById.get(id);
      return a ? agentLabel(a) : undefined;
    };
    /** The reader's own personal agents (ADR 0283): the picker's and the sidebar's "Seus agentes". */
    const ownAgents = ownPersonalAgents(agents.data ?? [], meId);
    /**
     * What one `@handle` of a message names (`mentionAt`): an agent it stored by id first (a personal agent, or one
     * archived since, `live` false), else the shared namespace's, else a person; never whoever took the handle since.
     */
    // Handles personal agents gave up: whom an @ of one named can't be told unless the message stored it.
    const ceded = cededHandles([...(agents.data ?? []), ...gone.values()]);
    /** What resolves a message's @s, the one input of its chip, its row and unread (`mentionAt`, ADR 0283 §3). */
    const mentionFind = {
      live: (id: string) => agentById.get(id),
      any: anyAgent,
      shared: (h: string) => agentByHandle.get(h),
      person: (h: string) => memberByHandle.get(h),
      ceded,
    };
    const mentionHit = (
      handle: string,
      message?: {
        mentionedAgentIds?: readonly string[];
        mentionedUserIds?: readonly string[];
        createdAt?: string;
      } | null,
    ) => mentionAt(message, handle, mentionFind);
    /** The agent still in the team a message's `@handle` names (`mentionHit`), for what acts on it. */
    const mentionedAgent = (handle: string, message?: { mentionedAgentIds?: readonly string[] } | null) => {
      const hit = mentionHit(handle, message);
      return hit?.agent && hit.live ? hit.agent : undefined;
    };
    // Agents sharing a first letter get two (Ada "A", Atlas "At").
    const initials = new Map<string, string>();
    const used = new Set<string>();
    for (const a of agents.data ?? []) {
      const first = (a.name.trim()[0] ?? "?").toUpperCase();
      const value = used.has(first) ? `${first}${a.name.trim()[1] ?? ""}` : first;
      used.add(first);
      initials.set(a.id, value);
    }
    const agentInitials = (agentId: string) => initials.get(agentId);
    /** `@ada` → "Ada", `@joao` → "João"; unknown handles stay as typed. */
    const mentionName = (handle: string) =>
      agentByHandle.get(handle.toLowerCase())?.name ?? memberByHandle.get(handle.toLowerCase())?.name ?? null;
    /** A mentioned agent's color; none for a person or an unknown handle (their chip stays neutral). */
    const mentionTone = (handle: string) => {
      const agent = agentByHandle.get(handle.toLowerCase());
      return agent ? (lookOf(agent)?.color ?? "sky") : undefined;
    };
    /**
     * `mentionName` and `mentionTone` for one message's body: its stored agents first (`mentionedAgent`), so Ana's
     * `@dot` reads "Dot (de Ana)" on everyone's screen.
     */
    const mentionsOf = (
      message:
        | {
            mentionedAgentIds?: readonly string[];
            mentionedUserIds?: readonly string[];
            createdAt?: string;
          }
        | null
        | undefined,
    ) => ({
      name: (handle: string) => {
        const hit = mentionHit(handle, message);
        return hit?.agent ? agentLabel(hit.agent) : (hit?.person?.name ?? null);
      },
      tone: (handle: string) => {
        const a = mentionHit(handle, message)?.agent;
        return a ? (lookOf(a)?.color ?? "sky") : undefined;
      },
    });
    /** A name's color in the bubbles, on a light and a dark surface: an agent's own, a person's role's; none: the ink. */
    const nameColorOf = (author: Message["author"]) => {
      const color =
        author.type === "agent"
          ? (lookOf(anyAgent(author.id ?? ""))?.color ?? "sky")
          : memberRoleColor(memberById.get(author.id ?? "") ?? { role: "member" }, roles.data?.roles ?? []);
      if (!color) return undefined;
      const [top, deep] = agentGradient(color as AgentColor);
      return [deep, top] as const;
    };
    return {
      agents: (agents.data ?? []).filter((a) => a.listed !== false),
      members: people,
      agentById,
      anyAgent,
      agentByHandle,
      memberById,
      memberByHandle,
      authorName,
      agentLabel,
      agentName,
      liveAgentName,
      ownAgents,
      mentionedAgent,
      mentionHit,
      mentionFind,
      mentionsOf,
      mentionName,
      mentionTone,
      agentInitials,
      nameColorOf,
      roleName,
      roles: roleList,
      roleById,
      rolesOf,
      ownerName,
      loading: agents.isPending || members.isPending,
    };
  }, [agents.data, former.data, members.data, roles.data, agents.isPending, members.isPending, t, meId]);
}
