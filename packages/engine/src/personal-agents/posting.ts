import { type Executor, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { ForbiddenError } from "../errors";
import { personCanPost } from "../routine-state";
import { audienceOfAnchors, audienceWidened, lockAudience, personalOwnerOf, storedAudience } from "./reach";

/** A personal agent posting where its owner can't (ADR 0283 §7). */
export const postsWhereCalledError = () =>
  new ForbiddenError(
    "A personal agent posts only where its owner called it and may post",
    "personal_agent.posts_where_called",
  );

/**
 * A personal agent's answer when more people read where it goes than when it read its context (ADR 0283 §5): final,
 * never retried (the same run would read for the same narrower audience), and said to its owner in words.
 */
export class PersonalAudienceChangedError extends ForbiddenError {
  readonly retryable = false;
  constructor() {
    super("Who reads here changed while it worked: ask it again", "personal_agent.audience_changed");
    this.name = "PersonalAudienceChangedError";
  }
}

export const audienceChangedError = () => new PersonalAudienceChangedError();

/**
 * Why a personal agent's run may not deliver anything people read now, or null (ADR 0283 §5, §7). Read fresh before
 * the run starts and before each user-visible delivery (its reply, `say_now`, an answer to a consultation):
 * - it is held, or its owner is no active member (`standingRefusal`);
 * - its owner may not post in the run's conversation (`personCanPost`: a member, not blocked or being deleted, who
 *   holds `post` there and isn't denied in it, ADR 0134). The agents' DM of a consultation is no person's: there the
 *   consultation's own rules decide;
 * - more people read where its answer goes than when its context was read (`agent_runs.personal_audience`): a reader
 *   joined (or may join, by a role), or a broader chain joined the run. What it read for the narrower audience is not
 *   theirs, so it stops instead.
 * Null for any other agent.
 */
export async function personalPostRefusal(
  db: Executor,
  run: { orgId: string; agentId: string; channelId: string; id?: string },
): Promise<ForbiddenError | null> {
  const personal = await personalOwnerOf(db, run.orgId, run.agentId);
  if (!personal) return null;
  const { standingRefusal } = await import("../standing");
  const held = await standingRefusal(db, run.orgId, run.agentId);
  if (held) return held;
  const [here] = await db
    .select({ kind: schema.channels.kind, dmKey: schema.channels.dmKey })
    .from(schema.channels)
    .where(sql`${schema.channels.orgId} = ${run.orgId}::uuid and ${schema.channels.id} = ${run.channelId}::uuid`);
  if (!personal.owner || !here) return postsWhereCalledError();
  if (!isAgentOnlyDm(here) && !(await personCanPost(db, run.orgId, personal.owner, run.channelId))) {
    return postsWhereCalledError();
  }
  return run.id ? personalAudienceRefusal(db, { orgId: run.orgId, id: run.id }) : null;
}

/**
 * `audienceChangedError` when someone outside the audience its context was read for (`agent_runs.personal_audience`)
 * could read where the run's answer goes now: a member added, a role that lets them join, a broader chain joined.
 */
export async function personalAudienceRefusal(db: Executor, run: { orgId: string; id: string }) {
  const then = await storedAudience(db, run.orgId, run.id);
  if (!then) return null;
  const { anchorsOfRun } = await import("./consultation-audience");
  const now = await audienceOfAnchors(db, run.orgId, await anchorsOfRun(db, run.orgId, run.id));
  return audienceWidened(then, now) ? audienceChangedError() : null;
}

/**
 * Whether a run's deliveries are held to an audience (ADR 0283 §5, §13): a personal agent's, or any run that kept one
 * after taking in a personal agent's words (`absorbMessages`, ADR 0283 §13). Such a delivery takes the audience lock first in its
 * transaction (`lockAudience`), before any row lock, the one order every relay and delivery keeps.
 */
export async function deliveryHeld(db: Executor, run: { orgId: string; agentId: string; id?: string }) {
  if (await personalOwnerOf(db, run.orgId, run.agentId)) return true;
  return run.id ? (await storedAudience(db, run.orgId, run.id)) !== null : false;
}

/**
 * The refusal for a delivery about to be written in `tx` (ADR 0283 §5, §7): for a personal agent, `personalPostRefusal`;
 * for a run that kept an audience, whether more people could read there now. Takes the audience lock (re-entrant: the
 * caller took it first), so nobody is added where it goes between this check and the write in the same transaction.
 * Null at once for any other run.
 */
export async function personalDeliveryRefusal(
  tx: Executor,
  run: { orgId: string; agentId: string; channelId: string; id?: string },
) {
  const personal = await personalOwnerOf(tx, run.orgId, run.agentId);
  const kept = !personal && run.id ? await storedAudience(tx, run.orgId, run.id) : null;
  if (!personal && !kept) return null;
  await lockAudience(tx, run.orgId);
  if (personal) return personalPostRefusal(tx, run);
  return run.id ? personalAudienceRefusal(tx, { orgId: run.orgId, id: run.id }) : null;
}
