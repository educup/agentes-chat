import { randomUUID } from "node:crypto";
import type { RateLimiter } from "@agenteschat/adapters";
import { type Database, type Executor, eq, schema, sql } from "@agenteschat/db";
import { sha256 } from "../crypto";
import { emailLocale, queueEmail } from "../email";
import { addressHeld } from "../email-change";
import { CODE_EMAILS, CODE_TTL_MS, codeVerdict, codeWaitMs, newCode } from "../email-codes";
import { countUsers, type SignupPolicy, signupOpenToAll } from "../organizations";

/**
 * The emailed code that proves a new address from the outside chat surface (ADR 0187 §11), with the rules of every
 * emailed code (`email-codes.ts`): six digits, 10 minutes, 5 tries, 60 s before another. It signs nobody in: it proves
 * the address once, for the account `confirmSignUp` makes.
 *
 * One waits per sender and address, so only the sender who asked can type it. The row holds hashes alone: the second
 * call brings the address again.
 */

const { verifications } = schema;

const codeId = (externalId: string, email: string) => `surface-code:${sha256(JSON.stringify([externalId, email]))}`;
const codeHash = (id: string, code: string) => sha256(`${id}:${code}`);
const lockCode = (tx: Executor, id: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${id}))`);

/**
 * Whether `email` may get an account from the surface: sign-up is open to anyone and nobody's address change holds it.
 * Never by invitation, which is proven on its own page, and never the server's first account, whose maker owns the
 * installation.
 */
export async function surfaceSignUpOpen(db: Database, email: string, policy: SignupPolicy): Promise<boolean> {
  return (await signupOpenToAll(db, policy)) && (await countUsers(db)) > 0 && !(await addressHeld(db, email));
}

/**
 * Emails `email` a code for `externalId`, unless one just went. `emails` counts the address's mailbox's day, given
 * back when nothing is sent. Whether one went is for the caller alone, never for the answer.
 */
export async function sendSignUpCode(
  deps: { db: Database; rateLimiter: RateLimiter; publicUrl: string },
  input: {
    externalId: string;
    email: string;
    surface: string;
    display: string;
    locale: string | null;
    /** The address has an account, with no workspace: the email says the code links it. */
    account?: boolean;
  },
  emails: { key: string; limit: number; windowMs: number },
  now: Date,
): Promise<boolean> {
  const id = codeId(input.externalId, input.email);
  // Counted before the transaction: the Postgres limiter takes a pooled connection of its own, and taking it while
  // the transaction holds one can deadlock a full pool.
  const { key, ...rule } = emails;
  if (!(await deps.rateLimiter.consume(key, rule)).allowed) return false;
  const sent = await deps.db.transaction(async (tx) => {
    await lockCode(tx, id);
    const [waiting] = await tx
      .select({ sentAt: verifications.createdAt })
      .from(verifications)
      .where(eq(verifications.identifier, id));
    if (codeWaitMs(waiting?.sentAt, now) > 0) return false;
    const code = newCode();
    await tx.delete(verifications).where(eq(verifications.identifier, id));
    await tx.insert(verifications).values({
      id: randomUUID(),
      identifier: id,
      value: `0:${codeHash(id, code)}`,
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      createdAt: now,
      updatedAt: now,
    });
    await queueEmail(tx, {
      orgId: null,
      key: `${CODE_EMAILS.surface_code}:${sha256(id)}:${now.getTime()}`,
      to: [input.email],
      template: {
        kind: "surface_code",
        locale: emailLocale(input.locale),
        surface: input.surface,
        display: input.display,
        code,
        url: deps.publicUrl,
        ...(input.account ? { account: true as const } : {}),
      },
      maxAttempts: 3,
      runAt: now,
    });
    return true;
  });
  if (!sent) await deps.rateLimiter.release(key);
  return sent;
}

/**
 * Spends the code this sender was emailed at `email`, under the caller's transaction: true once, for the right one. A
 * wrong one counts against it. Every refusal is the same false, so a code that was never sent reads like a wrong one.
 */
export async function spendSignUpCode(
  tx: Executor,
  input: { externalId: string; email: string; code: string },
  now = new Date(),
): Promise<boolean> {
  const id = codeId(input.externalId, input.email);
  await lockCode(tx, id);
  const [row] = await tx.select().from(verifications).where(eq(verifications.identifier, id));
  const [tries = "0", hash = null] = row?.value.split(":") ?? [];
  const verdict = codeVerdict(
    row && { hash, tries: Number(tries), expiresAt: row.expiresAt },
    codeHash(id, input.code),
    now,
  );
  if (verdict === "right") await tx.delete(verifications).where(eq(verifications.identifier, id));
  if (verdict === "miss") {
    await tx
      .update(verifications)
      .set({ value: `${Number(tries) + 1}:${hash}`, updatedAt: now })
      .where(eq(verifications.identifier, id));
  }
  return verdict === "right";
}
