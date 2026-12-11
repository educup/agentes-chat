import { type ApiClient, keys, type Me } from "@agenteschat/client";
import type { QueryClient } from "@tanstack/react-query";
import { markArrival } from "@/features/arrival/marker";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";

/**
 * After an invitation or an approved request lets someone in: the workspace opens on its #general, where the
 * newcomer's welcome card greets them with who works there (ADR 0090, as on the web), instead of an empty Conversas.
 * The tabs come first (`/`), then #general pushed over them, so back is Conversas. A workspace without a #general
 * (renamed, archived) just opens.
 */
export async function arriveIn(api: ApiClient, orgId: string): Promise<void> {
  router.replace("/");
  const channels = await api.chat.channels(orgId).catch(() => []);
  const general = channels.find((c) => c.name === "general");
  if (general) router.push(chatHref(general.id));
}

/**
 * Someone let in a moment ago (an invitation accepted, a request approved), with `me` read again: the app's welcome
 * runs for them in this workspace (ADR 0264's addendum). Never for a member opening a workspace they were already in.
 */
export function welcomeNewcomer(qc: QueryClient, orgId: string): void {
  const userId = qc.getQueryData<Me>(keys.me)?.user.id;
  if (userId) markArrival(userId, orgId, { from: "invited" });
}
