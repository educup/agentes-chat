import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, schema } from "@agenteschat/db";
import { ConflictError, ValidationError } from "../errors";
import { type ExternalDeps, sealedKey, webhookSecretsOf } from "../external-agents/manage";
import { personalOwnerActive } from "../external-agents/principal";
import { signWebhook } from "../integrations/webhook";
import { assertPublicCallbackUrl, callbackFetch } from "../net-guard";
import { standingRefusal } from "../standing";
import { hubManifest, readDocument } from "./manifest";

const { externalAgents: external, agentHubInstallations: installs, agents } = schema;
export type DeliveryDeps = ExternalDeps & { fetch?: typeof fetch };
function signed(deps: DeliveryDeps, url: string, secrets: string[], id: string, body: string) {
  const now = Date.now();
  const signatures = secrets.map((key) => signWebhook(key, id, body, now));
  const headers = {
    "content-type": "application/json",
    ...signatures[0],
    "webhook-signature": signatures.map((s) => s["webhook-signature"]).join(" "),
  };
  return (deps.fetch ?? callbackFetch({ resolveHost: deps.resolveHost }))(url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
}

// No wake is sent until the manager selected this exact revision and the challenge succeeded.
export async function challenge(deps: DeliveryDeps, orgId: string, agentId: string, url: string) {
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const nonce = randomUUID();
  try {
    await assertPublicCallbackUrl(url, deps.resolveHost);
    const result = await readDocument(
      await signed(deps, url, [secret], randomUUID(), JSON.stringify({ type: "endpoint.verify", challenge: nonce })),
      4096,
    );
    if (!result || typeof result !== "object" || !("challenge" in result) || result.challenge !== nonce)
      throw new Error();
  } catch {
    throw new ValidationError("Endpoint verification failed", "challenge_failed");
  }
  const columns = await sealedKey(deps, orgId, agentId, url, secret, "hmac");
  return { secret, columns };
}
export async function activate(
  deps: DeliveryDeps,
  orgId: string,
  agentId: string,
  url: string,
  columns: Awaited<ReturnType<typeof sealedKey>>,
) {
  const [updated] = await deps.db
    .update(external)
    .set({
      ...columns,
      webhookUrl: url,
      webhookBody: null,
      webhookAuth: "hmac",
      webhookHeaderName: null,
      webhookPreviousCiphertext: null,
      webhookPreviousKekId: null,
      webhookPreviousWrappedDataKey: null,
      webhookPreviousUntil: null,
      webhookLastAt: null,
      webhookLastError: null,
      updatedAt: new Date(),
    })
    .where(and(eq(external.orgId, orgId), eq(external.agentId, agentId)))
    .returning({ id: external.agentId });
  if (!updated) throw new ConflictError("Agent disconnected");
}
export async function deliverDecision(
  deps: DeliveryDeps,
  orgId: string,
  agentId: string,
  operationId: string,
  state: string,
  id: string,
) {
  const [row] = await deps.db
    .select({ agent: agents, install: installs, connection: external })
    .from(installs)
    .innerJoin(agents, and(eq(agents.orgId, installs.orgId), eq(agents.id, installs.agentId)))
    .innerJoin(external, and(eq(external.orgId, installs.orgId), eq(external.agentId, installs.agentId)))
    .where(and(eq(installs.orgId, orgId), eq(installs.agentId, agentId)));
  if (!row) return;
  const { agent, install, connection } = row;
  if (
    !install.enabled ||
    install.delivery !== "verified" ||
    !install.verifiedUrl ||
    connection.webhookUrl !== install.verifiedUrl ||
    connection.webhookAuth !== "hmac" ||
    agent.deletedAt ||
    agent.archivedAt ||
    agent.adminHoldAt ||
    !(await personalOwnerActive(deps.db, agent)) ||
    (await standingRefusal(deps.db, orgId, agentId, { fresh: true }))
  )
    return;
  if (!hubManifest.parse(install.manifest).delivery.events.includes("approval.decided")) return;
  const secrets = await webhookSecretsOf(deps.keyWrappers, connection);
  if (!secrets.length) return;
  try {
    const response = await signed(
      deps,
      install.verifiedUrl,
      secrets,
      id,
      JSON.stringify({ type: "approval.decided", id, operation_id: operationId, state }),
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch {
    throw new Error("Decision delivery failed");
  }
}
