import { and, type Executor, eq, schema, sql } from "@agenteschat/db";

const { agentRuns, messages } = schema;

/**
 * Where words handed between agents came from (ADR 0283 §13): a conversation, and the message the asking chain started
 * from there (null: none, a routine reporting to a conversation). `unknown`: a hand-over with no sources recorded (made
 * before they were), which no external agent may read (fail closed).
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
 * A message handed to a run (`startOrJoinRun`: a run made for it, or one at work that takes it): when it is a question
 * or note another agent's run sent (`meta.consultation`), its sources join the run's own set (`absorbed_origins`), in
 * the caller's transaction, the one that hands it over. A coalesced note joining a run already at work adds its sources
 * as much as the note that started it. A note without sources adds `unknown`.
 */
export async function absorbOrigins(
  tx: Executor,
  message: { id: string; orgId: string; authorAgentId: string | null },
  runId: string,
) {
  if (!message.authorAgentId) return;
  const [found] = await tx
    .select({ meta: messages.meta })
    .from(messages)
    .where(and(eq(messages.orgId, message.orgId), eq(messages.id, message.id)));
  const consultation = (found?.meta as { consultation?: { origins?: unknown } } | undefined)?.consultation;
  if (!consultation) return;
  const origins = Array.isArray(consultation.origins)
    ? (consultation.origins as ConsultationOrigin[])
    : [{ unknown: true as const }];
  const [run] = await tx
    .select({ absorbed: agentRuns.absorbedOrigins })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .for("update");
  if (!run) return;
  const merged = mergeOrigins(run.absorbed, origins);
  await tx
    .update(agentRuns)
    .set({ absorbedOrigins: sql`${JSON.stringify(merged)}::jsonb` })
    .where(eq(agentRuns.id, runId));
}

/**
 * The workspace's audience lock (ADR 0283 §5): the same key personal agents' reach takes first when it relays their
 * words (`lockAudience`), taken here first too by every write that settles what an external agent was sent, so one order
 * holds for both: the audience lock, then rows. Until the transaction ends.
 */
export async function lockAudience(tx: Executor, orgId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`audience:${orgId}`}, 0))`);
}
