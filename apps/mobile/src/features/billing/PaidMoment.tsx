import { aiStatusQuery, keys, useApi, useMe } from "@agenteschat/client";
import { planHeldNext } from "@agenteschat/client/lib/billing";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { askPaid } from "@/features/arrival/flow";
import { useRevealed } from "@/features/launch/launched";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";
import { useOrg } from "@/providers/org";

const heldList = (): string[] => {
  try {
    const v: unknown = JSON.parse(readValueSync(STORED.planHeld) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/**
 * The web's moment right after paying (ADR 0079), on the phone, which never sees the billing service's return: the
 * first time it opens a workspace whose plan turned on since it last looked (`planHeldNext`), the welcome's two sheets
 * open once the app is in view (ADR 0264's addendum: the AI while the team can't think yet, then the photo with the plan
 * on and the workspace's computer as it is now), with what they say already read. Never on a first look at a
 * workspace.
 */
export function usePlanTurnedOn() {
  const orgs = useMe().data?.organizations;
  const { orgId } = useOrg();
  const revealed = useRevealed();
  const api = useApi();
  const qc = useQueryClient();
  useEffect(() => {
    if (!orgs || !revealed) return;
    const before = heldList();
    const next = planHeldNext(before, orgs, orgId);
    if (next.held.join() !== before.join()) writeValueSync(STORED.planHeld, JSON.stringify(next.held));
    if (!next.turnedOn) return;
    // The sheets open whole: their words never change under the person.
    void Promise.all([
      qc.prefetchQuery(aiStatusQuery(api, orgId)),
      qc.prefetchQuery({ queryKey: keys.computerSetup(orgId), queryFn: () => api.machines.computerSetup(orgId) }),
      qc.prefetchQuery({ queryKey: keys.machines(orgId), queryFn: () => api.machines.list(orgId) }),
    ]).then(() => askPaid(orgId));
  }, [orgs, orgId, revealed, api, qc]);
}
