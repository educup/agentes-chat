import { type Executor, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { ForbiddenError } from "../errors";
import { personCanPost } from "../routine-state";
import { personalOwnerOf } from "./reach";

/** A personal agent posting where its owner can't (ADR 0283 §7). */
export const postsWhereCalledError = () =>
  new ForbiddenError(
    "A personal agent posts only where its owner called it and may post",
    "personal_agent.posts_where_called",
  );

/**
 * Why a personal agent's run may not post in its conversation now, or null (ADR 0283 §7): only where its owner may post
 * (`personCanPost`: a member who holds `post` there and isn't denied in it, ADR 0134). Its runs start only where its
 * owner called it or in its DM with them (`insertMessageWithRuns`), so the conversation is where it was called; the
 * agents' DM of a consultation is no person's and is left to the consultation's own rules (§13). Null for any other
 * agent. Read fresh before the run starts and before each reply is posted, so a channel its owner left meanwhile gets
 * nothing.
 */
export async function personalPostRefusal(
  db: Executor,
  run: { orgId: string; agentId: string; channelId: string },
): Promise<ForbiddenError | null> {
  const personal = await personalOwnerOf(db, run.orgId, run.agentId);
  if (!personal) return null;
  const [here] = await db
    .select({ kind: schema.channels.kind, dmKey: schema.channels.dmKey })
    .from(schema.channels)
    .where(sql`${schema.channels.orgId} = ${run.orgId}::uuid and ${schema.channels.id} = ${run.channelId}::uuid`);
  if (here && isAgentOnlyDm(here)) return null;
  if (!personal.owner || !here) return postsWhereCalledError();
  return (await personCanPost(db, run.orgId, personal.owner, run.channelId)) ? null : postsWhereCalledError();
}
