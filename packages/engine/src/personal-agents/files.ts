import { type Executor, rowsOf, type SQL, sql } from "@agenteschat/db";
import { ForbiddenError } from "../errors";
import { maySql } from "../permissions";
import { fileHasHeldProducer, fileProducersSql } from "./admit";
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

/** A file's place as SQL expressions: a row's columns (`personal_file_readers`) or parameters (`fileReaders`). */
export interface FilePlaceSql {
  channelId: SQL;
  share: SQL;
  userIds: SQL;
  roleIds: SQL;
}

/**
 * Everyone of `org` who reads a file at `a` (ADR 0157, 0199), as a subquery of `user_id`: the whole workspace when
 * shared with everyone; else who reads (or may join) its conversation, who its sharing names by person or role, and
 * administrators, who see a file shared with some people and a Drive file of their workspace. The database's
 * `personal_file_readers` is this, rendered (`personal-audience-sql.test.ts` keeps them the same).
 */
export const fileReadersSql = (org: SQL, a: FilePlaceSql): SQL => sql`(select om.user_id from organization_members om
  where om.org_id = ${org} and (${a.share} = 'everyone'
    or (${a.channelId} is not null and om.user_id in (select user_id from ${anchorReadersSql(org, a.channelId)} fr))
    or (${a.share} = 'people' and om.user_id = any(${a.userIds}))
    or (${a.share} = 'people' and exists (select 1 from organization_member_roles fr_r where fr_r.org_id = ${org}
      and fr_r.user_id = om.user_id and fr_r.role_id = any(${a.roleIds})))
    or ((${a.share} = 'people' or ${a.channelId} is null) and ${maySql(org, sql`om.user_id`, "administrator")})))`;

/** Everyone of `orgId` who reads a file at `place` (`fileReadersSql`). */
async function fileReaders(db: Executor, orgId: string, place: FilePlace): Promise<string[]> {
  const rows = rowsOf<{ user_id: string }>(
    await db.execute(
      sql`select distinct fx.user_id from ${fileReadersSql(sql`${orgId}::uuid`, {
        channelId: sql`${place.channelId}::uuid`,
        share: sql`${place.mode}::text`,
        userIds: sql`${`{${place.userIds.join(",")}}`}::text[]`,
        roleIds: sql`${`{${place.roleIds.join(",")}}`}::uuid[]`,
      })} fx`,
    ),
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
  if (!(await fileHeldBy(tx, actor, orgId))) return null;
  await lockAudience(tx, orgId);
  const kept = actor.runId ? await storedAudience(tx, orgId, actor.runId) : null;
  if (!kept) return fileAudienceError();
  const allowed = new Set(kept);
  if (!(await fileReaders(tx, orgId, place)).every((id) => allowed.has(id))) return fileAudienceError();
  return null;
}

/** Whether what this actor writes is held to an audience (`deliveryHeld`): a personal agent's run, or a held one. */
export const fileHeldBy = (db: Executor, actor: { agentId: string; runId?: string | null }, orgId: string) =>
  deliveryHeld(db, { orgId, agentId: actor.agentId, ...(actor.runId ? { id: actor.runId } : {}) });

/**
 * The refusal for a held run writing into file `artifactId` in `tx` (a new version, a live document's change): the
 * audience lock first, then the file's row as it is now (locked), whose place and sharing are what the check reads,
 * so a share or a move that commits meanwhile is either seen or waits. Null at once for any run not held.
 */
export async function heldFileWriteRefusal(
  tx: Executor,
  actor: { agentId: string; runId?: string | null },
  orgId: string,
  artifactId: string,
): Promise<ForbiddenError | null> {
  if (!(await fileHeldBy(tx, actor, orgId))) return null;
  await lockAudience(tx, orgId);
  const [now] = rowsOf<{
    channel_id: string | null;
    share: FilePlace["mode"];
    share_user_ids: string[];
    share_role_ids: string[];
  }>(
    await tx.execute(sql`select channel_id, share, share_user_ids, share_role_ids from artifacts
      where org_id = ${orgId}::uuid and id = ${artifactId}::uuid for update`),
  );
  if (!now) return fileAudienceError();
  const people = now.share === "people";
  return fileDeliveryRefusal(tx, actor, orgId, {
    channelId: now.channel_id,
    mode: now.share,
    userIds: people ? now.share_user_ids : [],
    roleIds: people ? now.share_role_ids : [],
  });
}

/**
 * Before a Drive file's bytes or text go to a computer or a phone (`review_media`, `import_file`, `phone_install`): a
 * file a held run wrote into (ADR 0283 §13) is refused, whoever reads it, since a computer's workspace keeps no audience
 * and what is extracted there (frames, sound, copies) is read by whoever uses that computer. After the reader's own
 * access check, so it tells nothing about a file the reader can't open.
 */
export async function refuseHeldFileOnComputer(db: Executor, artifactId: string) {
  if (await fileHasHeldProducer(db, artifactId)) throw fileAudienceError();
}

/** A file's place as `fileReadersSql` reads it, as it is now (null when the file isn't of `orgId`). */
export async function placeOfFile(db: Executor, orgId: string, artifactId: string): Promise<FilePlace | null> {
  const [now] = rowsOf<{
    channel_id: string | null;
    share: FilePlace["mode"];
    share_user_ids: string[];
    share_role_ids: string[];
  }>(
    await db.execute(sql`select channel_id, share, share_user_ids, share_role_ids from artifacts
      where org_id = ${orgId}::uuid and id = ${artifactId}::uuid`),
  );
  if (!now) return null;
  const people = now.share === "people";
  return {
    channelId: now.channel_id,
    mode: now.share,
    userIds: people ? now.share_user_ids : [],
    roleIds: people ? now.share_role_ids : [],
  };
}

/**
 * Why what reached runs `carried` produced may not go to a file at `place` (R2, ADR 0283 §13, fifteenth round): a copy,
 * a picture or a font brought from a file they wrote into is theirs too, so everyone who will read it there must be in
 * each one's audience (none kept: no one). Null when nothing is carried or all fit. Call it before anything is stored,
 * and again in the transaction that writes, after the audience lock (`lockAudience`).
 */
export async function carriedRefusal(
  db: Executor,
  orgId: string,
  carried: readonly string[],
  place: FilePlace,
): Promise<ForbiddenError | null> {
  if (carried.length === 0) return null;
  const readers = fileReadersSql(sql`${orgId}::uuid`, {
    channelId: sql`${place.channelId}::uuid`,
    share: sql`${place.mode}::text`,
    userIds: sql`${`{${place.userIds.join(",")}}`}::text[]`,
    roleIds: sql`${`{${place.roleIds.join(",")}}`}::uuid[]`,
  });
  const [row] = rowsOf<{ out: boolean | string }>(
    await db.execute(sql`select exists (select 1 from agent_runs cr where cr.id = any(${`{${carried.join(",")}}`}::uuid[])
      and exists (select 1 from ${readers} cx where not (cx.user_id = any(coalesce(cr.personal_audience, '{}'::text[]))))
    ) as out`),
  );
  return row?.out === true || row?.out === "t" ? fileAudienceError() : null;
}

/**
 * Keeps on live file `artifactId` the reached runs a copy or a brought picture carried (R2): its producers from now on
 * (`live_docs.folded_run_ids`, read by `fileProducersSql`), so its readers stay within their audiences. In the
 * transaction that writes the copy or the picture.
 */
export async function carryProducers(tx: Executor, artifactId: string, carried: readonly string[]) {
  if (carried.length === 0) return;
  await tx.execute(sql`update live_docs set folded_run_ids = array(select distinct x from unnest(folded_run_ids
      || ${`{${carried.join(",")}}`}::uuid[]) x)
    where artifact_id = ${artifactId}::uuid`);
}

/**
 * Whether run `runId` has reached something private, read under a share lock on its row (ADR 0283 §13, seventeenth
 * round, R6): the change that marks it reached updates that row, so it waits for the transaction this is called in, and
 * a write this guards can't interleave with it. False for no run or a workspace agent's (never reached).
 */
export async function runReachedLocked(tx: Executor, orgId: string, runId: string | null | undefined) {
  if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) return false;
  const [row] = rowsOf<{ reached: boolean | string }>(
    await tx.execute(sql`select personal_reached as reached from agent_runs
      where org_id = ${orgId}::uuid and id = ${runId}::uuid for share`),
  );
  return row?.reached === true || row?.reached === "t";
}

/** What a run is told when a file changed between its read and its send (twentieth round, files L2). */
export const FILE_CHANGED_REFUSAL =
  "That file changed since you read it, so nothing was sent: read it again, then send it.";

/**
 * Sends files a run read out of the server (a vendor's upload, an upload address, a connected app's file) inside one
 * dispatch guard (ADR 0283 R3/R6, twentieth round): under the files', their producers' and the run's share locks, held
 * through `send` until its answer's headers, each file is still at the version read (else `changed`) and held by no
 * reached run, and the run reached nothing since (else `held`). Nothing marks a run reached or holds a file while
 * the request is out. No run: sent as is.
 */
export async function sendFilesGuarded<T>(
  db: import("@agenteschat/db").Database,
  at: { orgId: string; runId?: string | null },
  files: ReadonlyMap<string, number>,
  send: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; why: "held" | "changed" }> {
  if (!at.runId || files.size === 0) return { ok: true, value: await send() };
  class Refused extends Error {
    constructor(readonly why: "held" | "changed") {
      super(why);
    }
  }
  try {
    const value = await db.transaction(async (tx) => {
      for (const [artifactId, version] of files) {
        if (await fileHeldLocked(tx, artifactId)) throw new Refused("held");
        const [file] = rowsOf<{ version: number | string }>(
          await tx.execute(sql`select current_version as version from artifacts where id = ${artifactId}::uuid`),
        );
        if (Number(file?.version) !== version) throw new Refused("changed");
      }
      if (await runReachedLocked(tx, at.orgId, at.runId)) throw new Refused("held");
      return send();
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, why: error.why };
    throw error;
  }
}

/**
 * Whether file `artifactId` is held now (a reached run produced it), decided under locks that serialize it with what
 * could make it held (R6): its row (a held run's version, live change or picture takes it first, `heldFileWriteRefusal`)
 * and its producers' rows (the change that marks a run reached updates its row). Call it in the transaction that writes
 * what the answer guards, right before the write.
 */
export async function fileHeldLocked(tx: Executor, artifactId: string) {
  await tx.execute(sql`select 1 from artifacts where id = ${artifactId}::uuid for share`);
  await tx.execute(sql`select 1 from agent_runs where id in ${fileProducersSql(sql`${artifactId}::uuid`)} for share`);
  return fileHasHeldProducer(tx, artifactId);
}
