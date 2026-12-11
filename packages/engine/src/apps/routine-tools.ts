import { ROUTINE_PROMPT_MAX } from "@agenteschat/tokens/routines";
import { z } from "zod";
import { listAgents } from "../agents";
import { MAX_OWN_ACTIONS } from "../approval-rules";
import { CONNECTOR_EVENTS } from "../connector-triggers";
import { NotFoundError, ValidationError } from "../errors";
import {
  HOOK_METHODS,
  newRoutineHookAddress,
  newRoutineHookSecret,
  PASTED_SECRET,
  type RoutineHookDeps,
  removeRoutineHookSecret,
  routineHookView,
  routineRunCalls,
  sendRoutineHookTest,
} from "../routine-hooks";
import {
  continueRoutineUsagePause,
  createRoutine,
  deleteRoutine,
  duplicateRoutine,
  getRoutineView,
  listRoutines,
  managedWebhookRoutine,
  parseScheduleForOrg,
  ROUTINE_EVENTS,
  type RoutineDeps,
  type RoutinePatch,
  type RoutineTriggerInput,
  type RoutineView,
  runRoutineNow,
  stopRoutineRun,
  takeOverRoutine,
  updateRoutine,
} from "../routines";
import { normalizeRule, ruleOccurrences } from "../rrule";
import type { AppPrincipal } from "./grants";
import { type AppsToolDeps, cleanUntrusted, matches, page, type RegisterTool } from "./tools";
import { appsUrls } from "./urls";
import { AGENT_REF, appWrites, CURSOR, ID, KEY, LIMIT, list, needFields, sameName, text } from "./writes";

/**
 * Routines on `/mcp` (ADR 0119 addendum of 2026-12-08): every trigger, schedule and setting the Routines page has,
 * through the calls `routes/app/routines.ts` makes, so who may create, edit, run or see a routine's address is decided
 * as it is there (`requireRoutineManager`, `requireRoutineEditor`, `managedWebhookRoutine`).
 */

export const APP_ROUTINE_TOOLS = {
  read_routines: "read",
  create_routine: "manage",
  update_routine: "manage",
  routine_webhook: "manage",
} as const;

const TRIGGERS = ["schedule", "once", "event", "email", "webhook", "millionsend_email"] as const;
const POSTS = { every_time: "always", when_new: "when_new" } as const;
/** Events a routine waits on by `event`: mail and webhook calls come through their own triggers. */
const EVENTS = ROUTINE_EVENTS.filter((e) => e !== "email.received" && e !== "webhook.received") as [
  (typeof ROUTINE_EVENTS)[number],
  ...(typeof ROUTINE_EVENTS)[number][],
];

/** The trigger's flat fields: create_routine and update_routine's edit share them. */
const triggerFields = {
  trigger: z.enum(TRIGGERS).optional(),
  schedule: text(300).optional().describe("A phrase in any language"),
  at: text(40).optional().describe("ISO date-time"),
  timezone: text(64).optional().describe("IANA zone"),
  event: z.enum(EVENTS).optional(),
  github_repos: list(text(300), 50).optional(),
  github_by_our_agents: z.boolean().optional(),
  mailbox_id: ID.optional(),
  folder: text(300).optional(),
  from: list(text(320), 50).optional(),
  subject: text(200).optional(),
  text: text(200).optional().describe("Words the mail contains"),
  methods: z.array(z.enum(HOOK_METHODS)).min(1).max(HOOK_METHODS.length).optional(),
  group_by: text(200).optional().describe("Dot path into each call's data"),
  trusted: z
    .boolean()
    .optional()
    .describe(
      "Webhook: its calls come from the workspace's own systems, so its runs act with its creator's access. Only its creator turns it on",
    ),
  connection_id: ID.optional(),
  inbox_id: ID.optional(),
  to: text(320).optional(),
  posts: z.enum(["every_time", "when_new"]).optional(),
  own_actions: list(text(128), MAX_OWN_ACTIONS).optional(),
};
type TriggerArgs = { [K in keyof typeof triggerFields]?: z.output<(typeof triggerFields)[K]> };

/** The flat fields as the route's `TriggerInput`; none on an edit that changes no trigger field. */
export function routineTriggerOf(a: TriggerArgs, editing: boolean): RoutineTriggerInput | undefined {
  const type =
    a.trigger ??
    (a.schedule
      ? "schedule"
      : a.at
        ? "once"
        : a.event
          ? "event"
          : a.mailbox_id
            ? "email"
            : a.connection_id
              ? "millionsend_email"
              : undefined) ??
    (editing ? undefined : "schedule");
  switch (type) {
    case undefined:
      return undefined;
    case "schedule":
      needFields("A schedule trigger", { schedule: a.schedule });
      return { type, phrase: a.schedule, timezone: a.timezone };
    case "once": {
      needFields("A once trigger", { at: a.at });
      const at = new Date(a.at as string);
      if (Number.isNaN(at.getTime())) throw new ValidationError("at is not a date-time.");
      return { type, at: at.toISOString(), timezone: a.timezone };
    }
    case "event":
      needFields("An event trigger", { event: a.event });
      return {
        type,
        event: a.event as (typeof ROUTINE_EVENTS)[number],
        ...(a.github_repos || a.github_by_our_agents !== undefined
          ? {
              github: {
                ...(a.github_repos ? { repos: a.github_repos } : {}),
                ...(a.github_by_our_agents !== undefined ? { byOurAgents: a.github_by_our_agents } : {}),
              },
            }
          : {}),
      };
    case "email":
      needFields("An email trigger", { mailbox_id: a.mailbox_id });
      return {
        type,
        accountId: a.mailbox_id as string,
        folder: a.folder,
        filter: { from: a.from, subject: a.subject, text: a.text },
      };
    case "webhook":
      return {
        type,
        methods: a.methods,
        ...(a.group_by !== undefined ? { groupBy: a.group_by.trim() || null } : {}),
        ...(a.trusted !== undefined ? { trusted: a.trusted } : {}),
      };
    case "millionsend_email":
      needFields("A millionsend_email trigger", { connection_id: a.connection_id });
      return {
        type: "connector",
        connectionId: a.connection_id as string,
        event: CONNECTOR_EVENTS[0],
        inboxId: a.inbox_id ?? null,
        filter: { to: a.to, from: a.from, subject: a.subject },
      };
  }
}

export function registerRoutineTools(deps: AppsToolDeps, p: AppPrincipal, tool: RegisterTool) {
  const base = `${appsUrls(deps.publicUrl).issuer}/org/${p.orgId}`;
  const w = appWrites(deps, p);
  const person = p.personName;
  const routines = (): RoutineDeps => deps.routines ?? { db: deps.db, pubsub: deps.pubsub, context: deps.context };
  const hooks = (): RoutineHookDeps => {
    if (!deps.routineHooks) throw new ValidationError("This server has no webhook addresses for routines.");
    return deps.routineHooks;
  };
  const managed = (id: string) => managedWebhookRoutine(deps.db, p.userId, p.orgId, id);

  const resolveAgent = async (ref: string) => {
    const handle = ref.replace(/^@/, "").toLowerCase();
    const agent = (await listAgents(deps.db, p.userId, p.orgId)).find(
      (a) => a.id === ref || a.handle.toLowerCase() === handle,
    );
    if (!agent) throw new ValidationError(`No agent "${ref}" in this workspace. list_agents lists them.`);
    return agent;
  };

  /** A routine as the tools answer it; a webhook's address only for who manages it, through `manage` (else null). */
  const routineOut = (r: RoutineView) => {
    const { url, ...trigger } = r.trigger as RoutineView["trigger"] & { url?: string | null };
    return {
      id: r.id,
      name: cleanUntrusted(r.name, 120).text,
      agent_id: r.agentId,
      active: r.active,
      state: r.state,
      trigger,
      // The address works as a key to the routine: as routine_webhook's get, only for a connection that manages.
      ...(r.trigger.type === "webhook" ? { address: p.scopes.includes("manage") ? (url ?? null) : null } : {}),
      schedule: r.trigger.type === "schedule" ? r.trigger.description : null,
      next_run_at: r.nextRunAt,
      posts: r.report === "always" ? "every_time" : "when_new",
      posts_in:
        r.target.type === "channel"
          ? { channel_id: r.target.channelId }
          : r.target.type === "dm"
            ? "direct_conversation"
            : r.target,
      own_actions: r.ownActions,
      can_manage: r.canManage,
      url: `${base}/routines?open=${r.id}`,
    };
  };
  /** A change's answer for `once`: the address is answered, never stored (only its hash is kept on our side). */
  const unkept = <T extends { address?: unknown }>(out: T) => {
    const { address, ...result } = out;
    return address === undefined ? { result } : { result, unkept: { address } };
  };

  const hookOut = async (routineId: string) => {
    const h = await routineHookView(hooks(), await managed(routineId));
    return {
      address: h.url,
      methods: h.methods,
      group_by: h.groupBy,
      trusted: h.trusted,
      signed: h.signed,
      calls: h.calls.slice(0, 5).map((c) => ({ at: c.at, outcome: c.outcome, status: c.status, run_id: c.runId })),
    };
  };

  tool(
    "read_routines",
    {
      scope: "read",
      title: "Read routines",
      description:
        "No field: the routines this person sees (agent, query filter). routine_id: one, with its last runs and instructions. With run_id too: the webhook calls of that run. schedule: how a phrase reads, with its next runs.",
      input: z
        .object({
          routine_id: ID.optional(),
          run_id: ID.optional(),
          schedule: text(300, 1).optional(),
          timezone: text(64).optional(),
          agent: AGENT_REF.optional(),
          query: text(64).optional(),
          limit: LIMIT,
          cursor: CURSOR,
        })
        .strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      if (args.schedule) {
        const read = await parseScheduleForOrg(routines(), p.userId, p.orgId, args.schedule, args.timezone);
        if (!read.ok) return { ok: false, error: read.error, code: read.code };
        const rule = read.rule ? normalizeRule(read.rule) : null;
        return {
          ok: true,
          description: read.description,
          timezone: read.timezone,
          cron: read.cron || null,
          next_runs: rule
            ? ruleOccurrences(rule, new Date(), new Date(Date.now() + 5 * 366 * 86_400_000), 5).map((d) =>
                d.toISOString(),
              )
            : [],
        };
      }
      if (args.run_id) {
        needFields("run_id", { routine_id: args.routine_id });
        const calls = await routineRunCalls(deps.db, await managed(args.routine_id as string), args.run_id, p.userId);
        return {
          calls: calls.map((c) => ({
            n: c.n,
            at: c.at,
            method: c.method,
            bytes: c.bytes,
            untrusted_text: cleanUntrusted(JSON.stringify({ headers: c.headers, body: c.body }), 8_000).text,
          })),
        };
      }
      if (args.routine_id) {
        const r = await getRoutineView(deps.db, p.userId, p.orgId, args.routine_id, routines().hooks);
        return {
          ...routineOut(r),
          instructions: r.prompt ? { untrusted_text: cleanUntrusted(r.prompt, ROUTINE_PROMPT_MAX).text } : null,
          paused_reason: r.pausedReason,
          health: r.health,
          recent_runs: r.recentRuns.map((run) => ({
            id: run.id,
            at: run.at,
            status: run.status,
            code: run.code,
            finished_at: run.finishedAt,
            summary: run.summary ? { untrusted_text: cleanUntrusted(run.summary, 500).text } : null,
          })),
        };
      }
      const agent = args.agent ? await resolveAgent(args.agent) : null;
      const all = (await listRoutines(deps.db, p.userId, p.orgId, routines().hooks)).filter(
        (r) => (!agent || r.agentId === agent.id) && matches(args.query, r.name),
      );
      const { slice, next_cursor } = page(
        all,
        args.cursor,
        args.limit,
        `routines:${agent?.id ?? ""}:${args.query ?? ""}`,
      );
      return {
        routines: slice.map((r) => ({ ...routineOut(r), last_run: r.lastRun?.status ?? null })),
        next_cursor,
      };
    },
  );

  tool(
    "create_routine",
    {
      scope: "manage",
      title: "Create a routine",
      description: `Creates a routine: an agent works on its own for ${person}. By trigger (default schedule): schedule, once (at), event, email (mailbox_id; folder, from, subject, text), webhook (methods, group_by, trusted; signature generate answers the secret once, paste takes secret), millionsend_email (connection_id; inbox_id, to, from, subject). It posts in channel_id, else in the direct conversation. The same name for the same agent comes back as existing: true, unchanged.`,
      input: z
        .object({
          agent: AGENT_REF,
          instructions: text(ROUTINE_PROMPT_MAX, 1).describe("What the agent does each time"),
          name: text(120).optional(),
          channel_id: ID.optional(),
          ...triggerFields,
          signature: z.enum(["none", "generate", "paste"]).optional(),
          secret: text(512, 1).optional(),
          idempotency_key: KEY,
        })
        .strict(),
      readOnly: false,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      const agent = await resolveAgent(args.agent);
      const trigger = routineTriggerOf(args, false) as RoutineTriggerInput;
      const signs = args.signature === "generate" || args.signature === "paste";
      if (signs && trigger.type !== "webhook") throw new ValidationError("signature is for a webhook trigger.");
      if (args.signature === "paste") needFields("signature paste", { secret: args.secret });
      // Refused before the routine is made: a retry with the same key finds it and would skip the signature.
      if (signs) hooks();
      if (args.signature === "paste" && !PASTED_SECRET.test(args.secret?.trim() ?? ""))
        throw new ValidationError("Paste the signing secret as the service shows it.");
      // As `createRoutine` names one, so the same routine sent again is found by it.
      const name = args.name?.trim() || args.instructions.trim().split("\n")[0]?.slice(0, 60) || "Routine";
      const all = await listRoutines(deps.db, p.userId, p.orgId);
      const keyed = await w.madeWith(args.idempotency_key, "routine");
      let routine =
        all.find((r) => r.id === keyed) ?? all.find((r) => r.agentId === agent.id && sameName(r.name, name));
      const existing = !!routine;
      let secret: string | undefined;
      if (!routine) {
        await w.allow();
        routine = await createRoutine(routines(), p.userId, p.orgId, {
          name,
          agentId: agent.id,
          prompt: args.instructions,
          target: args.channel_id ? { type: "channel", channelId: args.channel_id } : { type: "dm" },
          trigger,
          ...(args.posts ? { report: POSTS[args.posts] } : {}),
          ...(args.own_actions ? { ownActions: args.own_actions } : {}),
        });
        await w.made("routine", routine.id, routine.name, args.idempotency_key);
        if (signs) {
          const made = await newRoutineHookSecret(
            hooks(),
            p.userId,
            await managed(routine.id),
            args.signature === "paste" ? args.secret : undefined,
          );
          if (args.signature === "generate") secret = made.secret;
        }
      }
      const webhook =
        routine.trigger.type === "webhook" && routine.canManage
          ? { ...(await hookOut(routine.id)), secret: secret ?? null, ...(secret ? { shown_once: true } : {}) }
          : null;
      return {
        ...routineOut(routine),
        existing,
        agent: { id: agent.id, name: agent.name, handle: agent.handle },
        webhook,
      };
    },
  );

  tool(
    "update_routine",
    {
      scope: "manage",
      title: "Change a routine",
      description:
        "edit changes the fields given, trigger ones as in create_routine. stop ends its run in progress; continue resumes a run paused near its usage limit; take_over makes this person its creator. duplicate and run_now need idempotency_key, delete confirm true.",
      input: z
        .object({
          routine_id: ID,
          action: z.enum([
            "edit",
            "pause",
            "resume",
            "duplicate",
            "run_now",
            "stop",
            "continue",
            "take_over",
            "delete",
          ]),
          name: text(120).optional(),
          instructions: text(ROUTINE_PROMPT_MAX).optional(),
          agent: AGENT_REF.optional(),
          channel_id: ID.optional(),
          dm: z.boolean().optional(),
          ...triggerFields,
          confirm: z.boolean().optional(),
          idempotency_key: KEY,
        })
        .strict(),
      readOnly: false,
      destructive: true,
      idempotent: false,
      openWorld: false,
    },
    async (args) => {
      const id = args.routine_id;
      const d = routines();
      const target = { type: "routine", id };
      const viewOf = async () => routineOut(await getRoutineView(deps.db, p.userId, p.orgId, id, d.hooks));
      if (args.action === "duplicate" || args.action === "run_now")
        needFields(args.action, { idempotency_key: args.idempotency_key });
      if (args.action === "delete" && !args.confirm)
        throw new ValidationError(
          "Deleting it stops it and takes it off the list. Past runs stay in the history. Send confirm true to delete it.",
        );
      return w.once(
        `routine.${args.action}`,
        args.idempotency_key,
        async () => {
          await w.allow();
          switch (args.action) {
            case "edit": {
              const patch: RoutinePatch = {
                ...(args.name !== undefined ? { name: args.name } : {}),
                ...(args.instructions !== undefined ? { prompt: args.instructions } : {}),
                ...(args.agent ? { agentId: (await resolveAgent(args.agent)).id } : {}),
                ...(args.channel_id
                  ? { target: { type: "channel", channelId: args.channel_id } }
                  : args.dm
                    ? { target: { type: "dm" } }
                    : {}),
                ...(args.posts ? { report: POSTS[args.posts] } : {}),
                ...(args.own_actions ? { ownActions: args.own_actions } : {}),
              };
              const trigger = routineTriggerOf(args, true);
              if (trigger) patch.trigger = trigger;
              const changed = Object.keys(patch);
              if (changed.length === 0) throw new ValidationError("edit needs at least one field to change.");
              const r = await updateRoutine(d, p.userId, p.orgId, id, patch);
              return { target, changed, ...unkept(routineOut(r)) };
            }
            case "pause":
            case "resume": {
              const r = await updateRoutine(d, p.userId, p.orgId, id, { active: args.action === "resume" });
              return { target, changed: ["active"], ...unkept(routineOut(r)) };
            }
            case "duplicate": {
              const copy = await duplicateRoutine(d, p.userId, p.orgId, id, { name: args.name });
              return {
                target: { type: "routine", id: copy.id },
                created: { kind: "routine", id: copy.id, name: copy.name },
                ...unkept({ ...routineOut(copy), copied_from: id }),
              };
            }
            case "run_now": {
              const r = await runRoutineNow(d, p.userId, p.orgId, id);
              deps.wakeWorkers?.();
              return { target, ...unkept(routineOut(r)) };
            }
            case "stop":
              await stopRoutineRun(d, p.userId, p.orgId, id);
              return { target, ...unkept(await viewOf()) };
            case "continue": {
              const { continued } = await continueRoutineUsagePause(d, p.userId, p.orgId, id);
              if (continued) deps.wakeWorkers?.();
              return { target, ...unkept({ ...(await viewOf()), continued }) };
            }
            case "take_over":
              await takeOverRoutine(d, p.userId, p.orgId, id);
              return { target, ...unkept(await viewOf()) };
            case "delete":
              await deleteRoutine(d, p.userId, p.orgId, id);
              return { target, result: { id, deleted: true } };
          }
        },
        args,
      );
    },
  );

  tool(
    "routine_webhook",
    {
      scope: "manage",
      title: "Routine webhook",
      description:
        "A webhook routine's address. get: address, methods, group_by, trusted, signed, latest calls. new_address, new_secret (answered once) and test (a sample call) need idempotency_key; paste_secret takes the service's secret; remove_secret: no signature needed. new_address, remove_secret and replacing a secret need confirm true.",
      input: z
        .object({
          routine_id: ID,
          action: z.enum(["get", "new_address", "new_secret", "paste_secret", "remove_secret", "test"]),
          secret: text(512, 1).optional(),
          confirm: z.boolean().optional(),
          idempotency_key: KEY,
        })
        .strict(),
      readOnly: false,
      destructive: true,
      idempotent: false,
      openWorld: false,
    },
    async (args) => {
      const routine = await managed(args.routine_id);
      if (args.action === "get") return hookOut(routine.id);
      if (args.action !== "paste_secret" && args.action !== "remove_secret")
        needFields(args.action, { idempotency_key: args.idempotency_key });
      if (args.action === "paste_secret") needFields(args.action, { secret: args.secret });
      const target = { type: "routine", id: routine.id };
      return w.once(
        `routine_webhook.${args.action}`,
        args.idempotency_key,
        async () => {
          // The Routines page asks first for each of these: what calls the routine today stops working.
          const asks =
            args.action === "new_address"
              ? "The current address stops working at once. The services that call it need the new one."
              : args.action === "remove_secret"
                ? "The agent gets any call to the address again, signed or not."
                : args.action !== "test" && (await routineHookView(hooks(), routine)).signed
                  ? "The current secret stops working at once: calls signed with it are refused."
                  : null;
          if (asks && !args.confirm) throw new ValidationError(`${asks} Send confirm true to go on.`);
          await w.allow();
          switch (args.action) {
            case "new_address":
              await newRoutineHookAddress(hooks(), p.userId, routine);
              return { target, changed: ["address"], ...unkept(await hookOut(routine.id)) };
            case "new_secret":
            case "paste_secret": {
              const made = await newRoutineHookSecret(
                hooks(),
                p.userId,
                routine,
                args.action === "paste_secret" ? args.secret : undefined,
              );
              return {
                target,
                changed: ["secret"],
                ...unkept(await hookOut(routine.id)),
                ...(args.action === "new_secret" ? { secret: made.secret } : {}),
              };
            }
            case "remove_secret":
              await removeRoutineHookSecret(hooks(), p.userId, routine);
              return { target, changed: ["secret"], ...unkept(await hookOut(routine.id)) };
            case "test": {
              const sent = await sendRoutineHookTest(hooks(), routine);
              deps.wakeWorkers?.();
              return { target, ...unkept({ run_id: sent.runId, ...(await hookOut(routine.id)) }) };
            }
            default:
              throw new NotFoundError("No such action");
          }
        },
        args,
      );
    },
  );
}
