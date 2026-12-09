import { type Executor, rowsOf, sql } from "@agenteschat/db";

/**
 * Where words handed between agents came from (ADR 0283 §13): a conversation, and the message the asking chain started
 * from there (null: none, a routine reporting to a conversation). `unknown`: a hand-over with no sources recorded (made
 * before they were), which no external agent may read (fail closed).
 *
 * A run keeps the sources of everything it read as a property of its provenance (`Provenance.origins`, stored as
 * `agent_runs.absorbed_origins`, kept: ∪), absorbed on every path that hands it words, in the transaction that hands
 * them (`personal-agents/provenance.ts`; the database's `run_absorb`).
 */
export interface ConsultationOrigin {
  channelId?: string;
  messageId?: string | null;
  unknown?: true;
}

const keyOf = (o: ConsultationOrigin) => (o.unknown ? "unknown" : `${o.channelId ?? ""}/${o.messageId ?? ""}`);

/** The same origins once each, in a stable order. */
export function mergeOrigins(...lists: (readonly ConsultationOrigin[] | null | undefined)[]): ConsultationOrigin[] {
  const out = new Map<string, ConsultationOrigin>();
  for (const list of lists)
    for (const o of list ?? []) {
      const clean: ConsultationOrigin = o.unknown
        ? { unknown: true }
        : { channelId: o.channelId, messageId: o.messageId ?? null };
      out.set(keyOf(clean), clean);
    }
  return [...out.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

/**
 * Every source the words these runs produced may carry (`run_origins_of_run`: what each absorbed, and where it works
 * unless that is an agents' DM): what an answer, a report or a result carries to whoever reads it.
 */
export async function originsOfRuns(db: Executor, orgId: string, runIds: readonly (string | null | undefined)[]) {
  const ids = [...new Set(runIds.filter((id): id is string => !!id && /^[0-9a-f-]{36}$/i.test(id)))];
  if (ids.length === 0) return [];
  const rows = rowsOf<{ origins: ConsultationOrigin[] | null }>(
    await db.execute(sql`select run_origins_of_run(r) as origins from agent_runs r
      where r.org_id = ${orgId}::uuid and r.id = any(${`{${ids.join(",")}}`}::uuid[])`),
  );
  return mergeOrigins(...rows.map((r) => r.origins));
}

/**
 * The workspace's audience lock (ADR 0283 §5), phase 2's (`personal-agents/reach`): every write that settles what an
 * external agent was sent takes it first, then rows, the order personal agents' relays keep.
 */
export async function lockAudience(tx: Executor, orgId: string) {
  const { lockAudience: lock } = await import("./personal-agents/reach");
  await lock(tx, orgId);
}
