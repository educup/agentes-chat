import { keys, useApi, usePrefetchConversation } from "@agenteschat/client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useOrgId } from "@/providers/org";
import { personalProfileParts } from "../agents/logic";
import { warmTargetOf } from "./warm-target";

/**
 * Asks for what a row's screen shows first as the finger lands on the row (`onTouchStart`, before the press delay),
 * as a conversation's row does (`prefetchConversation`): its messages, an agent's page (its details, what it did for
 * you), a request, a task. The reads are the screens' own queries with their own freshness, so what is fresh isn't read
 * again and a finger that only starts a scroll costs one read at most. A function that keeps its identity.
 */
export function useWarm(): (href: string | null | undefined) => void {
  const orgId = useOrgId();
  const api = useApi();
  const qc = useQueryClient();
  const conversation = usePrefetchConversation(orgId);
  return useCallback(
    (href) => {
      const target = warmTargetOf(href);
      if (!target) return;
      if (target.kind === "chat") conversation(target.channelId, target.threadId);
      else if (target.kind === "agent") {
        const { agentId } = target;
        // `useAgentDetail` and `useAgentForYou`'s keys, reads and freshness.
        void qc.prefetchQuery({
          queryKey: keys.agentDetail(orgId, agentId),
          queryFn: () => api.agents.detail(orgId, agentId),
          staleTime: 15_000,
        });
        const forYou = api.agentForYou;
        // Someone else's personal agent: what it did is its owner's (ADR 0283 §9), never warmed for anyone else; nor
        // before the agent and the reader are known (the profile's own rule, `personalProfileParts`).
        const listed = (
          qc.getQueryData(keys.agents(orgId)) as
            | { id: string; scope?: string; ownerUserId?: string | null }[]
            | undefined
        )?.find((a) => a.id === agentId);
        const meId = (qc.getQueryData(keys.me) as { user?: { id?: string } } | undefined)?.user?.id;
        if (forYou && personalProfileParts(listed, meId).work)
          void qc.prefetchQuery({
            queryKey: keys.agentForYou(orgId, agentId),
            queryFn: () => forYou.get(orgId, agentId),
            staleTime: 15_000,
          });
      } else if (target.kind === "approval") {
        const { approvalId } = target;
        // `useApproval`'s.
        void qc.prefetchQuery({
          queryKey: keys.approval(orgId, approvalId),
          queryFn: () => api.approvals.get(orgId, approvalId),
        });
      } else {
        const { number } = target;
        // `useIssue`'s.
        void qc.prefetchQuery({ queryKey: keys.issue(orgId, number), queryFn: () => api.issues.get(orgId, number) });
      }
    },
    [orgId, api, qc, conversation],
  );
}
