import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { admitFiles, fileHeldFromSql, filesAdmissible } from "./admit";

/*
 * Files a message names in its meta (ADR 0283 §13, sixteenth round, H3): its attachments (`meta.artifacts`, with the
 * titles written when it was posted) and what it points at in its conversation's file (`meta.liveRef`, the file's title
 * and the person's selection). A run reads them only as it reads the files themselves: a reference to a file it may not
 * read leaves the message, and the ones that stay are admitted (absorbed and marked) for exactly the messages returned.
 */

type WithMeta = { meta: Record<string, unknown> | null };

const UUID = /^[0-9a-f-]{36}$/i;

/** The ids of the files `meta` names: its attachments and its live reference. */
export function fileRefsOf(meta: Record<string, unknown> | null | undefined): string[] {
  const out: string[] = [];
  const files = meta?.artifacts;
  if (Array.isArray(files)) {
    for (const f of files) {
      const id = (f as { id?: unknown } | null)?.id;
      if (typeof id === "string" && UUID.test(id)) out.push(id);
    }
  }
  const ref = meta?.liveRef as { artifactId?: unknown } | undefined;
  if (ref && typeof ref.artifactId === "string" && UUID.test(ref.artifactId)) out.push(ref.artifactId);
  return out;
}

/** `meta` with only the file references `keep` holds. */
function keptMeta(meta: Record<string, unknown>, keep: ReadonlySet<string>): Record<string, unknown> {
  const out = { ...meta };
  if (Array.isArray(meta.artifacts)) {
    out.artifacts = meta.artifacts.filter((f) => {
      const id = (f as { id?: unknown } | null)?.id;
      return typeof id !== "string" || keep.has(id);
    });
  }
  const ref = meta.liveRef as { artifactId?: unknown } | undefined;
  if (ref && typeof ref.artifactId === "string" && !keep.has(ref.artifactId)) delete out.liveRef;
  return out;
}

/**
 * `rows` as run `readerRunId` reads them (R1, R5): each message's file references kept only where the run may read the
 * file (`filesAdmissible`), and the files that stay admitted for the run once, after the filtering. `readerRunId` null:
 * a reader that keeps no audience, which keeps no reference to a held file. Call it on the messages about to be rendered.
 */
export async function withAdmittedFileRefs<T extends WithMeta>(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  rows: readonly T[],
): Promise<T[]> {
  const ids = [...new Set(rows.flatMap((m) => fileRefsOf(m.meta)))];
  if (ids.length === 0) return [...rows];
  const fits = await filesAdmissible(db, orgId, readerRunId, ids);
  const kept = rows.map((m) => {
    const refs = fileRefsOf(m.meta);
    return refs.every((id) => fits.has(id)) || !m.meta ? m : { ...m, meta: keptMeta(m.meta, fits) };
  });
  const shown = [...new Set(kept.flatMap((m) => fileRefsOf(m.meta)))];
  if (readerRunId && shown.length > 0) await admitFiles(db, orgId, readerRunId, shown);
  return kept;
}

/**
 * Of `ids`, the files `viewer` may not see (sixteenth round, M1): one a reached run wrote into whose audience leaves
 * them out (`fileHeldFromSql`); `viewer` null, every such file. For projections of stored references (attachments,
 * task activity) rendered for a person, by the viewer at the time they read them.
 */
export async function heldFileIdsFor(
  db: Executor,
  ids: readonly string[],
  viewer: string | null,
): Promise<Set<string>> {
  const wanted = [...new Set(ids)].filter((id) => UUID.test(id));
  if (wanted.length === 0) return new Set();
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select f.id from unnest(${`{${wanted.join(",")}}`}::uuid[]) f(id)
      where ${fileHeldFromSql(sql`f.id`, viewer ? [viewer] : null)}`),
  );
  return new Set(rows.map((r) => r.id));
}
