import type { Config } from "@agenteschat/config";
import type { Database } from "@agenteschat/db";
import { addHostComputer, createOrganization } from "@agenteschat/engine";
import { workspacePolicy } from "./auth";

/**
 * A workspace as the app makes one for a person (ADR 0078, 0079): with this server's rules for who may have one and
 * whether it waits for a plan, its onboarding open, and this server's own computer where agents run on it.
 */
export async function newWorkspace(
  db: Database,
  config: Config,
  userId: string,
  input: Parameters<typeof createOrganization>[2],
) {
  const made = await createOrganization(db, userId, input, {
    holdForPayment: config.BILLING_HOLD_NEW_WORKSPACES,
    policy: workspacePolicy(config),
    onboarding: true,
  });
  if (!made.existing && config.HOST_COMPUTER_TOKEN) await addHostComputer(db, made.organization.id);
  return made;
}
