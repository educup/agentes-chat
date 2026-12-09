import { type Executor, rowsOf, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { ForbiddenError } from "../errors";
import { personCanPost } from "../routine-state";
import { audienceOfAnchors, audienceWidened, personalOwnerOf } from "./reach";

/** A personal agent posting where its owner can't (ADR 0283 §7). */
export const postsWhereCalledError = () =>
  new ForbiddenError(
    "A personal agent posts only where its owner called it and may post",
    "personal_agent.posts_where_called",
  );

/** A personal agent's answer when more people read where it goes than when it read its context (ADR 0283 §5). */
export const audienceChangedError = () =>
  new ForbiddenError("Who reads here changed while it worked: ask it again", "personal_agent.audience_changed");

/**
 * Why a personal agent's run may not deliver anything people read now, or null (ADR 0283 §5, §7). Read fresh before
 * the run starts and before each user-visible delivery (its reply, `say_now`, an answer to a consultation):
 * - it is held, or its owner is no active member (`standingRefusal`);
 * - its owner may not post in the run's conversation (`personCanPost`: a member, not blocked or being deleted, who
 *   holds `post` there and isn't denied in it, ADR 0134). The agents' DM of a consultation is no person's: there the
 *   consultation's own rules decide;
 * - more people read where its answer goes than when its context was read (`Transcript.personalAudience`): a reader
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

/** The audience a run's context was read for (`Transcript.personalAudience`), or null before it was read. */
async function audienceThen(db: Executor, orgId: string, runId: string): Promise<string[] | null> {
  const [row] = rowsOf<{ audience: unknown }>(
    await db.execute(sql`select r.transcript -> 'personalAudience' as audience from ${schema.agentRuns} r
      where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`),
  );
  return Array.isArray(row?.audience) ? row.audience.filter((v): v is string => typeof v === "string") : null;
}

/** `audienceChangedError` when more people read where the run's answer goes than when it read its context. */
export async function personalAudienceRefusal(db: Executor, run: { orgId: string; id: string }) {
  const then = await audienceThen(db, run.orgId, run.id);
  if (!then) return null;
  const { anchorsOfRun } = await import("./consultation-audience");
  const now = await audienceOfAnchors(db, run.orgId, await anchorsOfRun(db, run.orgId, run.id));
  return audienceWidened(then, now) ? audienceChangedError() : null;
}
