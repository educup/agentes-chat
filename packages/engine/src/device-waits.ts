import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, schema, sql } from "@agenteschat/db";
import { getAgentCached } from "./agents";
import { managesAgent, ownsAgent } from "./audience";
import { type DeviceTarget, firstNames, targetMachineId, targetName, targetRule } from "./device-resolve";
import type { MachinePhoneRow } from "./devices";
import { ForbiddenError, NotFoundError } from "./errors";
import { publishChannelEvent, publishMessageCreated } from "./events";
import { insertMessage, messageView } from "./messages";
import { notify, resolveNotifications } from "./notifications";
import { can, getMembership } from "./organizations";
import { enqueue } from "./outbox";
import { setCardState } from "./personal-agents/card-state";
import { ownCardMeta } from "./personal-agents/held-text";
import { heldReached, lockAudience } from "./personal-agents/reach";
import { resumeRunWithResult, type StoredTranscript } from "./run-resume";
import { replyThreadOf } from "./runs";
import type { ToolContext, ToolOutput } from "./tools/types";

const { agentRuns, codeSessions, machines, messages } = schema;

/**
 * "I'll start when it's back" (bring your own devices): `wait_for_device` parks the run on a pending call whose wait
 * id names the device (`device:<host>:<phone or ->:<uuid>`), so the usual pause, resume and steering apply: a person's
 * message moves it on (`holdsMessages`, `onMessageWhileWaiting`), the host coming online or its phones report wakes it
 * (`deviceWaitHooks`), and a job gives up after `DEVICE_WAIT_MS`. A card in the thread (`meta.deviceWait`) says why,
 * with Try now, Use another device and Stop waiting; `device_wait.updated` tells the apps when it ends.
 */

/** How long a run waits for a device before it gives up and says so. */
export const DEVICE_WAIT_MS = 24 * 3600_000;

/** The job that ends a wait still open at its `until`. */
export const DEVICE_WAIT_EXPIRED_JOB = "device.wait_expired";

const PREFIX = "device:";

export const isDeviceWaitId = (id: string | null | undefined) => typeof id === "string" && id.startsWith(PREFIX);

export const newDeviceWaitId = (machineId: string, phoneId: string | null) =>
  `${PREFIX}${machineId}:${phoneId ?? "-"}:${Bun.randomUUIDv7()}`;

export function parseDeviceWaitId(id: string): { machineId: string; phoneId: string | null } | null {
  if (!isDeviceWaitId(id)) return null;
  const [machineId, phone] = id.slice(PREFIX.length).split(":");
  if (!machineId || !phone) return null;
  return { machineId, phoneId: phone === "-" ? null : phone };
}

/**
 * Why a run waits: its computer or the phone's host is `offline`; the phone isn't seen (`missing`), is held by another
 * agent (`busy`), needs its person (`needs_you`, `detail` the phone's reason code) or is getting ready (`preparing`);
 * or its owner was asked to let the requester use it (`asked`).
 */
export type DeviceWaitReason = "offline" | "missing" | "busy" | "needs_you" | "preparing" | "asked";

/**
 * How a wait ended: the device is `back`, a person pressed Try now (`retried`) or Stop waiting (`stopped`), wrote in
 * the thread (`moved_on`), its owner answered (`allowed`, `denied`), or a day went by (`gave_up`).
 */
export type DeviceWaitState =
  | "waiting"
  | "back"
  | "retried"
  | "stopped"
  | "moved_on"
  | "allowed"
  | "denied"
  | "gave_up"
  /** The device left with its owner (they left the workspace). */
  | "left";

/** `meta.deviceWait` on the card message: what the web and phone apps render. */
export interface DeviceWaitCard {
  runId: string;
  waitId: string;
  agentId: string;
  /** Whom the agent works for (they, the agent's owner and admins may press its buttons). */
  requesterUserId: string | null;
  device: {
    kind: "computer" | "phone";
    id: string;
    name: string;
    platform: "android" | "ios" | null;
    /** The computer it waits for, or the phone's host. */
    hostId: string | null;
    hostName: string | null;
    ownerUserId: string | null;
  };
  /** `device.name` and `device.hostName` again, flat, as the phone app reads them. */
  deviceName: string;
  hostName: string | null;
  reason: DeviceWaitReason;
  /** With `needs_you` or `preparing`: the phone's reason code (`PhoneReason`: `locked`, `unauthorized`…). */
  detail: string | null;
  lastSeenAt: string | null;
  /** With `busy`: who holds the phone. */
  holder: { agentId: string | null; userId: string | null; label: string | null; since: string } | null;
  /** The agent's own words, if it gave any. */
  note: string | null;
  since: string;
  until: string;
  state: DeviceWaitState;
  endedAt?: string;
}

export interface DeviceWaitDeps {
  db: Database;
  pubsub?: PubSub;
  now?: () => Date;
}

/**
 * Parks the run on a device: its card in the thread, the owner told when someone else's agent waits on their device,
 * the give-up job queued. The tool answers with `data.pause` (the executor holds the call) and the card.
 */
export async function startDeviceWait(
  deps: DeviceWaitDeps,
  ctx: ToolContext,
  input: {
    target: DeviceTarget;
    reason: DeviceWaitReason;
    detail?: string | null;
    holder?: DeviceWaitCard["holder"];
    requester: string | null;
    note?: string;
    /** What the tool answers the model now. */
    content: string;
    /** The card's words in the language of whom the agent works for (the apps say them again from the fields). */
    body: string;
  },
): Promise<ToolOutput> {
  const now = deps.now?.() ?? new Date();
  const { target } = input;
  const machineId = targetMachineId(target) ?? "";
  const phoneId = target.kind === "phone" ? target.phone.id : null;
  const host = target.kind === "computer" ? target.computer : target.host;
  const owner = targetRule(target).ownerUserId;
  const waitId = newDeviceWaitId(machineId, phoneId);
  const card: DeviceWaitCard = {
    runId: ctx.runId,
    waitId,
    agentId: ctx.agentId,
    requesterUserId: input.requester,
    device: {
      kind: target.kind,
      id: target.kind === "computer" ? target.computer.id : target.phone.id,
      name: targetName(target),
      platform: target.kind === "phone" ? target.phone.platform : null,
      hostId: host?.id ?? null,
      hostName: host?.name ?? null,
      ownerUserId: owner,
    },
    deviceName: targetName(target),
    hostName: host?.name ?? null,
    reason: input.reason,
    detail: input.detail ?? null,
    lastSeenAt:
      (target.kind === "phone" ? (target.phone.lastSeenAt ?? host?.lastSeenAt) : host?.lastSeenAt)?.toISOString() ??
      null,
    holder: input.holder ?? null,
    note: input.note?.trim() || null,
    since: now.toISOString(),
    until: new Date(now.getTime() + DEVICE_WAIT_MS).toISOString(),
    state: "waiting",
  };
  const threadId = replyThreadOf(ctx);
  // The card names the device, its host and who holds it, for the run (ADR 0283, sixteenth round): it carries the run's
  // audience, so it is gated where it is posted like any of the run's messages.
  // Only a run that reached something private holds it (R4, twenty-second round): an unreached run's card is any
  // card. Its id is the wait's own, found again by it whatever of its meta is held out of band (`cardOf`).
  const audience = ctx.runId ? await heldReached(ctx.db, ctx.orgId, ctx.runId) : null;
  const message = await insertMessage(ctx.db, {
    id: cardIdOf(waitId) ?? undefined,
    orgId: ctx.orgId,
    channelId: ctx.channelId,
    threadId,
    author: { type: "agent", agentId: ctx.agentId, runId: null, hop: 0, stretchId: null },
    body: input.body,
    // The run whose note it carries (R19, forty-third round): who reads the card carries that run's reach.
    meta: { deviceWait: card, ...(ctx.runId ? { producerRunIds: [ctx.runId] } : {}) },
    ...(audience ? { audience } : {}),
  });
  if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(message)).catch(() => undefined);
  // Asked for it already: the access request is what the owner reads. A held run tells no one outside its audience.
  const held = ctx.runId ? await heldReached(ctx.db, ctx.orgId, ctx.runId) : null;
  if (owner && owner !== input.requester && input.reason !== "asked" && (!held || held.includes(owner))) {
    const names = input.requester ? await firstNames(ctx.db, [input.requester]) : new Map<string, string>();
    await notify(deps, {
      orgId: ctx.orgId,
      userIds: [owner],
      kind: "device.waiting",
      groupKey: `device-waiting:${waitId}`,
      actor: { type: "agent", id: ctx.agentId },
      source: {
        channelId: ctx.channelId,
        ...(threadId ? { threadId } : {}),
        messageId: message.id,
        machineId,
        ...(phoneId ? { phoneId } : {}),
        ...(input.requester ? { userId: input.requester } : {}),
        runId: ctx.runId,
        label: card.device.name,
      },
      latest: { ...(input.requester ? { title: names.get(input.requester) } : {}) },
    }).catch(() => undefined);
  }
  await enqueue(ctx.db, {
    orgId: ctx.orgId,
    kind: DEVICE_WAIT_EXPIRED_JOB,
    payload: { runId: ctx.runId, waitId },
    dedupeKey: `${DEVICE_WAIT_EXPIRED_JOB}:${waitId}`,
    runAt: new Date(card.until),
  });
  return {
    content: input.content,
    data: { pause: { kind: "device", id: waitId }, deviceWait: card },
  };
}

/** A waiting run's open device waits, with the device each names. */
interface OpenWait {
  run: { id: string; orgId: string; channelId: string; agentId: string };
  waitId: string;
  machineId: string;
  phoneId: string | null;
}

/** Runs waiting on a device of this host (or on this run, or in this conversation), from their pending calls. */
export async function openDeviceWaits(
  db: Executor,
  orgId: string,
  filter: { machineId?: string; runId?: string; channelId?: string },
): Promise<OpenWait[]> {
  const like = `${PREFIX}${filter.machineId ?? ""}%`;
  const rows = await db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      channelId: agentRuns.channelId,
      agentId: agentRuns.agentId,
      transcript: agentRuns.transcript,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.status, "waiting_input"),
        filter.runId ? eq(agentRuns.id, filter.runId) : undefined,
        filter.channelId ? eq(agentRuns.channelId, filter.channelId) : undefined,
        sql`exists (select 1 from jsonb_array_elements(coalesce(${agentRuns.transcript}->'pending'->'calls', '[]'::jsonb)) c
          where c->>'waitId' like ${like} and c->'result' is null)`,
      ),
    )
    .limit(200);
  const out: OpenWait[] = [];
  for (const r of rows) {
    const calls = (r.transcript as StoredTranscript | null)?.pending?.calls ?? [];
    for (const c of calls) {
      const named = c.waitId && !c.result ? parseDeviceWaitId(c.waitId) : null;
      if (!named || (filter.machineId && named.machineId !== filter.machineId)) continue;
      out.push({ run: r, waitId: c.waitId as string, ...named });
    }
  }
  return out;
}

/** The card message's id a wait keeps (its id's own uuid, `newDeviceWaitId`): the card is found by it. */
const cardIdOf = (waitId: string) => {
  const last = waitId.split(":").at(-1) ?? "";
  return /^[0-9a-f-]{36}$/i.test(last) ? last : null;
};

/**
 * The card message of a wait (twenty-second round): by the id the wait keeps, else (a card written before) by its
 * meta; a card held to its run's audience read from out of band (`ownCardMeta`).
 */
async function cardOf(db: Executor, run: OpenWait["run"], waitId: string) {
  const id = cardIdOf(waitId);
  const [m] = await db
    .select({ id: messages.id, threadId: messages.threadId, meta: messages.meta, audience: messages.audience })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        eq(messages.authorAgentId, run.agentId),
        sql`(${messages.id} = ${id}::uuid or ${messages.meta}->'deviceWait'->>'waitId' = ${waitId})`,
      ),
    )
    .limit(1);
  if (!m) return null;
  // A held card's row keeps only its allowlisted state (thirty-fifth round, R16): the card is its held words.
  const card = ((m.audience ? await ownCardMeta(db, run.orgId, m.id, "deviceWait") : undefined) ??
    m.meta?.deviceWait) as DeviceWaitCard | undefined;
  return card ? { id: m.id, threadId: m.threadId, card, held: m.audience !== null } : null;
}

/**
 * The card stops looking live, as one write with what ends it (thirty-fifth round, R16): its state set through
 * `setCardState`, which a held card's conversation outgrowing never refuses. Null: no card waiting.
 */
async function endCardState(db: Executor, run: OpenWait["run"], waitId: string, state: DeviceWaitState, now: Date) {
  const found = await cardOf(db, run, waitId);
  if (found?.card.state !== "waiting") return null;
  const card: DeviceWaitCard = { ...found.card, state, endedAt: now.toISOString() };
  await setCardState(
    db,
    { orgId: run.orgId, messageId: found.id },
    "deviceWait",
    card as unknown as Record<string, unknown>,
  );
  return { found, card };
}

/** After the card's state committed: the apps told (its readers only, `CARD_EVENTS`), the owner's notification done. */
async function endCard(
  deps: DeviceWaitDeps,
  run: OpenWait["run"],
  waitId: string,
  ended: { found: NonNullable<Awaited<ReturnType<typeof cardOf>>>; card: DeviceWaitCard },
) {
  const { found, card } = ended;
  // A held card's live frame says only how it ended: its device and words reach its readers with the message.
  await publishChannelEvent(deps.pubsub, {
    type: "device_wait.updated",
    channelId: run.channelId,
    threadId: found.threadId,
    messageId: found.id,
    deviceWait: (found.held ? { state: card.state, endedAt: card.endedAt } : card) as unknown as Record<
      string,
      unknown
    >,
  });
  await resolveNotifications(deps, run.orgId, { groupKey: `device-waiting:${waitId}` }).catch(() => 0);
}

/** The card stops looking live: its state, the apps told, the owner's notification done. */
async function finishCard(deps: DeviceWaitDeps, run: OpenWait["run"], waitId: string, state: DeviceWaitState) {
  const ended = await endCardState(deps.db, run, waitId, state, deps.now?.() ?? new Date());
  if (!ended) return (await cardOf(deps.db, run, waitId))?.card ?? null;
  await endCard(deps, run, waitId, ended);
  return ended.card;
}

/** Ends cards of waits the run no longer waits on (a person's message moved it on). */
export async function endDeviceWaitCards(
  deps: DeviceWaitDeps,
  run: OpenWait["run"],
  waitIds: string[],
  state: DeviceWaitState,
) {
  for (const waitId of waitIds.filter(isDeviceWaitId)) await finishCard(deps, run, waitId, state).catch(() => null);
}

/**
 * Ends one wait: the run reads `text` as the tool's result and goes on; its card says `state`. `back`: the device
 * itself is back, which ends no wait for its owner's answer (that one goes on when they answer).
 */
async function endWait(
  deps: DeviceWaitDeps,
  wait: OpenWait,
  state: DeviceWaitState,
  text: (card: DeviceWaitCard | null) => string,
) {
  const found = await cardOf(deps.db, wait.run, wait.waitId);
  if (state === "back" && found?.card.reason === "asked") return false;
  // The run's result and its card's state in one transaction (thirty-fifth round, R16): a card that can't take its
  // state no longer leaves a run resumed under a card still waiting. A held card's write takes the workspace's
  // audience lock (its gate), so it is taken first, before the run's row (R9, R13).
  const { resumed, ended } = await deps.db.transaction(async (tx) => {
    if (found?.held) await lockAudience(tx, wait.run.orgId);
    const resumed = await resumeRunWithResult(tx as unknown as Database, {
      runId: wait.run.id,
      waitId: wait.waitId,
      result: { content: text(found?.card ?? null) },
      waitingOnly: true,
    });
    const ended = await endCardState(tx, wait.run, wait.waitId, state, deps.now?.() ?? new Date());
    return { resumed, ended };
  });
  if (ended) await endCard(deps, wait.run, wait.waitId, ended);
  return resumed !== null;
}

const nameOf = (card: DeviceWaitCard | null) => card?.device.name ?? "The device";

/** The host is online: runs waiting for that computer itself go on. */
export async function resumeComputerWaits(deps: DeviceWaitDeps, machineId: string): Promise<string[]> {
  const [m] = await deps.db.select({ orgId: machines.orgId }).from(machines).where(eq(machines.id, machineId));
  if (!m) return [];
  const resumed: string[] = [];
  for (const w of await openDeviceWaits(deps.db, m.orgId, { machineId })) {
    if (w.phoneId) continue;
    const ok = await endWait(
      deps,
      w,
      "back",
      (card) => `${nameOf(card)} is back online. Check it again and carry on with the work.`,
    );
    if (ok) resumed.push(w.run.id);
  }
  return resumed;
}

/**
 * A host's phones changed: runs waiting on a phone now ready and free go on, and so does a run a person gave its phone
 * back to (it holds it again).
 */
export async function resumePhoneWaits(
  deps: DeviceWaitDeps,
  machine: { id: string; orgId: string },
  phones: Pick<MachinePhoneRow, "id" | "state" | "holder" | "machineId">[],
): Promise<string[]> {
  const ready = phones.filter((p) => p.state === "ready");
  if (ready.length === 0) return [];
  const resumed: string[] = [];
  for (const w of await openDeviceWaits(deps.db, machine.orgId, { machineId: machine.id })) {
    const p = ready.find((x) => x.id === w.phoneId);
    if (!p || (p.holder && p.holder.runId !== w.run.id)) continue;
    const ok = await endWait(
      deps,
      w,
      "back",
      (card) => `${nameOf(card)} is back and free. Check it again and carry on with the work (start the flow over).`,
    );
    if (ok) resumed.push(w.run.id);
  }
  return resumed;
}

/** What the machine hub calls for device waits: the host online, its phones changed. */
export function deviceWaitHooks(deps: DeviceWaitDeps) {
  return {
    online: (machineId: string) => resumeComputerWaits(deps, machineId).then(() => undefined),
    phonesChanged: (machine: { id: string; orgId: string }, phones: MachinePhoneRow[]) =>
      resumePhoneWaits(deps, machine, phones).then(() => undefined),
  };
}

/**
 * The owner answered an access request: the run that waited on it goes on, told the answer. One asked in a code
 * session (ADR 0215 §18) holds for the whole session: every run of the session's agent waiting for that device in the
 * session's conversation goes on, not just the one that asked.
 */
export async function afterDeviceAccessDecided(
  deps: DeviceWaitDeps,
  orgId: string,
  decided: {
    status: "once" | "always" | "denied";
    runId: string | null;
    machineId: string | null;
    phoneId: string | null;
    codeSessionId?: string | null;
  },
  ownerName: string,
) {
  const [session] = decided.codeSessionId
    ? await deps.db
        .select({ channelId: codeSessions.channelId, agentId: codeSessions.agentId })
        .from(codeSessions)
        .where(and(eq(codeSessions.orgId, orgId), eq(codeSessions.id, decided.codeSessionId)))
        .limit(1)
    : [];
  const waits = session
    ? await openDeviceWaits(deps.db, orgId, { channelId: session.channelId })
    : decided.runId
      ? await openDeviceWaits(deps.db, orgId, { runId: decided.runId })
      : [];
  const forWhat = decided.status !== "once" ? "" : decided.codeSessionId ? " for this session" : " for this work";
  let any = false;
  for (const w of waits) {
    if (session && w.run.agentId !== session.agentId) continue;
    if (w.machineId !== decided.machineId || w.phoneId !== decided.phoneId) continue;
    any =
      (await endWait(deps, w, decided.status === "denied" ? "denied" : "allowed", (card) =>
        decided.status === "denied"
          ? `${ownerName} said no to ${nameOf(card)}. Tell the person and use another device.`
          : `${ownerName} allowed you to use ${nameOf(card)}${forWhat}. Carry on with the work there.`,
      )) || any;
  }
  return any;
}

/** A computer left the workspace with its owner: runs waiting on it, or on a phone it reaches, stop waiting. */
export async function endWaitsOnLeftDevice(
  deps: DeviceWaitDeps,
  orgId: string,
  machineId: string,
  ownerUserId: string,
) {
  const owner = (await firstNames(deps.db, [ownerUserId])).get(ownerUserId) ?? "its owner";
  let ended = 0;
  for (const w of await openDeviceWaits(deps.db, orgId, { machineId })) {
    const ok = await endWait(
      deps,
      w,
      "left",
      (card) =>
        `${nameOf(card)} left the workspace with ${owner}, so you stopped waiting for it. Tell the person in one line and use another device if there is one.`,
    );
    if (ok) ended++;
  }
  return ended;
}

/** A day went by: a wait still open ends, and the agent says it stopped waiting. */
export async function expireDeviceWait(deps: DeviceWaitDeps, runId: string, waitId: string) {
  const [run] = await deps.db.select({ orgId: agentRuns.orgId }).from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run) return false;
  const [w] = (await openDeviceWaits(deps.db, run.orgId, { runId })).filter((x) => x.waitId === waitId);
  if (!w) return false;
  return endWait(
    deps,
    w,
    "gave_up",
    (card) =>
      `${nameOf(card)} hasn't been back for a day, so you stopped waiting. Tell the person in one line (they can ask you to try again when it's back).`,
  );
}

/**
 * Try now or Stop waiting on a run's device card: whom the agent works for, the agent's owner, or who manages the
 * agent (`managesAgent`, ADR 0085 addendum of 2026-11-17). Null: the run waits on no device.
 */
export async function deviceWaitAction(
  deps: DeviceWaitDeps,
  actorId: string,
  orgId: string,
  runId: string,
  action: "retry" | "stop",
): Promise<{ resumed: boolean }> {
  const membership = await getMembership(deps.db, actorId, orgId);
  if (!membership) throw new NotFoundError("Run not found");
  const [w] = await openDeviceWaits(deps.db, orgId, { runId });
  if (!w) throw new NotFoundError("This run isn't waiting for a device");
  const found = await cardOf(deps.db, w.run, w.waitId);
  const agent = await getAgentCached(deps.db, orgId, w.run.agentId);
  const mayAct =
    found?.card.requesterUserId === actorId ||
    (!!agent && ownsAgent(agent, actorId, membership.roleIds)) ||
    (agent ? managesAgent(agent, actorId, membership) : can(membership, "manage_agents"));
  if (!mayAct) throw new ForbiddenError("Only the person it works for, the agent's owner or an admin can do this");
  const who = (await firstNames(deps.db, [actorId])).get(actorId) ?? "A person";
  const resumed =
    action === "retry"
      ? await endWait(
          deps,
          w,
          "retried",
          (card) =>
            `${who} pressed Try now: check ${nameOf(card)} again and carry on. If it still isn't ready, say so and wait again.`,
        )
      : await endWait(
          deps,
          w,
          "stopped",
          (card) =>
            `${who} stopped the wait for ${nameOf(card)}. Don't wait for it: tell them in one line what you'll do instead, or stop here.`,
        );
  return { resumed };
}
