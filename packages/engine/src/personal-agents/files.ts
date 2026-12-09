import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { ForbiddenError } from "../errors";
import { maySql } from "../permissions";
import { deliveryHeld } from "./posting";
import { anchorReadersSql, lockAudience, storedAudience } from "./reach";

/*
 * A file is a delivery too (ADR 0283 §5, §13): what a personal agent saves, or a run that took in a personal agent's
 * words, becomes visible to whoever reads the file, as its reply would be to whoever reads the conversation. Before a
 * file is created, gets a new version or moves to the shared Drive, everyone who will read it must be in the audience
 * the run kept; checked under the audience lock in the transaction that writes it, so nobody is added meanwhile.
 */

/** Where a file is and who its sharing adds, as the check reads it. */
export interface FilePlace {
  channelId: string | null;
  mode: "conversation" | "people" | "everyone";
  userIds: readonly string[];
  roleIds: readonly string[];
}

/** A file a run held to an audience may not show to someone outside it. */
export const fileAudienceError = () =>
  new ForbiddenError(
    "This file would be seen by people outside who reads where you answer: keep it where you were asked",
    "personal_agent.file_audience",
  );

/**
 * Everyone of `orgId` who reads a file at `place` (ADR 0157, 0199): the whole workspace when shared with everyone;
 * else who reads (or may join) its conversation, who its sharing names by person or role, and administrators, who
 * see a file shared with some people and a Drive file of their workspace.
 */
async function fileReaders(db: Executor, orgId: string, place: FilePlace): Promise<string[]> {
  const org = sql`${orgId}::uuid`;
  const rows = rowsOf<{ user_id: string }>(
    await db.execute(sql`select distinct om.user_id from organization_members om
      where om.org_id = ${org} and (
        ${place.mode === "everyone" ? sql`true` : sql`false`}
        ${place.channelId ? sql`or om.user_id in (select user_id from ${anchorReadersSql(org, sql`${place.channelId}::uuid`)} fr)` : sql``}
        or om.user_id = any(${`{${place.userIds.join(",")}}`}::text[])
        or exists (select 1 from organization_member_roles fr_r where fr_r.org_id = ${org}
          and fr_r.user_id = om.user_id and fr_r.role_id = any(${`{${place.roleIds.join(",")}}`}::uuid[]))
        ${place.mode === "people" || !place.channelId ? sql`or ${maySql(org, sql`om.user_id`, "administrator")}` : sql``})`),
  );
  return rows.map((r) => r.user_id);
}

/**
 * Why a run may not write a file at `place` now (`fileAudienceError`), or null: null at once for any run that isn't
 * held to an audience (`deliveryHeld`). Takes the audience lock first: call it as the first statement of the
 * transaction that writes the file.
 */
export async function fileDeliveryRefusal(
  tx: Executor,
  actor: { agentId: string; runId?: string | null },
  orgId: string,
  place: FilePlace,
): Promise<ForbiddenError | null> {
  const run = { orgId, agentId: actor.agentId, ...(actor.runId ? { id: actor.runId } : {}) };
  if (!(await deliveryHeld(tx, run))) return null;
  await lockAudience(tx, orgId);
  const kept = actor.runId ? await storedAudience(tx, orgId, actor.runId) : null;
  if (!kept) return fileAudienceError();
  const allowed = new Set(kept);
  return (await fileReaders(tx, orgId, place)).every((id) => allowed.has(id)) ? null : fileAudienceError();
}
