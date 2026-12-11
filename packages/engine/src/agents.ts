import { holdEvents, type PubSub } from "@agenteschat/adapters";
import {
  and,
  arrayContains,
  asc,
  type Database,
  type Executor,
  eq,
  inArray,
  inTransaction,
  isNotNull,
  isNull,
  or,
  rowsOf,
  schema,
  sql,
} from "@agenteschat/db";
import { EVERYONE_WORDS, isEveryoneWord } from "@agenteschat/i18n/everyone";
import {
  AUTO_MODEL,
  customModelId,
  endpointModelId,
  isAutoModel,
  MODEL_CATALOG,
  parseCustomModel,
} from "@agenteschat/providers";
import { isIdHandle } from "@agenteschat/ui/names";
import { type AgentAppearance, type AppearanceInput, setAgentAppearance } from "./appearance";
import { dropAgentRules } from "./approval-rules";
import { releaseUnasked } from "./approvals";
import {
  ACCESS_COLUMNS,
  type AgentAccessFields,
  type AgentEditors,
  type AgentOwnerFields,
  type AudienceInput,
  agentOwnerIds,
  answersOthers,
  audienceOf,
  canTalkTo,
  editsAgent,
  isPersonalAgent,
  managesAgent,
  ownsAgent,
  ownsOrManagesAgent,
  REACH_COLUMNS,
  setAgentAudience,
  setAgentEditors,
  speakerFor,
  watchesPersonalAgent,
} from "./audience";
import { recordAudit } from "./audit";
import { type AutonomySettings, autonomySettings, chosenAutonomy } from "./autonomy-settings";
import { isComputerBrain } from "./brains/types";
import { resolveBudgetPaused } from "./budget-paused-rows";
import { caches } from "./cache";
import { hasLearnedSection, moveLearnedSections } from "./context/learned-sections";
import { modelInfoFor, usableCredentialRow } from "./credentials";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { publishAgentsChanged, publishListChanged } from "./events";
import type { CommandApproval } from "./missions";
import { recordOperatorEvent } from "./operator-events";
import { can, getMembership, type Membership, requireActiveMembership, requirePermission } from "./organizations";
import {
  cedePersonalHandles,
  lockHandles,
  personalTakenHandles,
  sharedHandles,
  tellCededHandles,
} from "./personal-agents/handles";
import {
  assertMayCreatePersonalAgent,
  assertPersonalAgentCapacity,
  ownerOnlyRefusal,
  PERSONAL_OWNER_FIELDS,
  personalAgentRemover,
  seesPersonalAgentInFull,
} from "./personal-agents/manage";
import { productEvent } from "./product-events";
import { isRightHand, RIGHT_HAND_EDITABLE, refuseRightHand, rightHandPermanent } from "./right-hand";
import { newSetup, type SetupExtras, setupOf } from "./setup-checklist";
import { APPROVALS_LEVELS, type ApprovalsLevel } from "./tools/run-policy";
import {
  CONNECTOR_ALL,
  DEFAULT_AGENT_SCOPES,
  dropForeignMailGrants,
  grantScopes,
  PERSONAL_AGENT_SCOPES,
} from "./tools/scopes";
import { orgDefaultAgentBudget, resyncBudgetCounter } from "./usage";
import { resumeBudgetWaits, wakeAgentsBrainWaits } from "./usage-pause";
import { workspaceApprovalsLevel } from "./workspace-approvals";
import { isPersonalWorkspace } from "./workspace-mode";

const { agents, connectorConnections, importItems, machines, organizationMembers, providerCredentials } = schema;

export type Agent = typeof agents.$inferSelect;

export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * Every handle a workspace agent can't take, the shared namespace (ADR 0283 §3): the other workspace agents' (archived
 * and deleted ones too), the ones they had, people's. Never a personal agent's: a shared handle taken from one moves it
 * (`cedePersonalHandles`). A personal agent's own are `personalTakenHandles`.
 */
export async function takenHandles(db: Executor, orgId: string, exceptAgentId?: string): Promise<Set<string>> {
  return new Set([...EVERYONE_WORDS, ...(await sharedHandles(db, orgId, exceptAgentId))]);
}

/** A legacy handle keeps its meaning when the same word becomes a broadcast alias. */
export async function unclaimedBroadcastWords(db: Executor, orgId: string, handles: string[]): Promise<string[]> {
  const words = handles.filter(isEveryoneWord);
  if (!words.length) return words;
  const held = rowsOf<{ word: string }>(
    await db.execute(sql`select word from unnest(${`{${words.join(",")}}`}::text[]) as alias(word)
      where exists (select 1 from ${agents} a
        where a.org_id = ${orgId}::uuid and a.scope = 'workspace' and (a.handle = word or word = any(a.previous_handles)))
        or exists (select 1 from ${organizationMembers} m
          where m.org_id = ${orgId}::uuid and m.handle = word)`),
  );
  return words.filter((word) => !held.some((entry) => entry.word === word));
}

/** `base` with the first free number after a dash (`scout` → `scout-2`) in 32 characters, as the apps suggest. */
export function freeHandle(base: string, taken: Set<string>) {
  for (let n = 2; ; n++) {
    const handle = `${base.slice(0, 31 - String(n).length).replace(/[-_]+$/, "")}-${n}`;
    if (!taken.has(handle)) return handle;
  }
}

/** "@ada is taken", with the first free one (`ada-2`) for the apps to offer (in the owner's namespace for a personal one). */
const handleTaken = (handle: string, taken: Set<string>) => {
  const suggestion = freeHandle(handle, taken);
  return new ConflictError(`@${handle} is already taken. How about @${suggestion}?`, "agent.handle_taken", {
    handle,
    suggestion,
  });
};

export interface AgentInput {
  name: string;
  handle: string;
  role?: string;
  instructions?: string;
  model?: string;
  credentialId?: string | null;
  ownerUserId?: string | null;
  /**
   * A role that answers for it instead of a person (ADR 0085, addendum of 2026-11-21): one of the workspace's own.
   * Naming one clears `ownerUserId`, and naming a person clears this: an agent has one or the other.
   */
  ownerRoleId?: string | null;
  monthlyBudgetNanoUsd?: number | null;
  /** It may follow a light reply with a sticker or a GIF (ADR 0091), as often as the workspace allows. */
  mediaReplies?: boolean;
  /** Its autonomy brakes (ADR 0131), stored as `autonomySettings` reads them. */
  autonomyBrakes?: Partial<AutonomySettings>;
  /** How much it asks before acting (ADR 0173): its own choice; null follows the workspace's. */
  approvalsLevel?: ApprovalsLevel | null;
}

/**
 * Endpoints have no catalog tiers: connecting their key on Automatic pins one of their own models (ADR 0146). A model
 * named as the endpoint lists it (`llama-4`, not `custom:<key>:llama-4`) becomes its full id, as the picker sends it.
 */
async function modelForCredential<T extends Partial<AgentInput>>(
  db: Database,
  orgId: string,
  input: T,
  personalOwner: string | null = null,
): Promise<T> {
  if (!input.model || !input.credentialId || parseCustomModel(input.model)) return input;
  const credential = await usableCredentialRow(db, orgId, input.credentialId, personalOwner);
  if (credential?.provider === "vercel" && isAutoModel(input.model))
    throw new ValidationError(
      "Choose a specific model when using a Vercel AI Gateway key",
      "credentials.vercel_model_required",
    );
  if (credential?.provider !== "custom") return input;
  const models = credential.options?.endpoint?.models ?? [];
  if (!isAutoModel(input.model)) {
    const listed = models.some((m) => m.id === input.model);
    return listed ? { ...input, model: customModelId(credential.id, input.model) } : input;
  }
  const model = endpointModelId(credential.id, models);
  if (!model) throw new ValidationError("An endpoint needs at least one model");
  return { ...input, model };
}

/** Why a model an endpoint's key can't run was refused: the models it lists, by the ids it takes. */
async function endpointModelError(db: Database, orgId: string, model: string, credentialId: string | null | undefined) {
  if (!credentialId) return null;
  const credential = await usableCredentialRow(db, orgId, credentialId);
  if (credential?.provider !== "custom") return null;
  const listed = (credential.options?.endpoint?.models ?? []).map((m) => m.id);
  return new ValidationError(
    listed.length > 0
      ? `The endpoint ${credential.label} has no model ${model}. Its models: ${listed.join(", ")} (or their full id, ${customModelId(credential.id, listed[0] ?? "")})`
      : `The endpoint ${credential.label} lists no models yet`,
  );
}

/** An agent's fields as the API takes them: its handle, model, key (of the model's provider), budget and owner. */
export async function validateAgentFields(
  db: Database,
  orgId: string,
  input: Partial<AgentInput>,
  personalOwner: string | null = null,
) {
  if (input.handle !== undefined && !HANDLE_PATTERN.test(input.handle)) {
    throw new ValidationError("handle must be 2–32 characters: lower-case letters, digits, - or _");
  }
  // An id-shaped handle is how mentions written before migration 0132 still name an imported agent (`currentHandles`).
  if (input.handle !== undefined && isIdHandle(input.handle)) {
    throw new ValidationError("handle can't look like an id. Pick one from the agent's name");
  }
  // "auto": each run picks the model from the line of the agent's key.
  const model = input.model && !isAutoModel(input.model) ? await modelInfoFor(db, input.model, orgId) : undefined;
  if (input.model !== undefined && !isAutoModel(input.model) && !model) {
    const onEndpoint = await endpointModelError(db, orgId, input.model, input.credentialId);
    if (onEndpoint) throw onEndpoint;
    throw new ValidationError(
      `model must be ${AUTO_MODEL}, one of: ${Object.keys(MODEL_CATALOG).join(", ")}, or one listed by OpenRouter or Vercel AI Gateway`,
    );
  }
  if (input.monthlyBudgetNanoUsd != null && input.monthlyBudgetNanoUsd < 0) {
    throw new ValidationError("budget can't be negative");
  }
  if (input.approvalsLevel != null && !APPROVALS_LEVELS.includes(input.approvalsLevel)) {
    throw new ValidationError(`approvalsLevel must be one of: ${APPROVALS_LEVELS.join(", ")}`);
  }
  if (input.credentialId) {
    const [cred] = await db
      .select({ id: providerCredentials.id, provider: providerCredentials.provider })
      .from(providerCredentials)
      .where(
        and(
          eq(providerCredentials.id, input.credentialId),
          eq(providerCredentials.orgId, orgId),
          isNull(providerCredentials.revokedAt),
          personalOwner ? eq(providerCredentials.ownerUserId, personalOwner) : isNull(providerCredentials.ownerUserId),
        ),
      );
    if (!cred) {
      if (personalOwner) throw personalKeyRefusal();
      throw new ValidationError("credentialId does not belong to this organization");
    }
    const pinned = input.model ? parseCustomModel(input.model)?.credentialId : undefined;
    if (pinned && pinned !== cred.id) throw new ValidationError("An endpoint's model runs only on its own endpoint");
    if (model && model.provider !== cred.provider) {
      throw new ValidationError(
        `The model ${input.model} is from ${model.provider}, but this key is from ${cred.provider}`,
      );
    }
  }
  if (input.ownerUserId && !(await getMembership(db, input.ownerUserId, orgId))) {
    throw new ValidationError("ownerUserId must be a member of this organization");
  }
  if (input.ownerUserId && input.ownerRoleId) {
    throw new ValidationError("An agent answers to a person or a role, not both", "agent.owner_both");
  }
  if (input.ownerRoleId) {
    // `everyone` is every member: an agent the whole workspace answers for has no owner (the admins decide).
    const [role] = await db
      .select({ id: schema.orgRoles.id })
      .from(schema.orgRoles)
      .where(
        and(
          eq(schema.orgRoles.orgId, orgId),
          eq(schema.orgRoles.id, input.ownerRoleId),
          eq(schema.orgRoles.kind, "custom"),
        ),
      );
    if (!role)
      throw new ValidationError("ownerRoleId must be one of this workspace's roles", "agent.owner_role_unknown");
  }
}

/**
 * Who answers for the agent after a change naming either (`AgentInput`): a role clears the person and a person (or
 * nobody) the role. Undefined when the change names neither.
 */
const ownerAfter = (input: Pick<AgentInput, "ownerUserId" | "ownerRoleId">): AgentOwnerFields | undefined =>
  input.ownerUserId === undefined && input.ownerRoleId === undefined
    ? undefined
    : { ownerUserId: input.ownerRoleId ? null : (input.ownerUserId ?? null), ownerRoleId: input.ownerRoleId ?? null };

/** What a person's new agent thinks with when nobody picks a model: "Automático". */
export const NEW_AGENT_DEFAULTS = { model: AUTO_MODEL } as const;

/**
 * An agent's "Quem pensa" and its Autonomia as new agents take them (ADR 0094). Who it answers stays out: a new agent
 * on a plan answers only its owner (ADR 0059 §5).
 */
export function setupOfAgent(a: Agent): schema.AgentSetup {
  const autonomy = a.missionCommandApproval;
  if (!isComputerBrain(a.brain)) {
    return { brain: "model", model: a.model, key: a.credentialId, contextTokens: a.contextTokens, autonomy };
  }
  return {
    brain: a.brain,
    model: a.brainModel,
    machineId: a.machineId,
    account: a.brainAccountId,
    effort: a.brainEffort,
    contextTokens: a.contextTokens,
    autonomy,
  };
}

/**
 * The workspace's own computer once it has connected (ADR 0056 §10), else null: managed, else the server's own, else
 * a connected one marked the workspace's and opened to everyone (a self-hosted server's VPS, ADR 0175 §3) whose
 * pairer is still an admin. Every member's right hand keeps its sign-ins and files there, and whoever runs a
 * connected computer reads all of it: only someone already trusted with the whole workspace may be that person.
 */
export async function workspaceHomeId(db: Executor, orgId: string): Promise<string | null> {
  const rows = await db
    .select({ id: machines.id, kind: machines.kind, pairedBy: machines.pairedByUserId })
    .from(machines)
    .where(
      and(
        eq(machines.orgId, orgId),
        or(
          inArray(machines.kind, ["managed", "host"]),
          and(
            eq(machines.kind, "connected"),
            eq(machines.belongsToWorkspace, true),
            eq(machines.audienceMode, "everyone"),
            isNotNull(machines.pairedByUserId),
          ),
        ),
        isNotNull(machines.tokenHash),
        isNull(machines.deletedAt),
      ),
    )
    .orderBy(sql`case ${machines.kind} when 'managed' then 0 when 'host' then 1 else 2 end`, asc(machines.createdAt));
  for (const m of rows) {
    if (m.kind !== "connected") return m.id;
    if (m.pairedBy && can(await getMembership(db, m.pairedBy, orgId), "configure")) return m.id;
  }
  return null;
}

/**
 * What the workspace's new agents start with from now on: the "Quem pensa" someone just saved or used on others.
 * Only whoever creates agents sets it (they start from it), and one on the API only an admin: only admins change an
 * agent's API model and key.
 */
export async function rememberAgentSetup(db: Executor, membership: Membership, setup: schema.AgentSetup) {
  if (!can(membership, "create_agents") || (setup.brain === "model" && !can(membership, "manage_agents"))) return;
  await db
    .insert(schema.organizationSettings)
    .values({ orgId: membership.orgId, agentSetup: setup })
    .onConflictDoUpdate({
      target: schema.organizationSettings.orgId,
      set: { agentSetup: setup, updatedAt: new Date() },
    });
}

export async function createAgent(
  db: Database,
  actorId: string,
  orgId: string,
  input: AgentInput & {
    autonomy?: CommandApproval;
    audienceMode?: Agent["audienceMode"];
    /**
     * Who talks to it, who edits it besides its owner and its look, from the start (ADR 0085 addendum of 2026-11-17):
     * whoever may create it sets them, as its owner and its Autonomia below.
     */
    audience?: AudienceInput;
    editors?: AgentEditors;
    appearance?: AppearanceInput;
    /**
     * The ready-made role it starts from, for its setup checklist's suggestions (ADR 0155 §2); null: none. From its
     * card (ADR 0164): how it introduced itself, the personal starter it began as and the apps it was made to use.
     */
    setup?: { role: string | null } & SetupExtras;
    /**
     * `personal` (ADR 0283): the creator's own agent, made by any member while the workspace allows it, in their own
     * handle namespace, talking only to them. Default `workspace`.
     */
    scope?: "workspace" | "personal";
  },
  defaults: { model: string },
  /**
   * `via`: the agent whose card it was created from (the audit's "via"). `asksAlways`: it asks a person before every
   * tool call, whoever creates it: asking more is never wider, so this needs no `manage_agents` (an import's own level).
   */
  options: {
    remember?: boolean;
    via?: string;
    pubsub?: PubSub;
    asksAlways?: boolean;
    /** An external agent (ADR 0281): its brain lives outside, so no model runs for it. Made by `createExternalAgent`. */
    external?: boolean;
    /**
     * Runs in the agent's own transaction, under the workspace's handle lock, once its row is written: what must commit
     * with it or not at all (an external agent's own row and the caps counted under that lock, ADR 0283 §10).
     */
    alongside?: (tx: Database, agent: Agent) => Promise<void>;
  } = {},
): Promise<Agent> {
  const { autonomy, audienceMode, audience, editors, appearance, setup, approvalsLevel, scope, ...fields } = input;
  // A personal agent (ADR 0283 §1, §2): any member makes one for themselves while the workspace allows it, talking only
  // to them, with no admin's settings (budget, brakes, how much it asks) and no named workspace key.
  const own = scope === "personal";
  const membership = own
    ? await requireActiveMembership(db, actorId, orgId)
    : await requirePermission(db, actorId, orgId, "create_agents");
  if (own) refusePersonalFields(actorId, input);
  // `create_agents` makes the creator's own agent (ADR 0085 §5): another owner, or none, is for who edits any agent.
  // So whoever gets this far may also set its Autonomia (ADR 0094): an admin or the new agent's owner.
  if (
    ((input.ownerUserId !== undefined && input.ownerUserId !== actorId) || input.ownerRoleId) &&
    !can(membership, "manage_agents")
  ) {
    throw new ForbiddenError("Only an admin can create an agent for someone else or with no owner");
  }
  // How much it asks (ADR 0173) is for who edits any agent, at its creation too.
  if (input.approvalsLevel != null && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set how much an agent asks");
  }
  // So are its brakes (ADR 0131), stored normalized as on an edit.
  if (input.autonomyBrakes !== undefined && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set an agent's brakes");
  }
  // What one agent may spend beyond the workspace's default is for who edits any agent: a member's new agent takes
  // at most the default.
  if (
    input.monthlyBudgetNanoUsd != null &&
    !can(membership, "manage_agents") &&
    input.monthlyBudgetNanoUsd > (await orgDefaultAgentBudget(db, orgId))
  ) {
    throw new ForbiddenError("Only an admin can give an agent more than the workspace's default budget");
  }
  const values = await modelForCredential(
    db,
    orgId,
    {
      ...fields,
      handle: fields.handle.toLowerCase(),
      model: fields.model ?? defaults.model,
      ...(fields.autonomyBrakes !== undefined ? { autonomyBrakes: chosenAutonomy(fields.autonomyBrakes) } : {}),
    },
    own ? actorId : null,
  );
  await validateAgentFields(db, orgId, values, own ? actorId : null);
  const ownerUserId = own
    ? actorId
    : input.ownerRoleId
      ? null
      : input.ownerUserId === undefined
        ? actorId
        : input.ownerUserId;
  // A personal workspace's new agent answers only its owner until someone says otherwise (ADR 0159): who joins later
  // (family) isn't answered, nor shown its details, by every agent made while the person was alone. Only a default:
  // an audience given wins (the apps send theirs), agents already there keep theirs, and the right hand, made
  // elsewhere, answers everyone. With no owner nobody would be answered: everyone, as in a team's.
  const personal = await isPersonalWorkspace(db, orgId);
  const mode = own ? ("owner" as const) : (audienceMode ?? (ownerUserId && personal ? ("owner" as const) : undefined));
  // An agent born on "Automático" is automatic on every brain: switched to Claude Code or Codex later, it
  // starts with the model and effort picked per run (written here, so agents made before Automático keep theirs).
  const brainAuto = isAutoModel(values.model) ? { brainModel: AUTO_MODEL, brainEffort: AUTO_MODEL } : {};
  // One still being prepared gives itself to the agents with none when it is ready.
  const home = await workspaceHomeId(db, orgId);
  // A personal workspace's agent starts with broad access (ADR 0159 §3a): every app connected there and its
  // calendar. Only from someone who may give access, so a family member's own agent starts as a team's does.
  // Sensitive tools still ask a person on every call; mail, databases and the computer keep their own switches.
  const broad = personal && !own && can(membership, "manage_agents");
  let agent: Agent;
  let ceded: Awaited<ReturnType<typeof cedePersonalHandles>> = [];
  try {
    // One transaction: a value refused on the way (a role of its audience that isn't the workspace's) makes no agent.
    agent = await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      // Its owner's namespace and the shared one, read under the workspace's handle lock (ADR 0283 §3): a shared
      // handle taken meanwhile is either seen here or moves this agent once it is made.
      await lockHandles(tx, orgId);
      if (own) {
        await assertMayCreatePersonalAgent(tx, actorId, orgId, { external: options.external === true });
        const taken = await personalTakenHandles(tx, orgId, actorId);
        if (taken.has(values.handle)) throw handleTaken(values.handle, taken);
      } else {
        // Preserve the workspace creation contract: current agent handles are checked by the index.
        // A former workspace handle is reserved here, under the same lock as ceding a personal handle.
        const [held] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.orgId, orgId),
              eq(agents.scope, "workspace"),
              arrayContains(agents.previousHandles, [values.handle]),
            ),
          );
        if (held || isEveryoneWord(values.handle)) throw handleTaken(values.handle, await takenHandles(tx, orgId));
      }
      const [row] = await tx
        .insert(agents)
        .values({
          ...values,
          ...brainAuto,
          ...(own ? { scope: "personal" as const, consultable: false, ownerRoleId: null } : {}),
          ...(await approvalsLevelFields(tx, orgId, options.asksAlways ? "always" : approvalsLevel)),
          machineId: home,
          orgId,
          ownerUserId,
          // Every new agent starts with its setup checklist, whichever way it was made (ADR 0155 §2).
          setup: newSetup(setup?.role, setup),
          ...(autonomy ? { missionCommandApproval: autonomy } : {}),
          ...(mode ? { audienceMode: mode } : {}),
          ...(options.external ? { external: true } : {}),
          // The moment of this insert, not its transaction's start (`now()`): agents made together (a template team)
          // keep the order they were made in, which the agents' list and every screen after it follow.
          createdAt: sql`clock_timestamp()`,
        })
        .returning();
      if (!row) throw new Error("agent insert returned nothing");
      await recordAudit(tx, {
        orgId,
        actor: { type: "person", id: actorId },
        action: "agent.created",
        target: { type: "agent", id: row.id },
        details: {
          name: row.name,
          handle: row.handle,
          model: row.model,
          ...(autonomy ? { autonomy } : {}),
          ...(row.approvalsLevelOwn ? { approvalsLevel: row.approvalsLevel } : {}),
          ...(broad ? { access: "broad" } : {}),
          ...(options.via ? { via: options.via } : {}),
        },
      });
      // Who talks to it, who edits it and its look are its creator's to set, by the checks above (ADR 0085 addendum of
      // 2026-11-17): none asks again whether they reach it, since an audience that leaves them out would refuse the rest.
      let made = row;
      if (audience) made = await setAgentAudience(tx, actorId, orgId, made.id, audience, undefined, { checked: true });
      if (editors) made = await setAgentEditors(tx, actorId, orgId, made.id, editors, { checked: true });
      if (appearance) made = await setAgentAppearance(tx, actorId, orgId, made.id, appearance, { checked: true });
      // Every agent may read context, keep its own notes and use its computer; everything else is granted explicitly.
      await grantScopes(
        tx,
        orgId,
        made.id,
        DEFAULT_AGENT_SCOPES.map((scope) => ({ connectionId: null, scope })),
      );
      if (broad) {
        const apps = await tx
          .select({ id: connectorConnections.id })
          .from(connectorConnections)
          .where(
            and(
              eq(connectorConnections.orgId, orgId),
              isNull(connectorConnections.revokedAt),
              isNull(connectorConnections.ownerUserId),
            ),
          );
        await grantScopes(
          tx,
          orgId,
          made.id,
          [
            ...PERSONAL_AGENT_SCOPES.map((scope) => ({ connectionId: null, scope })),
            ...apps.map((c) => ({ connectionId: c.id, scope: CONNECTOR_ALL })),
          ],
          actorId,
        );
      }
      // Its owner's personal connections go on for it, as for their other agents (ADR 0099 addendum).
      if (made.ownerUserId) {
        const own = await tx
          .select({ id: connectorConnections.id })
          .from(connectorConnections)
          .where(
            and(
              eq(connectorConnections.orgId, orgId),
              isNull(connectorConnections.revokedAt),
              eq(connectorConnections.ownerUserId, made.ownerUserId),
            ),
          );
        if (own.length > 0)
          await grantScopes(
            tx,
            orgId,
            made.id,
            own.map((c) => ({ connectionId: c.id, scope: CONNECTOR_ALL })),
            made.ownerUserId,
          );
      }
      // Skills the org marked "default for new agents".
      const defaults = await tx
        .select({ id: schema.skills.id })
        .from(schema.skills)
        .where(
          and(
            eq(schema.skills.orgId, orgId),
            eq(schema.skills.defaultForNewAgents, true),
            isNull(schema.skills.deletedAt),
          ),
        );
      if (defaults.length > 0) {
        await tx
          .insert(schema.agentSkills)
          .values(defaults.map((s) => ({ orgId, agentId: made.id, skillId: s.id, enabled: true })))
          .onConflictDoNothing();
      }
      // Every agent has a budget (its own or the org's default): the month's counter exists
      // from the start, so the first call reserves in one statement.
      await resyncBudgetCounter(tx, orgId, made.id);
      await recordOperatorEvent(tx, { type: "agent.created", orgId, userId: actorId, data: { agentId: made.id } });
      // A model or key the creator picked is their latest choice; "Automático" with the default key is no choice.
      // A personal agent never changes what the workspace's new agents start with (ADR 0283 §2).
      if (!own && options.remember && (!isAutoModel(made.model) || made.credentialId)) {
        await rememberAgentSetup(tx, membership, setupOfAgent(made));
      }
      // The shared handle wins over a personal agent holding it (ADR 0283 §3): that one moves, its owner told after.
      if (!own) ceded = await cedePersonalHandles(tx, orgId, [made.handle]);
      if (options.alongside) await options.alongside(tx, made);
      return made;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw handleTaken(
        values.handle,
        own ? await personalTakenHandles(db, orgId, actorId) : await takenHandles(db, orgId),
      );
    }
    throw error;
  }
  await tellCededHandles({ db, pubsub: options.pubsub }, orgId, ceded);
  caches.agents.delete(`${orgId}:team`);
  caches.agents.delete(`${orgId}:personal`);
  agent = await moveOwnLearned(db, actorId, agent, options.pubsub);
  await publishAgentsChanged(options.pubsub, orgId, agent);
  // Product analytics: from an agent's card or by a person, and the ready-made role it started from, if any.
  await productEvent(db, {
    orgId,
    userId: actorId,
    event: "agent_created",
    props: { from: options.via ? "agent_card" : "person", ...(setup?.role ? { role: setup.role } : {}) },
  });
  return agent;
}

/**
 * What a member may not set on their own personal agent (ADR 0283 §1, §2): another owner or a role, who talks to it or
 * edits it, a named workspace key, and what only admins set on workspace agents (budget, brakes, how much it asks).
 */
function refusePersonalFields(
  actorId: string,
  input: Partial<AgentInput> & { audienceMode?: string; audience?: unknown; editors?: unknown },
) {
  if ((input.ownerUserId != null && input.ownerUserId !== actorId) || input.ownerRoleId) throw ownerOnlyRefusal();
  if ((input.audienceMode !== undefined && input.audienceMode !== "owner") || input.audience || input.editors) {
    throw ownerOnlyRefusal();
  }
  if (input.model && parseCustomModel(input.model)) throw personalKeyRefusal();
  if (input.monthlyBudgetNanoUsd != null || input.autonomyBrakes !== undefined || input.approvalsLevel != null) {
    throw new ForbiddenError("A personal agent has no admin's settings (budget, brakes, how much it asks)");
  }
}

function personalKeyRefusal() {
  return new ForbiddenError("A personal agent can only select a key of its owner's", "personal_agent.workspace_key");
}

/**
 * A "## Learned" section an agent was created, copied, imported or saved with becomes its memory at once (ADR 0017
 * §6), as the person's lessons; the agent comes back without it.
 */
async function moveOwnLearned(db: Database, actorId: string, agent: Agent, pubsub?: PubSub): Promise<Agent> {
  if (!hasLearnedSection(agent.instructions)) return agent;
  if ((await moveLearnedSections(db, agent.orgId, { agentId: agent.id, actorId })) > 0)
    await publishListChanged(pubsub, agent.orgId, "memory");
  const [row] = await db.select().from(agents).where(eq(agents.id, agent.id));
  return row ?? agent;
}

/** Whose plan the agent's computer brain thinks with: its account's owner, else whoever connected its computer. */
async function planOwner(
  db: Database,
  agent: Pick<Agent, "orgId" | "machineId" | "brainAccountId">,
): Promise<string | null> {
  if (!agent.machineId) return null;
  const { machineAccounts, machines } = schema;
  const [row] = agent.brainAccountId
    ? await db
        .select({ owner: machineAccounts.createdBy })
        .from(machineAccounts)
        .where(and(eq(machineAccounts.orgId, agent.orgId), eq(machineAccounts.id, agent.brainAccountId)))
    : await db
        .select({ owner: machines.pairedByUserId })
        .from(machines)
        .where(and(eq(machines.orgId, agent.orgId), eq(machines.id, agent.machineId)));
  return row?.owner ?? null;
}

/**
 * An agent's new owner (a person, or whoever holds its new owner role) decides its approvals (those waiting or approved
 * ahead move to them, inbox included), and one who couldn't talk to it before takes it out of the mailboxes other
 * people gave it (`dropForeignMailGrants`): a person keeps their own; for a role, only the actor's stay.
 */
export async function handOver(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  before: Pick<Agent, "id" | "orgId"> & AgentAccessFields,
  owner: AgentOwnerFields,
) {
  // Loaded here: approvals build on this module.
  const { repointApprovals } = await import("./approvals");
  const newOwners = await agentOwnerIds(deps.db, before.orgId, owner);
  let newcomer = false;
  for (const id of newOwners)
    if (!canTalkTo(before, id, await speakerFor(deps.db, before.orgId, id))) {
      newcomer = true;
      break;
    }
  if (newcomer) {
    const keeper = owner.ownerUserId ?? actorId;
    await dropForeignMailGrants(deps.db, before.orgId, before.id, keeper, actorId);
  }
  await repointApprovals(deps, before.orgId, [before.id], owner);
}

/** The right hand's role, owner and the rest are the product's (ADR 0137): only `RIGHT_HAND_EDITABLE` changes. */
function refuseRightHandFields(agent: Pick<Agent, "builtin">, patch: Partial<AgentInput>) {
  const fixed = Object.keys(patch).filter(
    (k) => patch[k as keyof AgentInput] !== undefined && !RIGHT_HAND_EDITABLE.has(k),
  );
  if (fixed.length > 0 && isRightHand(agent)) throw rightHandPermanent(`changed this way (${fixed.join(", ")})`);
}

/** What an agent's owner may change besides who manages it: its API model, among the keys the workspace connected. */
const OWNER_MODEL_FIELDS: ReadonlySet<string> = new Set(["model", "credentialId"]);

/** What whoever edits an agent changes (`editsAgent`, ADR 0085 addendum of 2026-11-17): how it works, not its reach. */
const EDITOR_FIELDS: ReadonlySet<string> = new Set(["instructions", "role"]);

/**
 * Who may make this change of an agent's fields: who manages it anything (`managesAgent`); who edits it its
 * instructions and role (`EDITOR_FIELDS`); its owner also its API model and which of the workspace's keys it uses
 * (`OWNER_MODEL_FIELDS`), as they choose its plan's model. Connecting keys, budgets and what it may use stay who
 * manages it, and so does a change of nothing.
 */
function mayUpdateFields(a: AgentAccessFields, userId: string, membership: Membership, patch: Partial<AgentInput>) {
  if (managesAgent(a, userId, membership)) return true;
  const fields = Object.keys(patch).filter((k) => patch[k as keyof AgentInput] !== undefined);
  // A personal agent (ADR 0283 §2): its owner alone, and only what an admin sets on a workspace agent stays out.
  if (isPersonalAgent(a)) {
    return (
      fields.length > 0 && ownsAgent(a, userId, membership.roleIds) && fields.every((k) => PERSONAL_OWNER_FIELDS.has(k))
    );
  }
  const allowed = (k: string) =>
    (EDITOR_FIELDS.has(k) && editsAgent(a, userId, membership)) ||
    (OWNER_MODEL_FIELDS.has(k) && ownsAgent(a, userId, membership.roleIds));
  return fields.length > 0 && fields.every(allowed);
}

/**
 * What `updateAgent` reads of the agent, once and never its instructions: what decides who may make the change
 * (`ACCESS_COLUMNS`), whether it is the right hand, what a new model, key or brakes start from, and what a new owner
 * takes over (its plan, its approvals).
 */
async function agentToUpdate(db: Executor, orgId: string, agentId: string) {
  const [row] = await db
    .select({
      id: agents.id,
      handle: agents.handle,
      orgId: agents.orgId,
      builtin: agents.builtin,
      model: agents.model,
      credentialId: agents.credentialId,
      autonomyBrakes: agents.autonomyBrakes,
      machineId: agents.machineId,
      brainAccountId: agents.brainAccountId,
      ...ACCESS_COLUMNS,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!row) throw new NotFoundError("Agent not found");
  return row;
}

/** An agent's stored level: its own choice, or the workspace's (null or none given) while it follows it. */
async function approvalsLevelFields(db: Executor, orgId: string, level: ApprovalsLevel | null | undefined) {
  return level == null
    ? { approvalsLevel: await workspaceApprovalsLevel(db, orgId), approvalsLevelOwn: false }
    : { approvalsLevel: level, approvalsLevelOwn: true };
}

export async function updateAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  patch: Partial<AgentInput>,
  /** `checked`: the caller already decided who may (`mayUpdateFields`), against the agent as it was (`editAgent`). */
  options: { remember?: boolean; pubsub?: PubSub; checked?: boolean } = {},
): Promise<Agent> {
  if (patch.handle !== undefined && !inTransaction()) {
    const events = holdEvents(options.pubsub);
    const saved = await db.transaction((tx) =>
      updateAgent(tx, actorId, orgId, agentId, patch, { ...options, pubsub: events.pubsub }),
    );
    forgetAgentCaches(orgId, agentId);
    await events.flush();
    return saved;
  }
  const membership = await requireActiveMembership(db, actorId, orgId);
  const current = await agentToUpdate(db, orgId, agentId);
  if (isPersonalAgent(current) && current.ownerUserId !== actorId && !watchesPersonalAgent(current, membership)) {
    throw new NotFoundError("Agent not found");
  }
  if (!options.checked && !mayUpdateFields(current, actorId, membership, patch)) throw new ForbiddenError();
  refuseRightHandFields(current, patch);
  const own = isPersonalAgent(current);
  const personalOwner = own ? current.ownerUserId : null;
  if (own && patch.model && parseCustomModel(patch.model)) throw personalKeyRefusal();
  // A model named as its endpoint lists it, on the agent's endpoint key (or the one sent with it): its full id. A known
  // model sent alone is a catalog or OpenRouter pick (the picker sends endpoint models by their full id), even when the
  // endpoint lists the same id, so it moves keys below instead.
  if (patch.model && !isAutoModel(patch.model) && !parseCustomModel(patch.model)) {
    const sentKey = patch.credentialId !== undefined;
    if (sentKey || !(await modelInfoFor(db, patch.model, orgId))) {
      const credentialId = sentKey ? patch.credentialId : current.credentialId;
      const qualified = await modelForCredential(db, orgId, { model: patch.model, credentialId }, personalOwner);
      if (qualified.model !== patch.model) patch = { ...patch, model: qualified.model };
    }
  }
  // A model of another provider than the agent's own key (the model picker sends only the model): the key would refuse
  // every turn, so the agent goes on the workspace's default key for the new provider.
  if (patch.credentialId === undefined && patch.model && !isAutoModel(patch.model) && !parseCustomModel(patch.model)) {
    if (current.credentialId) {
      const [key, model] = await Promise.all([
        usableCredentialRow(db, orgId, current.credentialId, personalOwner),
        modelInfoFor(db, patch.model, orgId),
      ]);
      if (key && model && key.provider !== model.provider) patch = { ...patch, credentialId: null };
    }
  }
  // The connect flow may send only the key when the agent is already on Automatic.
  if (patch.credentialId !== undefined || isAutoModel(patch.model)) {
    const selected = await modelForCredential(
      db,
      orgId,
      {
        model: patch.model ?? current.model,
        credentialId: patch.credentialId === undefined ? current.credentialId : patch.credentialId,
      },
      personalOwner,
    );
    if (selected.model && selected.model !== (patch.model ?? current.model))
      patch = { ...patch, model: selected.model };
  }
  const cleaned =
    patch.handle === undefined ? patch : { ...patch, handle: patch.handle.trim().replace(/^@/, "").toLowerCase() };
  // Only what people set is stored (normalized): the rest follows the defaults (`chosenAutonomy`).
  const input =
    cleaned.autonomyBrakes === undefined
      ? cleaned
      : { ...cleaned, autonomyBrakes: chosenAutonomy({ ...current.autonomyBrakes, ...cleaned.autonomyBrakes }) };
  const handle = input.handle;
  const validation =
    own && input.credentialId && input.model === undefined ? { ...input, model: current.model } : input;
  await validateAgentFields(db, orgId, validation, personalOwner);
  // A personal agent's handle in its owner's namespace, read under the workspace's handle lock (ADR 0283 §3).
  if (handle !== undefined) await lockHandles(db, orgId);
  const taken =
    handle === undefined
      ? null
      : own && current.ownerUserId
        ? await personalTakenHandles(db, orgId, current.ownerUserId, agentId)
        : await takenHandles(db, orgId, agentId);
  if (handle !== undefined && taken?.has(handle) && !(isEveryoneWord(handle) && handle === current.handle))
    throw handleTaken(handle, taken);
  const next = ownerAfter(input);
  const owner = next?.ownerUserId;
  const before = next ? current : null;
  // A plan thinks only for its owner's agents (ADR 0059 §3): a new owner who doesn't own it sends the agent back
  // to the API; one who does decides for themselves whether anyone else talks to it. A role owns no plan.
  const handover =
    before && next && before.ownerUserId !== owner && isComputerBrain(before.brain)
      ? owner && (await planOwner(db, before)) === owner
        ? answersOthers(audienceOf(before), owner)
          ? { audienceMode: "owner" as const }
          : {}
        : { brain: "model", brainAccountId: null }
      : {};
  // The handle it leaves joins the ones it had, so what names it there still reaches it; taking one back takes it out.
  const previous =
    handle === undefined
      ? {}
      : {
          previousHandles: sql`case when ${agents.handle} = ${handle} then ${agents.previousHandles}
            else array_append(array_remove(${agents.previousHandles}, ${handle}::text), ${agents.handle}) end`,
        };
  // A new owner always edits it: they (or its new owner role) leave its "Quem pode editar" (ADR 0085 addendum of
  // 2026-11-17).
  const editors = owner
    ? { editorUserIds: sql`array_remove(${agents.editorUserIds}, ${owner}::text)` }
    : next?.ownerRoleId
      ? { editorRoleIds: sql`array_remove(${agents.editorRoleIds}, ${next.ownerRoleId}::uuid)` }
      : {};
  const { approvalsLevel, ownerUserId: _person, ownerRoleId: _role, ...stored } = input;
  const level = approvalsLevel === undefined ? {} : await approvalsLevelFields(db, orgId, approvalsLevel);
  let agent: Agent | undefined;
  try {
    [agent] = await db
      .update(agents)
      .set({ ...stored, ...(next ?? {}), ...level, ...handover, ...previous, ...editors, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .returning();
  } catch (error) {
    // Taken since it was read: that read still names a free one, and a read now would fail inside a caller's
    // transaction (`editAgent`), which the violation aborted.
    if (handle !== undefined && taken && isUniqueViolation(error)) throw handleTaken(handle, taken);
    throw error;
  }
  if (!agent) throw new NotFoundError("Agent not found");
  // A workspace agent's new handle is the shared namespace's (ADR 0283 §3): a personal agent holding it moves.
  const ceded = !own && handle !== undefined ? await cedePersonalHandles(db, orgId, [handle]) : [];
  if (input.instructions !== undefined) agent = await moveOwnLearned(db, actorId, agent, options.pubsub);
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  caches.agents.delete(`${orgId}:personal`);
  if (before && (before.ownerUserId !== agent.ownerUserId || before.ownerRoleId !== agent.ownerRoleId)) {
    // What its old owner approved for good was theirs to decide: the new owner is asked again.
    await dropAgentRules(db, orgId, [agentId], { type: "person", id: actorId });
    await handOver({ db, pubsub: options.pubsub }, actorId, before, agent);
  }
  if (input.name !== undefined || handle !== undefined) {
    // What other runs read of it (who is in a channel, archived and old handles) names it as it is now.
    caches.agents.delete(`${orgId}:archived`);
    caches.agents.delete(`${orgId}:old-handles`);
    caches.channelMembers.deletePrefix(`${orgId}:`);
  }
  if (before && "brain" in handover) {
    await recordAudit(db, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.brain",
      target: { type: "agent", id: agentId },
      details: {
        from: { brain: before.brain, account: before.brainAccountId },
        to: { brain: "model", account: null },
        reason: "owner_changed",
      },
    });
    await wakeAgentsBrainWaits({ db, pubsub: options.pubsub }, orgId, [agentId]);
  }
  // Which fields changed, not the instructions' text (they can be long and say anything); the rest as set.
  const changed = Object.keys(input).filter((k) => input[k as keyof typeof input] !== undefined);
  if (changed.length) {
    const { instructions: _, ...shown } = input;
    await recordAudit(db, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.updated",
      target: { type: "agent", id: agentId },
      details: { name: agent.name, changed, ...shown },
    });
  }
  // Set to never ask: what it still waits on would not ask now, so its runs call it again (`releaseUnasked`).
  if (approvalsLevel !== undefined && agent.approvalsLevel === "never") {
    await releaseUnasked({ db, pubsub: options.pubsub }, actorId, orgId, { agentIds: [agentId] });
  }
  if (input.monthlyBudgetNanoUsd !== undefined) {
    await resyncBudgetCounter(db, orgId, agentId);
    // Its runs that wait for the budget look again now: one that still doesn't fit parks again quietly.
    await resumeBudgetWaits(db, orgId, agentId);
    await resolveBudgetPaused({ db, pubsub: options.pubsub }, orgId, [agentId]);
  }
  // Its API model or key is "Quem pensa" only while it thinks through the API.
  const thinking = input.model !== undefined || input.credentialId !== undefined;
  if (thinking && options.remember !== false && !isComputerBrain(agent.brain) && agent.scope !== "personal") {
    await rememberAgentSetup(db, membership, setupOfAgent(agent));
  }
  await tellCededHandles({ db, pubsub: options.pubsub }, orgId, ceded);
  await publishAgentsChanged(options.pubsub, orgId, agent);
  return agent;
}

/**
 * The gate of what only who manages the agent does (`managesAgent`): "Editar qualquer agente" where it reaches (ADR 0085
 * addendum of 2026-11-17). Archived ones too, so an archive's Undo finds it. 403 for anyone else, 404 when there is
 * none. Reads what the rule needs of it (`REACH_COLUMNS`), never its instructions.
 */
export async function requireAgentManager(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, actorId, orgId, "manage_agents");
  const [agent] = await db
    .select({ id: agents.id, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent) throw new NotFoundError("Agent not found");
  if (!managesAgent(agent, actorId, membership)) throw new ForbiddenError();
  return { agent, membership };
}

/** One change of an agent as `PATCH …/agents/{agentId}` sends it: its fields, who talks to it, who edits it, its look. */
export interface AgentEdit {
  /** `updateAgent`'s. */
  fields?: Partial<AgentInput>;
  audience?: AudienceInput;
  /** With `audience`: the mailboxes the person agreed it loses (`setAgentAudience`). */
  mailLossSeen?: readonly string[];
  editors?: AgentEditors;
  /** Its look; null: the default one. */
  appearance?: AppearanceInput | null;
}

/**
 * One change of an agent, every part decided against the agent as it was (ADR 0085 addendum of 2026-11-17): its fields
 * by `updateAgent`'s rule (`mayUpdateFields`), who talks to it, who edits it and its look by its owner or who manages
 * it (`ownsOrManagesAgent`). A part the person may not make refuses the whole change before anything is saved. The
 * parts then go in that order in one transaction without asking again, since one may take away the reach that allowed
 * the next (narrowing who talks to it, handing it to someone else); a value refused on the way saves none of them.
 * Nothing at all is a change of no fields, which only who manages it makes.
 */
export async function editAgent(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  agentId: string,
  edit: AgentEdit,
): Promise<Agent> {
  const { db } = deps;
  const { audience, mailLossSeen, editors, appearance } = edit;
  const theirs = audience !== undefined || editors !== undefined || appearance !== undefined;
  const fields = edit.fields ?? (theirs ? undefined : {});
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [agent] = await db
    .select({ archivedAt: agents.archivedAt, ...ACCESS_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent || (isPersonalAgent(agent) && agent.ownerUserId !== actorId && !watchesPersonalAgent(agent, membership))) {
    throw new NotFoundError("Agent not found");
  }
  if (fields && !mayUpdateFields(agent, actorId, membership, fields)) throw new ForbiddenError();
  // Who talks to an archived agent, who edits it and its look stay as they were (`setAgentAudience`).
  if (theirs && agent.archivedAt) throw new NotFoundError("Agent not found");
  // Who talks to a personal agent and who edits it are fixed: its owner (ADR 0283 §1).
  if ((audience || editors) && isPersonalAgent(agent)) throw ownerOnlyRefusal();
  if ((audience || editors) && !ownsOrManagesAgent(agent, actorId, membership))
    throw new ForbiddenError("Only the agent's owner or an admin can change who talks to it");
  if (appearance !== undefined && !ownsOrManagesAgent(agent, actorId, membership))
    throw new ForbiddenError("Only the agent's owner or an admin can change its look");
  const events = holdEvents(deps.pubsub);
  const checked = true;
  let saved: Agent | undefined;
  try {
    saved = await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      let row: Agent | undefined;
      if (fields) row = await updateAgent(tx, actorId, orgId, agentId, fields, { pubsub: events.pubsub, checked });
      if (audience) row = await setAgentAudience(tx, actorId, orgId, agentId, audience, mailLossSeen, { checked });
      if (editors) row = await setAgentEditors(tx, actorId, orgId, agentId, editors, { checked });
      if (appearance !== undefined)
        row = await setAgentAppearance(tx, actorId, orgId, agentId, appearance, { pubsub: events.pubsub, checked });
      return row;
    });
  } finally {
    // Again once it settles: a read while it ran may have kept the agent as it was, or as it was about to be.
    forgetAgentCaches(orgId, agentId);
  }
  if (!saved) throw new NotFoundError("Agent not found");
  if (audience || editors) await publishAgentsChanged(events.pubsub, orgId, saved);
  await events.flush();
  return saved;
}

/** What this process keeps of an agent and of what names it: the agent, the team, the archived, old handles, channels. */
function forgetAgentCaches(orgId: string, agentId: string) {
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  caches.agents.delete(`${orgId}:personal`);
  caches.agents.delete(`${orgId}:archived`);
  caches.agents.delete(`${orgId}:old-handles`);
  caches.channelMembers.deletePrefix(`${orgId}:`);
}

export async function archiveAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  pubsub?: PubSub,
  /** The caller already checked who may (the right hand's Desfazer, ADR 0139: the person it created it for). */
  checked = false,
) {
  // Its owner archives a personal agent; nobody else does (admins hold it, ADR 0283 §9).
  if (!checked && !(await personalAgentRemover(db, actorId, orgId, agentId, "archive"))) {
    await requireAgentManager(db, actorId, orgId, agentId);
  }
  await refuseRightHand(db, orgId, agentId, "archived");
  const [gone] = await db
    .update(agents)
    .set({ archivedAt: new Date() })
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt)))
    .returning({ name: agents.name, handle: agents.handle, scope: agents.scope, ownerUserId: agents.ownerUserId });
  if (gone) {
    await recordAudit(db, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.archived",
      target: { type: "agent", id: agentId },
      details: { name: gone.name, handle: gone.handle },
    });
    // What waits on its plan or budget won't run: its notes say so now. Loaded here: the usage pause loads agents.
    const { stopAgentUsageWaits } = await import("./usage-pause");
    await stopAgentUsageWaits({ db, pubsub }, orgId, agentId).catch(() => null);
    // It leaves every task it was on (ADR 0188): an archived agent answers no task's conversation and starts no work.
    const { unassignGone } = await import("./issues");
    await unassignGone({ db, pubsub }, orgId, { type: "agent", id: agentId }).catch(() => null);
    // Its routines can't run: they read as paused now, and a person may still pause, edit or delete them.
    const { pauseRoutinesOf } = await import("./routine-firing");
    await pauseRoutinesOf({ db, pubsub }, orgId, { agentId }).catch(() => 0);
  }
  // Its channel memberships stay: what runs read of a channel's members leaves it out from now on.
  forgetAgentCaches(orgId, agentId);
  if (gone) await publishAgentsChanged(pubsub, orgId, gone);
}

/**
 * Brings an archived agent back (an archive's Undo, ADR 0137): its handle was kept for it all along (`takenHandles`
 * holds archived agents'), so nothing else took it meanwhile. Not a deleted one.
 */
export async function unarchiveAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  options: { pubsub?: PubSub } = {},
) {
  // Its owner brings a personal agent back, while still a member (ADR 0283 §6).
  const back = await db.transaction(async (tx) => {
    await lockHandles(tx, orgId);
    if (await personalAgentRemover(tx, actorId, orgId, agentId, "unarchive")) {
      const agent = await getAgent(tx, orgId, agentId);
      if (agent?.archivedAt) await assertPersonalAgentCapacity(tx, actorId, orgId, false, { external: agent.external });
    } else {
      await requireAgentManager(tx, actorId, orgId, agentId);
    }
    const [row] = await tx
      .update(agents)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .returning({ name: agents.name, handle: agents.handle, scope: agents.scope, ownerUserId: agents.ownerUserId });
    return row;
  });
  if (!back) throw new NotFoundError("Agent not found");
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "agent.unarchived",
    target: { type: "agent", id: agentId },
    details: { name: back.name, handle: back.handle },
  });
  forgetAgentCaches(orgId, agentId);
  // Its archive paused its routines: they come back with it. Loaded here: routines builds on this module.
  const { resumeArchivedAgentRoutines } = await import("./routines");
  await resumeArchivedAgentRoutines({ db, pubsub: options.pubsub }, orgId, agentId, actorId).catch(() => 0);
  await publishAgentsChanged(options.pubsub, orgId, back);
}

export async function listAgents(db: Database, actorId: string, orgId: string): Promise<Agent[]> {
  await requirePermission(db, actorId, orgId, "read");
  // As they were made. A team made before each insert had its own time shares one: by name among them.
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt)))
    .orderBy(asc(agents.createdAt), asc(agents.name));
}

/** An agent, archived or not; null for a deleted one (its tombstone only names what it left, `listFormerAgents`). */
export async function getAgent(db: Database, orgId: string, agentId: string): Promise<Agent | null> {
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  return agent ?? null;
}

/**
 * Agents no longer in the team (archived or deleted) as what they left behind shows them: name, role and look,
 * so their old messages, threads and reports still say who wrote them. Never offered anywhere an agent is picked.
 * An archived one says whether the viewer manages it (`canManage`: `managesAgent`, ADR 0085 addendum of 2026-11-17), so
 * brings it back or deletes it for good (`requireAgentManager`); a deleted one has nobody to manage it any more.
 */
export async function listFormerAgents(db: Database, actorId: string, orgId: string) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      role: agents.role,
      appearance: agents.appearance,
      deletedAt: agents.deletedAt,
      handle: agents.handle,
      previousHandles: agents.previousHandles,
      cededHandles: agents.cededHandles,
      ...REACH_COLUMNS,
    })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNotNull(agents.archivedAt)))
    .orderBy(asc(agents.createdAt));
  // Someone else's personal agent isn't listed here (ADR 0283 §4): its owner's and the admins' only.
  return rows
    .filter((a) => seesPersonalAgentInFull(a, actorId, membership))
    .map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      appearance: (a.appearance ?? null) as AgentAppearance | null,
      deleted: a.deletedAt !== null,
      // An archived one: the @ its old messages wrote, so they still name it after another agent took that handle
      // (ADR 0283 §3), and whose personal agent it was (its owner and the admins see it here). A deleted one's handle
      // is a tombstone and its owner gone: neither is sent.
      ...(a.deletedAt === null
        ? {
            handle: a.handle,
            previousHandles: a.previousHandles,
            cededHandles: a.cededHandles,
            scope: a.scope,
            ownerUserId: a.ownerUserId,
            canManage: managesAgent(a, actorId, membership),
          }
        : {}),
    }));
}

/**
 * Someone else's archived personal agent as a member saw it while it was active (the directory's `listed: false`
 * entry, ADR 0283 §4): its name, look and handle history, so the old @s that stored its id still name it. Nothing of
 * its configuration, owner or usage; nothing to open. Its owner and the admins get it in full (`listFormerAgents`).
 */
export async function formerPersonalStubs(db: Database, actorId: string, orgId: string) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      appearance: agents.appearance,
      handle: agents.handle,
      previousHandles: agents.previousHandles,
      cededHandles: agents.cededHandles,
      ...REACH_COLUMNS,
    })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.scope, "personal"),
        isNotNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    )
    .orderBy(asc(agents.createdAt));
  return rows
    .filter((a) => !seesPersonalAgentInFull(a, actorId, membership))
    .map((a) => ({
      id: a.id,
      name: a.name,
      role: "",
      appearance: (a.appearance ?? null) as AgentAppearance | null,
      deleted: false,
      handle: a.handle,
      previousHandles: a.previousHandles,
      cededHandles: a.cededHandles,
      listed: false,
    }));
}

/** A deleted agent's handle: longer than `HANDLE_PATTERN` allows, so nobody's and never mentioned. */
export const deletedHandle = (agentId: string) => `deleted-${agentId}`;

/** Public view of an agent (no credential id, which is admin-only detail). */
export const agentView = (a: Agent) => ({
  id: a.id,
  name: a.name,
  handle: a.handle,
  /** `workspace` or `personal` (ADR 0283 §1): a personal agent is its owner's, labeled "(de <owner>)" to others. */
  scope: a.scope,
  /** A personal agent held by an admin (ADR 0283 §9): when, and who. Null when it isn't. */
  adminHold: a.adminHoldAt ? { at: a.adminHoldAt.toISOString(), by: a.adminHoldBy } : null,
  role: a.role,
  instructions: a.instructions,
  model: a.model,
  ownerUserId: a.ownerUserId,
  /** A role that answers for it instead of a person (ADR 0085, addendum of 2026-11-21); null for most. */
  ownerRoleId: a.ownerRoleId ?? null,
  hasCredential: a.credentialId !== null,
  monthlyBudgetNanoUsd: a.monthlyBudgetNanoUsd,
  /** Its look (color, eyes, accessory); null = the default. */
  appearance: (a.appearance ?? null) as AgentAppearance | null,
  /** It may follow a light reply with a sticker or a GIF (ADR 0091). */
  mediaReplies: a.mediaReplies,
  /** A built-in agent the product ships (ADR 0137): `right_hand`, the team's right hand. Null for the others. */
  builtin: a.builtin ?? null,
  /** An external agent (ADR 0281): its brain lives outside agentes.chat and connects through `/mcp`. */
  external: a.external,
  /** "Responde a" (ADR 0148 addendum): the agent it reports to; null = its owner, else its setor's lead. */
  reportsToAgentId: a.reportsToAgentId ?? null,
  /** Its setup checklist (ADR 0155 §2): the role it started from and the steps confirmed; null = none. */
  setup: setupOf(a.setup),
  /** Its autonomy brakes (ADR 0131), with the defaults filled in. */
  brakes: autonomySettings(a.autonomyBrakes),
  /** How much it asks before acting (ADR 0173). */
  approvalsLevel: a.approvalsLevel,
  /** Whether that level is its own choice; false: it follows the workspace's. */
  approvalsLevelOwn: a.approvalsLevelOwn,
  createdAt: a.createdAt,
});

/** A handle as a tool's input names it ("@Ada ") → as stored ("ada"). */
export const handleOf = (raw: unknown) => String(raw).trim().replace(/^@/, "").trim().toLowerCase();

/**
 * `handles` with the import ids they were written as read as their agents' handles now. An import gave an agent the other app's id
 * cut to 32 characters (`agent-e9665a97-c8d5-423f-ae59-25`, OpenBot.run's) until migration 0132 named it, and
 * routines, memory and messages written before still cite it: that handle is read again from the import's key
 * (`import_items.key`), never stored, and names the agent while no agent here has it as its own.
 */
async function importedHandles(db: Executor, orgId: string, handles: string[]): Promise<string[]> {
  const old = handles.filter((h) => HANDLE_PATTERN.test(h) && isIdHandle(h));
  if (old.length === 0) return handles;
  const key = sql<string>`left(lower(${importItems.key}), 32)`;
  const rows = await db
    .selectDistinctOn([key], { old: key, handle: agents.handle })
    .from(importItems)
    .innerJoin(agents, and(eq(agents.id, importItems.targetId), eq(agents.orgId, importItems.orgId)))
    .where(
      and(
        eq(importItems.orgId, orgId),
        eq(importItems.kind, "agent"),
        isNull(agents.archivedAt),
        inArray(key, old),
        sql`not exists (select 1 from ${agents} held where held.org_id = ${orgId}::uuid and held.handle = ${key}
          and held.scope = 'workspace')`,
      ),
    )
    // Two people who imported the same file: the first import held the handle (the second got a suffix).
    .orderBy(key, asc(importItems.createdAt));
  const now = new Map(rows.map((r) => [r.old, r.handle]));
  return handles.map((h) => now.get(h) ?? h);
}

type Named = { id: string; handle: string };

/**
 * Every handle that names an agent besides its own, with that agent and its handle now: the ones it had before a
 * rename (`previous_handles`), not an archived agent's, and not one an agent or a person has as their own (that @ is
 * theirs). The one place an old handle is read as an agent's: `currentHandles` maps by it, and the agent list gives
 * the apps each agent's (`oldHandlesByAgent`) for the mentions in old messages. Per process: a rename or an archive
 * here drops it, another replica's within the cache's TTL.
 */
function loadOldHandles(db: Executor, orgId: string): Promise<Map<string, Named>> {
  return caches.agents.getOrLoad(`${orgId}:old-handles`, async () => {
    const rows = rowsOf<Named & { old: string }>(
      await db.execute(sql`select distinct on (u.old) u.old, ag.id, ag.handle
        from ${agents} ag cross join unnest(ag.previous_handles) as u(old)
        where ag.org_id = ${orgId}::uuid and ag.archived_at is null and ag.scope = 'workspace'
          and not exists (select 1 from ${agents} held where held.org_id = ${orgId}::uuid and held.handle = u.old
            and held.scope = 'workspace')
          and not exists (select 1 from ${organizationMembers} om
            where om.org_id = ${orgId}::uuid and om.handle = u.old)
        order by u.old, ag.created_at`),
    );
    return new Map(rows.map((r) => [r.old, { id: r.id, handle: r.handle }]));
  }) as Promise<Map<string, Named>>;
}

/**
 * `handles` (lower case, without the @) as their agents have them now, in the same order (`loadOldHandles`, then
 * `importedHandles`). What
 * reads a handle someone wrote asks here (a message's mentions, a tool's input, a routine's or a note's text), so an
 * agent renamed from @ada to @claudio still answers to @ada.
 */
export async function currentHandles(
  db: Executor,
  orgId: string,
  handles: string[],
  /**
   * The writer whose namespace is read after the shared one (ADR 0283 §3, §4): their own personal agents' old handles
   * name them too, unless the shared namespace or one of their current handles holds it. None: the shared one alone.
   */
  owner?: string | null,
): Promise<string[]> {
  if (handles.length === 0) return handles;
  const old = await loadOldHandles(db, orgId);
  const shared = await importedHandles(
    db,
    orgId,
    handles.map((h) => old.get(h)?.handle ?? h),
  );
  if (!owner) return shared;
  const mine = await ownOldHandles(db, orgId, owner, shared);
  return shared.map((h) => mine.get(h) ?? h);
}

/**
 * A person's own personal agents' old handles among `handles`, with their handle now: never one the shared namespace
 * holds (people, the workspace's agents, current or previous) nor one of their personal agents has now.
 */
async function ownOldHandles(db: Executor, orgId: string, owner: string, handles: string[]) {
  const wanted = handles.filter((h) => HANDLE_PATTERN.test(h));
  if (wanted.length === 0) return new Map<string, string>();
  const rows = rowsOf<{ old: string; handle: string }>(
    await db.execute(sql`select distinct on (u.old) u.old, ag.handle
      from ${agents} ag cross join unnest(ag.previous_handles) as u(old)
      where ag.org_id = ${orgId}::uuid and ag.scope = 'personal' and ag.owner_user_id = ${owner}
        and ag.archived_at is null and u.old = any(${`{${wanted.join(",")}}`}::text[])
        and not exists (select 1 from ${agents} held where held.org_id = ${orgId}::uuid and held.handle = u.old
          and (held.scope = 'workspace' or held.owner_user_id = ${owner}))
        and not exists (select 1 from ${agents} was where was.org_id = ${orgId}::uuid and was.scope = 'workspace'
          and u.old = any(was.previous_handles))
        and not exists (select 1 from ${organizationMembers} om where om.org_id = ${orgId}::uuid and om.handle = u.old)
      order by u.old, ag.created_at`),
  );
  return new Map(rows.map((r) => [r.old, r.handle]));
}

/** The old handles that still name each agent (`loadOldHandles`), by its id. */
export async function oldHandlesByAgent(db: Executor, orgId: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const [old, a] of await loadOldHandles(db, orgId)) out.set(a.id, [...(out.get(a.id) ?? []), old]);
  return out;
}

/** `@handles` (a tool's input, old ones too) → the organization's agents that aren't archived; the missing ones by handle. */
export async function agentsByHandle(db: Executor, orgId: string, raw: unknown, options: { archived?: boolean } = {}) {
  const written = (Array.isArray(raw) ? raw : []).map(handleOf);
  const current = await currentHandles(db, orgId, written);
  const handles = [...new Set(current)];
  const rows =
    handles.length === 0
      ? []
      : await db
          .select({ id: agents.id, handle: agents.handle, name: agents.name })
          .from(agents)
          .where(
            and(
              eq(agents.orgId, orgId),
              // The shared namespace only (ADR 0283 §4): a tool's input never names someone's personal agent.
              eq(agents.scope, "workspace"),
              inArray(agents.handle, handles),
              isNull(options.archived ? agents.deletedAt : agents.archivedAt),
            ),
          );
  const missing = handles.filter((h) => !rows.some((r) => r.handle === h));
  /** The row a handle as written names, an old one included. */
  const rowOf = (h: unknown) => {
    const now = current[written.indexOf(handleOf(h))] ?? handleOf(h);
    return rows.find((r) => r.handle === now);
  };
  return { handles, rows, missing, rowOf };
}

/** `getAgent` through the per-process cache (run path). */
export function getAgentCached(db: Database, orgId: string, agentId: string): Promise<Agent | null> {
  return caches.agents.getOrLoad(`${orgId}:${agentId}`, () => getAgent(db, orgId, agentId)) as Promise<Agent | null>;
}
